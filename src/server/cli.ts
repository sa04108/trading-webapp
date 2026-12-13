import {
  backupDatabase,
  restoreDatabase,
} from "./shared/db/database-backup.js";
/**
 * 서버 CLI (스펙 §16): 관리자 생성은 CLI 에서만 가능하다.
 *
 *   node dist/server/cli.js admin:create
 *   pnpm cli admin:create
 */
import readline from "node:readline";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { loadConfig } from "./bootstrap/config.js";
import { createContainer } from "./bootstrap/container.js";
import { newId } from "../runtime/shared/ids.js";

function ask(question: string, hidden = false): Promise<string> {
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const rl = readline.createInterface({
    input: process.stdin,
    output: hidden ? muted : process.stdout,
    terminal: true,
  });
  if (hidden) process.stdout.write(question);
  return new Promise((resolve) => {
    rl.question(hidden ? "" : question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

/** 서비스 시작 전에 각 DB의 스키마를 갱신하고 컨테이너 조립을 검증한다. */
async function dbPrepare(): Promise<void> {
  const config = loadConfig();
  const startedAtMs = Date.now();
  const container = createContainer(config);
  try {
    console.log(
      `DB 준비 완료 (${Date.now() - startedAtMs}ms): ${config.databasePath}`,
    );
  } finally {
    await container.close();
  }
}

async function adminCreate(): Promise<void> {
  const config = loadConfig();
  const container = createContainer(config);
  try {
    const username = await ask("사용자 이름: ");
    if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
      throw new Error("사용자 이름은 3~32자의 영문/숫자/_/- 만 허용합니다.");
    }
    if (username === "admin") {
      console.warn(
        "경고: 추측하기 쉬운 사용자 이름입니다. 다른 이름을 권장합니다.",
      );
    }
    if (container.userRepository.findByUsername(username)) {
      throw new Error("이미 존재하는 사용자입니다.");
    }

    const password = await ask("비밀번호 (14자 이상): ", true);
    if (password.length < 14) {
      throw new Error("비밀번호는 최소 14자여야 합니다.");
    }
    const confirm = await ask("비밀번호 확인: ", true);
    if (password !== confirm) {
      throw new Error("비밀번호가 일치하지 않습니다.");
    }

    const passwordHash = await container.passwordHasher.hash(password);

    container.userRepository.create(
      {
        id: newId("usr"),
        username,
        passwordHash,
        totpSecret: null,
        totpEnabled: false,
        totpLastUsedStep: null,
        recoveryCodeHashes: [],
      },
      container.clock.now(),
    );
    container.auditLog.record(username, "auth.admin.created");

    console.log(`\n관리자 계정 '${username}' 이 생성되었습니다.`);
    console.log(
      "다음: pnpm cli totp:enroll 로 TOTP 를 등록하세요 — 외부에 공개하기 전 필수입니다.",
    );
  } finally {
    await container.close();
  }
}

async function totpEnroll(): Promise<void> {
  const config = loadConfig();
  const container = createContainer(config);
  try {
    const username = await ask("사용자 이름: ");
    const user = container.userRepository.findByUsername(username);
    if (!user) throw new Error("존재하지 않는 사용자입니다.");
    if (user.totpEnabled) {
      const answer = await ask(
        "이미 TOTP 가 등록되어 있습니다. 재발급하면 기존 인증 앱 항목과 복구 코드가 전부 무효화됩니다. 계속하려면 yes: ",
      );
      if (answer !== "yes") {
        console.log("중단했습니다.");
        return;
      }
    }

    const secret = container.totpService.generateSecret();

    console.log(
      "\n1) 인증 앱(Google Authenticator 등)에 아래 URI 또는 secret 을 등록하세요:",
    );
    console.log(
      `   otpauth URI: ${container.totpService.buildUri(secret, username)}`,
    );
    console.log(`   TOTP secret (base32): ${secret}`);

    // 확인 코드를 받기 전에는 아무것도 저장하지 않는다. 먼저 totp_enabled 를 켜면
    // QR 오독·시계 어긋남으로 등록이 어긋났을 때 secret 은 재노출 금지(§16)이고
    // 웹 재등록 경로도 없어서(설계 §3.3), 만들 수 없는 코드를 영원히 요구받게 된다.
    console.log(
      "\n2) 등록이 됐는지 확인합니다 — 인증 앱에 표시된 6자리 코드를 입력하세요.",
    );
    let confirmed = false;
    for (let attempt = 1; attempt <= 3 && !confirmed; attempt += 1) {
      const code = await ask(`   확인 코드 (${attempt}/3): `);
      if (
        container.totpService.verify(secret, code, container.clock.now()) !==
        null
      ) {
        confirmed = true;
      } else if (attempt < 3) {
        console.log(
          "   코드가 맞지 않습니다. 서버와 기기의 시각이 맞는지도 확인하세요.",
        );
      }
    }
    if (!confirmed) {
      throw new Error(
        "확인 코드를 검증하지 못했습니다 — 아무것도 변경하지 않았습니다.",
      );
    }

    const recoveryCodes = Array.from({ length: 8 }, () =>
      randomBytes(5).toString("hex"),
    );
    const recoveryCodeHashes: string[] = [];
    for (const code of recoveryCodes) {
      recoveryCodeHashes.push(await container.passwordHasher.hash(code));
    }

    container.userRepository.setTotp(
      user.id,
      secret,
      recoveryCodeHashes,
      container.clock.now(),
    );
    container.auditLog.record(username, "auth.totp.enrolled");

    console.log("\nTOTP 가 등록되었습니다.\n");
    console.log(
      "3) 복구 코드를 안전한 곳에 보관하세요 (각 1회용, 재표시 불가):",
    );
    for (const code of recoveryCodes) console.log(`   ${code}`);
    console.log("\n이 정보는 다시 표시되지 않습니다.");
  } finally {
    await container.close();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  switch (command) {
    case "db:backup":
    case "db:restore": {
      const file = process.argv[3];
      if (!file) throw new Error("백업 파일 경로가 필요합니다");
      const config = loadConfig();
      await (command === "db:backup" ? backupDatabase : restoreDatabase)(
        config.databasePath,
        file,
      );
      break;
    }
    case "db:prepare":
      await dbPrepare();
      break;
    case "admin:create":
      await adminCreate();
      break;
    case "totp:enroll":
      await totpEnroll();
      break;
    default:
      // 재무·자본변동 수집은 더 이상 CLI 명령이 아니다 — 백테스트 준비(preparation)가
      // 필요한 구간만 자동으로 수집한다(스펙 2026-08-09, D-049). 여기서 옛 `facts:sync`
      // 를 명시적으로 "지원하지 않는 명령"이라 밝히는 이유: 사용법에서만 지우면 그
      // 명령을 그대로 치는 운영 스크립트·습관이 조용히 아무 일도 안 하는 성공으로
      // 읽힐 수 있다.
      if (command) {
        console.error(`지원하지 않는 명령입니다: ${command}`);
      }
      console.log("사용법: cli <command>");
      console.log(
        "  db:prepare     스키마·데이터 마이그레이션 적용 (서비스 기동 전에 실행)",
      );
      console.log("  db:backup      두 DB 백업 (<파일 경로>)");
      console.log("  db:restore     두 DB 복원 (<백업 파일 경로>)");
      console.log("  admin:create   관리자 계정 생성");
      console.log("  totp:enroll    TOTP 2단계 인증 등록·재발급 (CLI 전용)");
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
