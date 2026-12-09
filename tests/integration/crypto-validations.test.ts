import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import {
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
} from "../../src/shared/crypto.js";
import type {
  BacktestHistoryExtras,
  BacktestLineage,
} from "../../src/shared/schemas/backtest-experiments.js";
import type { PeriodValidationDto } from "../../src/shared/schemas/period-validation.js";
import { CryptoCandleStore } from "../../src/server/modules/crypto/crypto-candle-store.js";
import { CryptoBacktestService } from "../../src/server/modules/crypto/crypto-backtest-service.js";
import { CryptoPaperService } from "../../src/server/modules/crypto/crypto-paper-service.js";
import { registerCryptoRoutes } from "../../src/server/modules/crypto/routes.js";
import { registerCryptoValidationRoutes } from "../../src/server/modules/crypto/crypto-validation-routes.js";
import { waitForCondition } from "../helpers/wait-for-condition.js";

const UNIT_1H = CRYPTO_TIMEFRAME_MS["1h"];
const START_MS = Date.parse("2026-01-01T00:00:00.000Z");

function buildHourlyCandles(days: number, warmupBars: number): CryptoCandle[] {
  const total = days * 24 + warmupBars;
  const candles: CryptoCandle[] = [];
  for (let i = 0; i < total; i++) {
    const startMs = START_MS + (i - warmupBars) * UNIT_1H;
    // 2일(48시간) 주기로 파동을 만들어 각 8일 IS·5일 OOS 회차마다 복수의 진입·청산과 일별 변동이 생기도록 구성한다.
    const cycle = i % 48;
    const price =
      cycle < 12
        ? 100_000
        : cycle < 28
          ? 100_000 + (cycle - 12) * 1_000
          : cycle < 40
            ? 116_000 - (cycle - 28) * 1_200
            : 101_000;
    candles.push({
      market: "KRW-BTC",
      startMs,
      endMs: startMs + UNIT_1H,
      open: price,
      high: price * 1.005,
      low: price * 0.995,
      close: price,
      volume: 15,
      turnover: 15 * price,
    });
  }
  return candles;
}

const baseRequest: CryptoBacktestRequest = {
  mode: "SINGLE",
  strategyId: "crypto-donchian-breakout",
  market: "KRW-BTC",
  timeframe: "1h",
  startDate: "2026-01-01",
  endDate: "2026-01-24",
  initialCash: 10_000_000,
  parameters: {
    breakoutBars: 6,
    exitChannelBars: 3,
    breakoutBps: 0,
    volumeBars: 6,
    volumeMultiplier: 1.0,
    trendEmaBars: 0,
    allocationPct: 80,
    stopLossPct: 5,
    takeProfitPct: 0,
    trailingStopPct: 3,
    cooldownMinutes: 0,
    maxHoldingMinutes: 0,
    dailyLossLimitPct: 0,
    btcRegimeEmaDays: 0,
  },
  execution: {
    feeBps: 5,
    slippageBps: 5,
    maxParticipationPct: 50,
  },
};

describe("코인 홀드아웃·워크포워드 기간검증 통합 흐름", () => {
  it("캐시된 캔들을 재사용해 홀드아웃·워크포워드 최적화, 계보·요약 집계, 삭제 제약을 검증한다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-validations-"));
    const dbPath = path.join(dir, "app.sqlite");
    const dataRoot = path.join(dir, "market-data");
    const tempRoot = path.join(dir, "temp");

    const candles = buildHourlyCandles(24, 30);
    const now = Date.parse("2026-02-01T00:00:00.000Z");
    let fetchCalls = 0;

    const fetcher = async (_market: string, _tf: "5m" | "15m" | "1h", fromMs: number, toMs: number) => {
      fetchCalls++;
      return candles.filter((c) => c.startMs >= fromMs && c.endMs <= toMs);
    };

    const db = openDatabase(dbPath);
    const store = new CryptoCandleStore({ dataRoot, fetcher, now: () => now });
    const backtests = new CryptoBacktestService({
      db: db.sqlite,
      candleStore: store,
      tempRoot,
      now: () => now,
      inlineExecute: true,
    });
    const paper = new CryptoPaperService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
    });

    const finished: PeriodValidationDto[] = [];
    const app = Fastify();
    const requireAuth = async (
      request: { headers: Record<string, unknown>; authUser?: { id: string; username: string } },
      reply: { code: (c: number) => { send: (body: unknown) => Promise<void> } },
    ) => {
      const owner = request.headers["x-test-owner"];
      if (typeof owner !== "string") {
        await reply.code(401).send({ error: "인증이 필요합니다" });
        return;
      }
      request.authUser = { id: owner, username: owner };
    };

    registerCryptoRoutes(app, backtests, paper, requireAuth as never);
    const validations = registerCryptoValidationRoutes(
      app,
      db,
      backtests,
      requireAuth as never,
      (exp) => finished.push(exp),
    );

    try {
      backtests.start();

      // 1. 원본 코인 백테스트 실행
      const submitRes = await app.inject({
        method: "POST",
        url: "/crypto/backtests",
        headers: { "x-test-owner": "user-a" },
        payload: baseRequest,
      });
      expect(submitRes.statusCode).toBe(202);
      const { id: sourceId } = submitRes.json() as { id: string };

      const source = await waitForCondition(
        () => backtests.detail("user-a", sourceId),
        (row) => row?.status === "COMPLETED" || row?.status === "FAILED",
        { signal: AbortSignal.timeout(15_000), timeoutMs: 10_000, label: "원본 코인 백테스트" },
      );
      expect(source?.status).toBe("COMPLETED");
      expect(source?.result?.evaluatedDays).toBe(24);
      const callsAfterSource = fetchCalls;

      // 2. 일 단위 워크포워드 + 파라미터 최적화 미리보기 및 생성
      const wfConfig = {
        mode: "WALK_FORWARD" as const,
        trainDays: 8,
        testDays: 5,
        embargoDays: 1,
        optimization: {
          axes: [{ key: "breakoutBars", values: [6, 10] }],
          objective: "sharpe" as const,
          minTrades: 1,
          maxDrawdownPct: 50,
        },
      };
      const previewRes = await app.inject({
        method: "POST",
        url: `/crypto/backtests/${sourceId}/validations/preview`,
        headers: { "x-test-owner": "user-a" },
        payload: wfConfig,
      });
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.json().plan.folds).toHaveLength(3);
      expect(previewRes.json().plan.totalRuns).toBe(12);

      const createRes = await app.inject({
        method: "POST",
        url: `/crypto/backtests/${sourceId}/validations`,
        headers: { "x-test-owner": "user-a" },
        payload: wfConfig,
      });
      expect(createRes.statusCode).toBe(201);
      const { experiment: created } = createRes.json() as { experiment: PeriodValidationDto };
      // 모든 후보 워밍업을 검증 생성 시점에 1회 확보한 뒤, 12개 하위 실행에서는 추가 fetcher 호출이 0이어야 한다.
      const callsAfterCreate = fetchCalls;
      expect(callsAfterCreate).toBeLessThanOrEqual(callsAfterSource + 1);

      // 펌프를 반복해 모든 회차(IS 후보 → OOS + BASELINE) 완료까지 진행
      const completed = await waitForCondition(
        () => {
          void validations.pump();
          return validations.get("user-a", created.id);
        },
        (exp) => exp?.status === "COMPLETED" || exp?.status === "FAILED",
        { signal: AbortSignal.timeout(20_000), timeoutMs: 15_000, intervalMs: 50, label: "코인 워크포워드 검증" },
      );
      expect(completed?.status).toBe("COMPLETED");
      expect(finished).toHaveLength(1);
      expect(fetchCalls).toBe(callsAfterCreate);

      const oosTrials = completed!.trials.filter((t) => t.role === "OOS");
      expect(oosTrials).toHaveLength(3);
      expect(oosTrials.every((t) => t.status === "COMPLETED" && t.jobId !== null)).toBe(true);

      // 3. 검증 하위 실행은 일반 목록과 그룹에서 숨겨져야 한다.
      const listRes = await app.inject({
        method: "GET",
        url: "/crypto/backtests?limit=50&offset=0",
        headers: { "x-test-owner": "user-a" },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().total).toBe(1);
      expect(listRes.json().runs[0].id).toBe(sourceId);

      // 4. 계보(Lineage) 및 실험 집계(Summary) 검증
      const oosRunId = oosTrials[0]!.jobId!;
      const lineageRes = await app.inject({
        method: "GET",
        url: `/crypto/backtests/${oosRunId}/lineage`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(lineageRes.statusCode).toBe(200);
      const lineage = lineageRes.json() as BacktestLineage;
      expect(lineage.kind).toBe("validation");
      expect(lineage.complete).toBe(true);
      expect(lineage.items.map((item) => item.label)).toEqual([
        "백테스트",
        `결과 ${sourceId.slice(-6)}`,
        "기간검증",
        `검증 ${created.id.slice(-6)}`,
        expect.stringContaining("1회차 · OOS 검증"),
      ]);

      const summaryRes = await app.inject({
        method: "GET",
        url: `/crypto/experiments/summary?jobIds=${encodeURIComponent(sourceId)}`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(summaryRes.statusCode).toBe(200);
      const { summaries } = summaryRes.json() as { summaries: BacktestHistoryExtras[] };
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.validation).toMatchObject({
        experimentCount: 1,
        activeCount: 0,
        completedCount: 1,
        modes: { HOLDOUT: 0, WALK_FORWARD: 1 },
      });
      expect(summaries[0]!.validation.returns.count).toBe(1);

      // 5. 하위 실행 단독 삭제는 409로 거부되고, 검증 삭제 시 하위 실행까지 정리되며 원본은 남는다.
      const rejectTrialDel = await app.inject({
        method: "POST",
        url: "/crypto/history/delete",
        headers: { "x-test-owner": "user-a" },
        payload: { ids: [oosRunId] },
      });
      expect(rejectTrialDel.statusCode).toBe(409);

      const delValRes = await app.inject({
        method: "DELETE",
        url: `/crypto/validations/${created.id}`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(delValRes.statusCode).toBe(204);
      expect(validations.get("user-a", created.id)).toBeNull();
      expect(backtests.detail("user-a", oosRunId)).toBeNull();
      expect(backtests.detail("user-a", sourceId)).not.toBeNull();
    } finally {
      await validations.stop();
      await app.close();
      await paper.close();
      await backtests.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
