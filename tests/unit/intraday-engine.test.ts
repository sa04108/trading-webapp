import { describe, expect, it } from "vitest";
import {
  INTRADAY_STRATEGIES,
  getIntradayStrategy,
  intradayRunRequestSchema,
} from "../../src/shared/schemas/intraday-strategies.js";
import {
  LEGACY_INTRADAY_STRATEGY_IDS,
  intradayRequestSchema,
  type IntradayBar,
  type IntradayRequest,
} from "../../src/shared/schemas/intraday.js";
import { runIntradayBacktest } from "../../src/runtime/modules/intraday/domain/engine.js";
import {
  advanceIntradaySession,
  initialIntradayState,
} from "../../src/runtime/modules/intraday/domain/session-engine.js";

function makeRequest(
  strategyId: (typeof INTRADAY_STRATEGIES)[number]["id"],
  overrides: {
    period?: { from: string; to: string };
    initialCash?: number;
    parameters?: Record<string, number>;
    execution?: Partial<IntradayRequest["execution"]>;
  } = {},
): IntradayRequest {
  const def = getIntradayStrategy(strategyId);
  return intradayRunRequestSchema.parse({
    mode: "intraday",
    strategyId,
    symbol: "005930",
    period: overrides.period ?? { from: "2026-11-12", to: "2026-11-12" },
    timeframe: "5m",
    initialCash: overrides.initialCash ?? 1_000_000,
    parameters: { ...def.defaults, ...(overrides.parameters ?? {}) },
    execution: {
      holdingPolicy: def.holdingPolicy,
      commissionBps: 1.5,
      taxBps: 20,
      slippageBps: 0,
      latencyMs: 1,
      orderExpiryMinutes: 3,
      maxParticipationPct: 10,
      ...(overrides.execution ?? {}),
    },
  });
}

function makeDayBars(
  day: string,
  builder: (minute: number) => { open: number; high: number; low: number; close: number; volume: number },
): IntradayBar[] {
  const start = Date.parse(`${day}T09:00:00+09:00`);
  return Array.from({ length: 380 }, (_, idx) => {
    const minute = idx + 1;
    return {
      endMs: start + minute * 60_000,
      ...builder(minute),
    };
  });
}

describe("분봉 스키마·전략 정책 제약", () => {
  it("신규 6전략은 5분봉·고정 보유 정책을 통과하고 15분봉·보유 정책 불일치·폐기 5전략은 거부한다", () => {
    for (const def of INTRADAY_STRATEGIES) {
      expect(def.timeframes).toEqual(["5m"]);
      const valid = makeRequest(def.id);
      expect(valid.execution.holdingPolicy).toBe(def.holdingPolicy);

      // 15분봉 거부
      const badTf = intradayRunRequestSchema.safeParse({ ...valid, timeframe: "15m" });
      expect(badTf.success).toBe(false);

      // 고정 보유 정책 불일치 거부
      const wrongPolicy = def.holdingPolicy === "DAY_ONLY" ? "ALLOW_OVERNIGHT" : "DAY_ONLY";
      const badPolicy = intradayRunRequestSchema.safeParse({
        ...valid,
        execution: { ...valid.execution, holdingPolicy: wrongPolicy },
      });
      expect(badPolicy.success).toBe(false);
    }

    // 폐기 5전략 모두 신규 실행 거부
    for (const legacyId of LEGACY_INTRADAY_STRATEGY_IDS) {
      const def = getIntradayStrategy(legacyId);
      const parsed = intradayRequestSchema.parse({
        mode: "intraday",
        strategyId: legacyId,
        symbol: "005930",
        period: { from: "2026-11-12", to: "2026-11-12" },
        timeframe: def.defaultTimeframe,
        initialCash: 1_000_000,
        parameters: { ...def.defaults },
        execution: {
          holdingPolicy: def.holdingPolicy,
          commissionBps: 1.5,
          taxBps: 20,
          slippageBps: 5,
          latencyMs: 1000,
          orderExpiryMinutes: 3,
          maxParticipationPct: 1,
        },
      });
      expect(intradayRunRequestSchema.safeParse(parsed).success).toBe(false);
    }
  });
});

describe("분봉 엔진 체결·추격 가드·비용·직렬화", () => {
  it("추격 가드(+0.5%): 신호 봉 종가 대비 체결 시가가 +0.5%를 초과하면 진입을 취소하고 진단 카운터를 기록한다", () => {
    const day = "2026-11-12";
    const req = makeRequest("intraday-opening-range-breakout", {
      period: { from: day, to: day },
      parameters: {
        openingMinutes: 15,
        breakoutBufferBps: 0,
        minRangePct: 1,
        maxRangePct: 3,
        breakoutVolumeMultiple: 1,
        entryDeadlineMinutes: 60,
      },
      execution: { latencyMs: 1, commissionBps: 1.5, taxBps: 20, slippageBps: 0 },
    });

    // 09:01~09:15 시초 범위 10,000~10,150(1.5%), 09:20에 10,200 돌파 신호 → 09:21 시가 10,260(+0.59% > +0.5%)
    const gappedBars = makeDayBars(day, (m) => {
      if (m <= 15) return { open: 10000, high: 10150, low: 10000, close: 10100, volume: 1000 };
      if (m <= 20) return { open: 10100, high: 10200, low: 10100, close: 10200, volume: 1200 };
      if (m === 21) return { open: 10260, high: 10260, low: 10260, close: 10260, volume: 1000 };
      return { open: 10260, high: 10260, low: 10260, close: 10260, volume: 1000 };
    });
    const blocked = runIntradayBacktest({
      request: req,
      bars: gappedBars,
      tradingDates: [day],
      dataRevision: "rev-chase-block",
    });
    expect(blocked.fills).toHaveLength(0);
    expect(blocked.diagnostics?.chaseGuardBlocked).toBe(1);
    expect(blocked.orderEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "CANCELLED", reason: expect.stringContaining("+0.5%") }),
      ]),
    );

    // 09:21 시가 10,240(+0.39% <= +0.5%)이면 정상 체결되고 비용 3항목이 분리 집계된다.
    const okBars = makeDayBars(day, (m) => {
      if (m <= 15) return { open: 10000, high: 10150, low: 10000, close: 10100, volume: 1000 };
      if (m <= 20) return { open: 10100, high: 10200, low: 10100, close: 10200, volume: 1200 };
      return { open: 10240, high: 10240, low: 10240, close: 10240, volume: 1000 };
    });
    const filled = runIntradayBacktest({
      request: req,
      bars: okBars,
      tradingDates: [day],
      dataRevision: "rev-chase-ok",
    });
    expect(filled.diagnostics?.chaseGuardBlocked).toBe(0);
    expect(filled.fills.map((f) => f.side)).toEqual(["BUY", "SELL"]);
    expect(filled.metrics.commissionCosts).toBeGreaterThan(0);
    expect(filled.metrics.taxCosts).toBeGreaterThan(0);
    expect(filled.metrics.totalCosts).toBeCloseTo(
      (filled.metrics.commissionCosts ?? 0) +
        (filled.metrics.taxCosts ?? 0) +
        (filled.metrics.slippageCosts ?? 0),
      6,
    );
  });

  it("직렬화 후 재개한 세션은 연속 실행과 동일한 체결·잔고를 만든다", () => {
    const day = "2026-11-12";
    const req = makeRequest("intraday-opening-range-breakout", {
      period: { from: day, to: day },
      parameters: { openingMinutes: 15, breakoutBufferBps: 0, minRangePct: 1, maxRangePct: 3, breakoutVolumeMultiple: 1 },
    });
    const bars = makeDayBars(day, (m) => {
      if (m <= 15) return { open: 10000, high: 10150, low: 10000, close: 10100, volume: 1000 };
      if (m <= 20) return { open: 10100, high: 10200, low: 10100, close: 10200, volume: 1200 };
      return { open: 10200, high: 10200, low: 10200, close: 10200, volume: 1000 };
    });
    const full = advanceIntradaySession(req, initialIntradayState(req), bars, {
      throughMs: bars.at(-1)!.endMs,
    });
    const mid = advanceIntradaySession(req, initialIntradayState(req), bars.slice(0, 25), {
      throughMs: bars[24]!.endMs,
    });
    const restored = JSON.parse(JSON.stringify(mid.state));
    const tail = advanceIntradaySession(req, restored, bars.slice(25), {
      throughMs: bars.at(-1)!.endMs,
    });
    expect([...mid.fills, ...tail.fills]).toEqual(full.fills);
    expect(tail.state.cash).toBeCloseTo(full.state.cash, 6);
    expect(tail.state.quantity).toBe(full.state.quantity);
  });
});

describe("오버나잇 스윙 전략 (B1·B2·B3) 및 워밍업 백필·자본변동", () => {
  it("B1: 저장 분봉 워밍업 백필 후 15:05 진입 → 익일 09:01 갭 손절(09:02 체결)과 09:30 마감 청산(09:31 체결)을 검증한다", () => {
    const warmupDates = ["2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11"];
    const warmupBars = warmupDates.flatMap((d) =>
      makeDayBars(d, () => ({ open: 10000, high: 10050, low: 9950, close: 10000, volume: 100 })),
    );
    const req = makeRequest("intraday-strong-close-continuation", {
      period: { from: "2026-11-12", to: "2026-11-13" },
      parameters: {
        dayReturnMinPct: 3,
        closePositionMin: 0.8,
        volumeLookbackDays: 5,
        volumeSurgeMultiple: 1.5,
        entryStartMinutes: 360,
        exitDeadlineMinutes: 30,
        takeProfitPct: 2,
        gapStopPct: 1.5,
      },
    });
    const entryDayBars = makeDayBars("2026-11-12", (m) => {
      // 시가 10,100 → 15:05 종가 10,400(전일 10,000 대비 +4%, 양봉, 종가위치 1.0), 거래량 200/분(2배)
      const price = m < 360 ? 10100 + Math.floor((m / 360) * 300) : 10400;
      return { open: m === 1 ? 10100 : price, high: price, low: m === 1 ? 10100 : price, close: price, volume: 200 };
    });

    // 케이스 1: 익일 09:01 시초 갭하락 -2% (10,190 <= 10,400 * 0.985) → 09:01 GAP_STOP 신호, 09:02 체결
    const gapDownDayBars = makeDayBars("2026-11-13", () => ({
      open: 10190,
      high: 10190,
      low: 10190,
      close: 10190,
      volume: 1000,
    }));
    const gapRes = runIntradayBacktest({
      request: req,
      warmupBars,
      bars: [...entryDayBars, ...gapDownDayBars],
      tradingDates: ["2026-11-12", "2026-11-13"],
      dataRevision: "rev-b1-gap",
    });
    // 워밍업 봉은 결과 processedBars/equity에 섞이지 않는다.
    expect(gapRes.processedBars).toBe(760);
    expect(gapRes.signals.map((s) => s.reason)).toEqual(["STRONG_CLOSE", "GAP_STOP"]);
    expect(gapRes.signals[1]!.atMs).toBe(Date.parse("2026-11-13T09:01:00+09:00"));
    expect(gapRes.fills[1]!.atMs).toBe(Date.parse("2026-11-13T09:02:00+09:00"));

    // 케이스 2: 익일 보합(10,450) → 09:30 확정 봉에서 TIME_EXIT 신호, 09:31 1분봉 시가 체결
    const flatNextDayBars = makeDayBars("2026-11-13", () => ({
      open: 10450,
      high: 10450,
      low: 10450,
      close: 10450,
      volume: 1000,
    }));
    const timeRes = runIntradayBacktest({
      request: req,
      warmupBars,
      bars: [...entryDayBars, ...flatNextDayBars],
      tradingDates: ["2026-11-12", "2026-11-13"],
      dataRevision: "rev-b1-time",
    });
    expect(timeRes.signals.map((s) => s.reason)).toEqual(["STRONG_CLOSE", "TIME_EXIT"]);
    expect(timeRes.signals[1]!.atMs).toBe(Date.parse("2026-11-13T09:30:00+09:00"));
    expect(timeRes.fills[1]!.atMs).toBe(Date.parse("2026-11-13T09:31:00+09:00"));
  });

  it("B2: 진입일을 1일차로 계산해 maxHoldingDays=2이면 2일차 15:15 판정 → 15:16 시가 청산하고 2:1 분할을 보정한다", () => {
    const warmupDates = ["2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10", "2026-11-11"];
    const warmupBars = warmupDates.flatMap((d) =>
      makeDayBars(d, () => ({ open: 10000, high: 10000, low: 9800, close: 9900, volume: 1000 })),
    );
    const req = makeRequest("intraday-trend-pullback-swing", {
      period: { from: "2026-11-12", to: "2026-11-13" },
      parameters: {
        pullbackMinPct: 5,
        pullbackMaxPct: 12,
        entryStartMinutes: 30,
        entryDeadlineMinutes: 300,
        takeProfitPct: 10,
        stopLossPct: 5,
        trailingStopPct: 8,
        maxHoldingDays: 2,
      },
    });
    // 1일차(11-12): 09:01~09:25 9,100 횡보 → 09:30에 9,200(5일 고점 10,000 대비 -8%, VWAP 위 + 고점 갱신) 진입
    const day1 = makeDayBars("2026-11-12", (m) => {
      if (m <= 25) return { open: 9100, high: 9120, low: 9080, close: 9100, volume: 1000 };
      return { open: 9200, high: 9200, low: 9200, close: 9200, volume: 1000 };
    });
    // 2일차(11-13): 2:1 액면분할로 가격 절반(4,600원) → 손절 오발동 없이 2일차 15:15 MAX_HOLD 청산
    const day2 = makeDayBars("2026-11-13", () => ({
      open: 4600,
      high: 4600,
      low: 4600,
      close: 4600,
      volume: 2000,
    }));
    const res = runIntradayBacktest({
      request: req,
      warmupBars,
      bars: [...day1, ...day2],
      tradingDates: ["2026-11-12", "2026-11-13"],
      corporateActions: [{ effectiveTsMs: Date.parse("2026-11-13T00:00:00+09:00"), ratio: 2 }],
      dataRevision: "rev-b2-split",
    });
    expect(res.diagnostics?.corporateActionAdjustments).toBe(1);
    expect(res.signals.map((s) => s.reason)).toEqual(["TREND_PULLBACK", "MAX_HOLD"]);
    expect(res.signals[1]!.atMs).toBe(Date.parse("2026-11-13T15:15:00+09:00"));
    expect(res.fills[1]!.qty).toBe(res.fills[0]!.qty * 2);
    expect(res.position.quantity).toBe(0);
  });
});
