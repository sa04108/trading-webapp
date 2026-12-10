import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import {
  CRYPTO_TIMEFRAME_MS,
  type CryptoBlockEvaluationDetail,
  type CryptoCandle,
} from "../../src/shared/crypto.js";
import { CryptoCandleStore } from "../../src/server/modules/crypto/crypto-candle-store.js";
import { CryptoBacktestService } from "../../src/server/modules/crypto/crypto-backtest-service.js";
import { CryptoBlockEvaluationService } from "../../src/server/modules/crypto/crypto-block-evaluation-service.js";
import { CryptoPaperService } from "../../src/server/modules/crypto/crypto-paper-service.js";
import { registerCryptoRoutes } from "../../src/server/modules/crypto/routes.js";
import { waitForCondition } from "../helpers/wait-for-condition.js";

const DAY_MS = 86_400_000;
const UNIT_1H = CRYPTO_TIMEFRAME_MS["1h"];

describe("코인 다중 블록 분할 평가(C2) + BTC 일봉 레짐(C1) + 비용 민감도(C3) 통합 흐름", () => {
  it("65일 구간을 30일×3블록으로 분할 평가해 평균·SD·비용 스트레스 집계를 저장하고 삭제한다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-blocks-"));
    const dbPath = path.join(dir, "app.sqlite");
    const dataRoot = path.join(dir, "market-data");
    const tempRoot = path.join(dir, "temp");

    const rangeStartMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = Date.parse("2026-03-10T00:00:00.000Z");

    // 2025-12-20 ~ 2026-03-08 1시간봉 생성 (블록마다 다른 가격 파동)
    const hourlyCandles: CryptoCandle[] = [];
    const startGen = rangeStartMs - 10 * DAY_MS;
    const totalHours = 80 * 24;
    for (let i = 0; i < totalHours; i++) {
      const s = startGen + i * UNIT_1H;
      const cycle = i % 72;
      const base = 100_000 + Math.floor(i / 24) * 200;
      const price = cycle === 24 ? base * 1.06 : cycle >= 25 && cycle <= 30 ? base * 1.12 : base;
      hourlyCandles.push({
        market: "KRW-ETH",
        startMs: s,
        endMs: s + UNIT_1H,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: 100,
        turnover: cycle === 24 ? 500_000_000 : 100_000_000,
      });
    }

    // BTC 일봉: 점진적 상승(레짐 게이트 통과)
    const btcDailyCandles: CryptoCandle[] = [];
    for (let d = -30; d < 80; d++) {
      const s = rangeStartMs + d * DAY_MS;
      const close = 100_000_000 + (d + 30) * 500_000;
      btcDailyCandles.push({
        market: "KRW-BTC",
        startMs: s,
        endMs: s + DAY_MS,
        open: close,
        high: close,
        low: close,
        close,
        volume: 1000,
        turnover: close * 1000,
      });
    }

    let dailyFetchCalls = 0;
    const db = openDatabase(dbPath);
    const store = new CryptoCandleStore({
      dataRoot,
      fetcher: async (_market, _tf, fromMs, toMs) =>
        hourlyCandles.filter((c) => c.startMs >= fromMs && c.endMs <= toMs),
      dailyFetcher: async (_market, fromMs, toMs) => {
        dailyFetchCalls++;
        return btcDailyCandles.filter((c) => c.startMs >= fromMs && c.endMs <= toMs);
      },
      now: () => now,
    });
    const backtests = new CryptoBacktestService({
      db: db.sqlite,
      candleStore: store,
      tempRoot,
      now: () => now,
      inlineExecute: true,
    });
    const blockEvaluations = new CryptoBlockEvaluationService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
    });
    const paper = new CryptoPaperService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
    });

    const app = Fastify();
    registerCryptoRoutes(
      app,
      backtests,
      paper,
      async (request, reply) => {
        const owner = request.headers["x-test-owner"];
        if (typeof owner !== "string") {
          await reply.code(401).send({ error: "인증이 필요합니다" });
          return;
        }
        request.authUser = { id: owner, username: owner };
      },
      blockEvaluations,
    );

    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/crypto/block-evaluations",
        headers: { "x-test-owner": "user-1" },
        payload: {
          mode: "SINGLE",
          strategyId: "crypto-donchian-breakout",
          market: "KRW-ETH",
          timeframe: "1h",
          startDate: "2026-01-01",
          endDate: "2026-03-06",
          blockDays: 30,
          initialCash: 10_000_000,
          parameters: {
            breakoutBars: 10,
            exitChannelBars: 5,
            breakoutBps: 10,
            volumeBars: 10,
            volumeMultiplier: 1.5,
            trendEmaBars: 0,
            allocationPct: 80,
            stopLossPct: 5,
            takeProfitPct: 10,
            trailingStopPct: 2,
            cooldownMinutes: 0,
            maxHoldingMinutes: 0,
            dailyLossLimitPct: 0,
            btcRegimeEmaDays: 5,
          },
          execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 50 },
        },
      });
      expect(createRes.statusCode).toBe(202);
      const { id } = createRes.json() as { id: string };

      await waitForCondition(
        () => blockEvaluations.get("user-1", id),
        (item) => item?.status === "COMPLETED" || item?.status === "FAILED",
        {
          signal: AbortSignal.timeout(10_000),
          timeoutMs: 10_000,
          intervalMs: 20,
          label: "block evaluation completion",
        },
      );

      const getRes = await app.inject({
        method: "GET",
        url: `/crypto/block-evaluations/${id}`,
        headers: { "x-test-owner": "user-1" },
      });
      expect(getRes.statusCode).toBe(200);
      const detail = getRes.json() as CryptoBlockEvaluationDetail;
      expect(detail.status).toBe("COMPLETED");

      expect(dailyFetchCalls).toBeGreaterThan(0);
      expect(detail.completedBlocks).toBe(3);
      expect(detail.totalBlocks).toBe(3);
      expect(detail.result).not.toBeNull();
      expect(detail.result!.blockCount).toBe(3);
      expect(detail.result!.blocks.map((b) => b.days)).toEqual([30, 30, 5]);
      expect(detail.result!.doubleSlippageBps).toBe(10);
      expect(detail.result!.avgGrossReturn).toBeGreaterThanOrEqual(detail.result!.avgReturn);

      const listRes = await app.inject({
        method: "GET",
        url: "/crypto/block-evaluations",
        headers: { "x-test-owner": "user-1" },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().evaluations).toHaveLength(1);

      const delRes = await app.inject({
        method: "DELETE",
        url: `/crypto/block-evaluations/${id}`,
        headers: { "x-test-owner": "user-1" },
      });
      expect(delRes.statusCode).toBe(204);
    } finally {
      await blockEvaluations.close();
      await backtests.close();
      await paper.close();
      await app.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("신규 전략 3종(변동성 타깃 4h/1d·스퀴즈 1h·BTC 상대강도 1h) 모두 C2 다중 블록 평가와 C3 비용 비교를 완료한다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-blocks-3strat-"));
    const dbPath = path.join(dir, "app.sqlite");
    const dataRoot = path.join(dir, "market-data");
    const tempRoot = path.join(dir, "temp");

    const rangeStartMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = Date.parse("2026-03-10T00:00:00.000Z");
    const unit4h = CRYPTO_TIMEFRAME_MS["4h"];

    const genCandles = (
      market: string,
      unitMs: number,
      fromMs: number,
      bars: number,
      priceAt: (i: number) => { open: number; high: number; low: number; close: number; turnover: number },
    ): CryptoCandle[] =>
      Array.from({ length: bars }, (_, i) => {
        const s = fromMs + i * unitMs;
        const p = priceAt(i);
        return {
          market,
          startMs: s,
          endMs: s + unitMs,
          open: p.open,
          high: p.high,
          low: p.low,
          close: p.close,
          volume: p.turnover / p.close,
          turnover: p.turnover,
        };
      });

    // 1h ETH/BTC, 4h BTC, 1d BTC 캔들 생성
    const start1h = rangeStartMs - 10 * DAY_MS;
    const eth1h = genCandles("KRW-ETH", UNIT_1H, start1h, 80 * 24, (i) => {
      const cycle = i % 96;
      const base = 3_000_000 + Math.floor(i / 24) * 5_000;
      const close = cycle >= 48 && cycle <= 60 ? base * 1.08 : base;
      return {
        open: close,
        high: close * 1.006,
        low: close * 0.994,
        close,
        turnover: cycle === 48 ? 600_000_000 : 100_000_000,
      };
    });
    const btc1h = genCandles("KRW-BTC", UNIT_1H, start1h, 80 * 24, (i) => {
      const close = 100_000_000 + i * 5_000;
      return { open: close, high: close * 1.004, low: close * 0.996, close, turnover: 500_000_000 };
    });
    const btc4h = genCandles("KRW-BTC", unit4h, rangeStartMs - 15 * DAY_MS, 85 * 6, (i) => {
      const wave = Math.sin(i / 8) * 6_000_000;
      const close = 100_000_000 + i * 150_000 + wave;
      return { open: close, high: close * 1.015, low: close * 0.985, close, turnover: 800_000_000 };
    });
    const btc1d = genCandles("KRW-BTC", DAY_MS, rangeStartMs - 40 * DAY_MS, 120, (i) => {
      const close = 95_000_000 + i * 350_000 + Math.sin(i / 4) * 3_000_000;
      return { open: close, high: close * 1.02, low: close * 0.98, close, turnover: 2_000_000_000 };
    });

    const fetchedPairs: string[] = [];
    const db = openDatabase(dbPath);
    const store = new CryptoCandleStore({
      dataRoot,
      fetcher: async (market, tf, fromMs, toMs) => {
        fetchedPairs.push(`${market}:${tf}`);
        const pool = tf === "4h" ? btc4h : market === "KRW-BTC" ? btc1h : eth1h;
        return pool.filter((c) => c.startMs >= fromMs && c.endMs <= toMs);
      },
      dailyFetcher: async (market, fromMs, toMs) => {
        fetchedPairs.push(`${market}:1d`);
        return btc1d.filter((c) => c.startMs >= fromMs && c.endMs <= toMs);
      },
      now: () => now,
    });
    const backtests = new CryptoBacktestService({
      db: db.sqlite,
      candleStore: store,
      tempRoot,
      now: () => now,
      inlineExecute: true,
    });
    const blockEvaluations = new CryptoBlockEvaluationService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
    });
    const paper = new CryptoPaperService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
    });

    const app = Fastify();
    registerCryptoRoutes(
      app,
      backtests,
      paper,
      async (request, _reply) => {
        request.authUser = { id: "user-1", username: "user-1" };
      },
      blockEvaluations,
    );

    const runAndWait = async (payload: Record<string, unknown>) => {
      const createRes = await app.inject({
        method: "POST",
        url: "/crypto/block-evaluations",
        payload,
      });
      expect(createRes.statusCode).toBe(202);
      const { id } = createRes.json() as { id: string };
      await waitForCondition(
        () => blockEvaluations.get("user-1", id),
        (item) => item?.status === "COMPLETED" || item?.status === "FAILED",
        {
          signal: AbortSignal.timeout(10_000),
          timeoutMs: 10_000,
          intervalMs: 20,
          label: `block evaluation ${String(payload.strategyId)}`,
        },
      );
      const res = await app.inject({ method: "GET", url: `/crypto/block-evaluations/${id}` });
      expect(res.statusCode).toBe(200);
      return res.json() as CryptoBlockEvaluationDetail;
    };

    try {
      // 1) 변동성 타깃 추세추종 (4h + 1d)
      const vol4h = await runAndWait({
        mode: "SINGLE",
        strategyId: "crypto-vol-target-trend",
        market: "KRW-BTC",
        timeframe: "4h",
        startDate: "2026-01-01",
        endDate: "2026-03-01",
        blockDays: 30,
        parameters: {
          fastEmaBars: 4,
          slowEmaBars: 12,
          atrBars: 6,
          targetDailyVolPct: 2,
          minAllocationPct: 20,
          allocationPct: 90,
          stopLossPct: 5,
          takeProfitPct: 0,
          trailingStopPct: 4,
          cooldownMinutes: 0,
          maxHoldingMinutes: 0,
          dailyLossLimitPct: 0,
          btcRegimeEmaDays: 0,
        },
        execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
      });
      expect(vol4h.status).toBe("COMPLETED");
      expect(vol4h.result!.blockCount).toBe(2);
      expect(vol4h.result!.avgGrossReturn).toBeGreaterThanOrEqual(vol4h.result!.avgReturn);

      const vol1d = await runAndWait({
        mode: "SINGLE",
        strategyId: "crypto-vol-target-trend",
        market: "KRW-BTC",
        timeframe: "1d",
        startDate: "2026-01-01",
        endDate: "2026-03-01",
        blockDays: 30,
        parameters: {
          fastEmaBars: 3,
          slowEmaBars: 10,
          atrBars: 5,
          targetDailyVolPct: 2,
          minAllocationPct: 20,
          allocationPct: 90,
          stopLossPct: 8,
          takeProfitPct: 0,
          trailingStopPct: 5,
          cooldownMinutes: 0,
          maxHoldingMinutes: 0,
          dailyLossLimitPct: 0,
          btcRegimeEmaDays: 0,
        },
        execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
      });
      expect(vol1d.status).toBe("COMPLETED");
      expect(vol1d.result!.blockCount).toBe(2);
      expect(fetchedPairs).toContain("KRW-BTC:1d");

      // 2) 변동성 스퀴즈 돌파 (1h)
      const squeeze = await runAndWait({
        mode: "SINGLE",
        strategyId: "crypto-squeeze-breakout",
        market: "KRW-ETH",
        timeframe: "1h",
        startDate: "2026-01-01",
        endDate: "2026-03-01",
        blockDays: 30,
        parameters: {
          bandBars: 12,
          bbStdDev: 2,
          kcAtrMult: 1.5,
          squeezeLookbackBars: 6,
          volumeBars: 12,
          volumeMultiplier: 1.5,
          trendEmaBars: 0,
          allocationPct: 80,
          stopLossPct: 4,
          takeProfitPct: 10,
          trailingStopPct: 2,
          cooldownMinutes: 0,
          maxHoldingMinutes: 0,
          dailyLossLimitPct: 0,
          btcRegimeEmaDays: 0,
        },
        execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
      });
      expect(squeeze.status).toBe("COMPLETED");
      expect(squeeze.result!.blockCount).toBe(2);
      expect(squeeze.result!.avgGrossReturn).toBeGreaterThanOrEqual(squeeze.result!.avgReturn);

      // 3) BTC 상대강도 돌파 (1h, KRW-BTC 자동 확보 검증)
      const btcRs = await runAndWait({
        mode: "SINGLE",
        strategyId: "crypto-btc-rs-breakout",
        market: "KRW-ETH",
        timeframe: "1h",
        startDate: "2026-01-01",
        endDate: "2026-03-01",
        blockDays: 30,
        parameters: {
          rsBreakoutBars: 12,
          rsExitBars: 6,
          rsBreakoutBps: 10,
          btcTrendEmaBars: 10,
          volumeBars: 12,
          volumeMultiplier: 1.5,
          allocationPct: 70,
          stopLossPct: 4,
          takeProfitPct: 10,
          trailingStopPct: 2,
          cooldownMinutes: 0,
          maxHoldingMinutes: 0,
          dailyLossLimitPct: 0,
          btcRegimeEmaDays: 5,
        },
        execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
      });
      expect(btcRs.status).toBe("COMPLETED");
      expect(btcRs.result!.blockCount).toBe(2);
      expect(btcRs.result!.doubleSlippageBps).toBe(10);
      expect(btcRs.result!.avgGrossReturn).toBeGreaterThanOrEqual(btcRs.result!.avgReturn);
      expect(fetchedPairs).toContain("KRW-BTC:1h");
    } finally {
      await blockEvaluations.close();
      await backtests.close();
      await paper.close();
      await app.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
