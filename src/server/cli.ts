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
import Database from "better-sqlite3";
import { loadConfig } from "./bootstrap/config.js";
import { createContainer } from "./bootstrap/container.js";
import {
  buildBacktestTelemetryReport,
  type BacktestFinishedAuditRow,
  type NumericDistribution,
} from "./modules/backtest/application/backtest-telemetry-report.js";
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

/**
 * 이미 수집한 구간의 거래불가일을 뒤늦게 채운다 — `ingestDate` 를 다시 부르지 않으므로
 * 이벤트·coverage·봉을 건드릴 위험이 없다 (SymbolMasterService.backfillNonTradingDays 참고).
 */
async function krxBackfillNonTrading(argv: readonly string[]): Promise<void> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key?.startsWith("--") && value !== undefined)
      flags.set(key.slice(2), value);
  }
  const from = flags.get("from");
  const to = flags.get("to");
  if (!from || !to) {
    console.error(
      "사용법: cli krx:backfill-non-trading --from YYYY-MM-DD --to YYYY-MM-DD",
    );
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const container = createContainer(config);
  try {
    const result = await container.symbolMasterService.backfillNonTradingDays(
      from,
      to,
    );
    console.log(
      `거래일 ${result.dates}일에서 거래불가 ${result.rows}건을 기록했습니다.`,
    );
    // 커버가 안 남았으면 다음 백테스트 경고가 여전히 "정보가 없습니다" 다 — 그 이유를 여기서 밝힌다
    if (result.dates === 0) {
      console.error(
        "한 날짜도 응답을 받지 못해 이 구간을 수집 완료로 기록하지 않았습니다. " +
          "KRX 키·기간 설정을 확인한 뒤 다시 실행하세요.",
      );
      process.exitCode = 1;
    }
  } finally {
    await container.close();
  }
}

interface TelemetryReportCliOptions {
  readonly sinceDays: number;
  readonly limit: number;
  readonly format: "text" | "json";
  readonly agentBudgetBytes?: number;
}

function parsePositiveNumber(flag: string, raw: string | undefined): number {
  const value = Number(raw);
  if (raw === undefined || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${flag}에는 0보다 큰 숫자가 필요합니다.`);
  }
  return value;
}

function parseTelemetryReportOptions(
  argv: readonly string[],
): TelemetryReportCliOptions {
  let sinceDays = 30;
  let limit = 1_000;
  let format: "text" | "json" = "text";
  let agentBudgetBytes: number | undefined;

  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case "--since-days":
        sinceDays = parsePositiveNumber(flag, value);
        break;
      case "--limit":
        limit = parsePositiveNumber(flag, value);
        if (!Number.isInteger(limit))
          throw new Error("--limit에는 정수가 필요합니다.");
        break;
      case "--format":
        if (value !== "text" && value !== "json") {
          throw new Error("--format은 text 또는 json이어야 합니다.");
        }
        format = value;
        break;
      case "--agent-budget-mib":
        agentBudgetBytes = parsePositiveNumber(flag, value) * 1024 ** 2;
        break;
      default:
        throw new Error(`지원하지 않는 옵션입니다: ${flag ?? "(없음)"}`);
    }
  }
  if (argv.length % 2 !== 0)
    throw new Error(`${argv[argv.length - 1]} 옵션의 값이 없습니다.`);

  return {
    sinceDays,
    limit,
    format,
    ...(agentBudgetBytes === undefined ? {} : { agentBudgetBytes }),
  };
}

function formatBytes(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${durationMs}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function formatDistribution(
  distribution: NumericDistribution | null,
  formatValue: (value: number) => string = (value) =>
    Math.round(value).toLocaleString("en-US"),
): string {
  if (distribution === null) return "-";
  return `p50 ${formatValue(distribution.p50)} / p95 ${formatValue(distribution.p95)} / max ${formatValue(distribution.max)}`;
}

/** 서비스가 실행 중이어도 WAL을 포함한 일관된 읽기 스냅샷만 사용하며 DB를 수정하지 않는다. */
function backtestTelemetryReport(argv: readonly string[]): void {
  const options = parseTelemetryReportOptions(argv);
  const config = loadConfig();
  const untilMs = Date.now();
  const sinceMs = untilMs - options.sinceDays * 86_400_000;
  const sqlite = new Database(config.databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    sqlite.pragma("query_only = ON");
    const available = sqlite
      .prepare(
        `SELECT count(*) AS count
       FROM audit_logs
       WHERE event = 'backtest.finished' AND created_at_ms BETWEEN ? AND ?`,
      )
      .get(sinceMs, untilMs) as { count: number };
    const rows = sqlite
      .prepare(
        `SELECT created_at_ms AS createdAtMs, detail_json AS detailJson
       FROM audit_logs
       WHERE event = 'backtest.finished' AND created_at_ms BETWEEN ? AND ?
       ORDER BY created_at_ms DESC
       LIMIT ?`,
      )
      .all(sinceMs, untilMs, options.limit) as BacktestFinishedAuditRow[];
    const report = buildBacktestTelemetryReport({
      rows,
      availableEventCount: available.count,
      sinceMs,
      untilMs,
      ...(options.agentBudgetBytes === undefined
        ? {}
        : { agentBudgetBytes: options.agentBudgetBytes }),
    });

    if (options.format === "json") {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(
      `백테스트 telemetry 보고서 (${new Date(sinceMs).toISOString()} ~ ${new Date(untilMs).toISOString()})`,
    );
    console.log(
      `표본: 완료 ${report.samples.completed}, 실패 ${report.samples.failed}, 취소 ${report.samples.cancelled}` +
        ` / 입력 규모 ${report.samples.distinctInputShapes}종` +
        ` / 입력 폭 ${report.samples.inputScaleRatio?.toFixed(1) ?? "-"}배`,
    );
    console.log(
      `감사 이벤트: ${report.events.scanned}/${report.events.available}건 조회` +
        ` (telemetry 없음 ${report.events.withoutTelemetry}, 손상 ${report.events.invalidTelemetry})`,
    );
    if (report.events.truncated)
      console.log(
        `주의: 최신 ${report.events.scanned}건만 집계했습니다. --limit을 늘리세요.`,
      );
    console.log(
      `peak RSS: ${formatDistribution(report.distributions.peakRssBytes, formatBytes)}`,
    );
    console.log(
      `전체 시간: ${formatDistribution(report.distributions.durationsMs.total, formatDuration)}`,
    );
    console.log(
      `  LOAD: ${formatDistribution(report.distributions.durationsMs.load, formatDuration)}`,
    );
    console.log(
      `  RUN: ${formatDistribution(report.distributions.durationsMs.run, formatDuration)}`,
    );
    console.log(
      `  PERSIST: ${formatDistribution(report.distributions.durationsMs.persist, formatDuration)}`,
    );
    console.log(
      `입력 봉: ${formatDistribution(report.distributions.input.candles)}`,
    );
    console.log(
      `입력 종목: ${formatDistribution(report.distributions.input.symbols)}`,
    );
    console.log(
      `결과 행: ${formatDistribution(report.distributions.output.rows)}`,
    );
    console.log(
      `결과 payload: ${formatDistribution(report.distributions.output.estimatedPayloadBytes, formatBytes)}`,
    );

    if (!report.readiness.readyForSizing) {
      console.log("용량 산정: 표본 부족");
      for (const reason of report.readiness.reasons)
        console.log(`  - ${reason}`);
      return;
    }
    console.log(
      `worker 계획 메모리(p95 + 25%): ${formatBytes(report.sizing.plannedBytesPerWorker!)}`,
    );
    if (report.sizing.memoryConcurrencyCap === null) {
      console.log(
        "에이전트 메모리 예산별 동시성: --agent-budget-mib를 지정하면 계산합니다.",
      );
    } else {
      console.log(
        `에이전트 메모리 예산 기준 동시성 상한: ${report.sizing.memoryConcurrencyCap}`,
      );
    }
    console.log(
      `15분 순차 seed shard 후보: ${report.sizing.sequentialSeedsPerShardCandidate}개`,
    );
  } finally {
    sqlite.close();
  }
}

/** 저장된 DART 원문 스냅샷만으로 자본변동 잔여 gap 연도를 외부 호출 없이 재처리한다. */
async function factsReprocessActionGaps(argv: readonly string[]): Promise<void> {
  const allGapped = argv.includes("--all");
  const unknown = argv.filter((arg) => arg !== "--all");
  if (unknown.length > 0) {
    throw new Error(`지원하지 않는 옵션입니다: ${unknown.join(", ")}`);
  }
  const config = loadConfig();
  const container = createContainer(config);
  try {
    const report =
      await container.factSyncService.reprocessCachedCorporateActionGaps({
        allGapped,
      });
    console.log(
      `자본변동 잔여 gap 오프라인 재처리 완료: 대상 ${report.checkedSymbolYears}건, ` +
        `재처리 ${report.reprocessedSymbolYears}건 (해소 ${report.resolvedSymbolYears}건, 잔여 ${report.remainingGapSymbolYears}건), ` +
        `캐시 미스 생략 ${report.skippedCacheMiss}건, 저장 팩트 ${report.savedFacts}건`,
    );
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
    case "krx:backfill-non-trading":
      await krxBackfillNonTrading(process.argv.slice(3));
      break;
    case "backtest:telemetry-report":
      backtestTelemetryReport(process.argv.slice(3));
      break;
    case "facts:reprocess-action-gaps":
      await factsReprocessActionGaps(process.argv.slice(3));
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
      console.log(
        "  krx:backfill-non-trading  이미 수집한 구간의 거래불가일 채우기 (--from <날짜> --to <날짜>)",
      );
      console.log(
        "  backtest:telemetry-report  최근 실행 비용 보고서 (--since-days 30 [--agent-budget-mib N])",
      );
      console.log(
        "  facts:reprocess-action-gaps  저장된 DART 원문만으로 자본변동 잔여 gap 오프라인 재처리 ([--all])",
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
