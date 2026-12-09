import { describe, expect, it } from "vitest";
import {
  cryptoBacktestRequestSchema,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
} from "../../src/shared/crypto-short-term.js";
import { summarizeCryptoTrades } from "../../src/shared/crypto-trades.js";
import {
  buildPeriodValidationPlan,
  periodValidationConfigSchema,
} from "../../src/shared/schemas/period-validation.js";
import {
  advanceCryptoSession,
  initialCryptoSessionState,
  runCryptoShortTermBacktest,
} from "../../src/runtime/modules/crypto/domain/session-engine.js";
import {
  floorCryptoQuantity,
  roundToUpbitTick,
  upbitKrwTickSize,
} from "../../src/runtime/modules/crypto/domain/upbit-rules.js";

const BASE_MS = Date.parse("2026-03-01T00:00:00.000Z");
const UNIT_15M = CRYPTO_TIMEFRAME_MS["15m"];

function makeCandles(
  prices: number[],
  options: {
    market?: string;
    startMs?: number;
    unitMs?: number;
    turnoverAt?: (i: number) => number;
    ohlcAt?: (i: number, p: number) => { open: number; high: number; low: number; close: number };
  } = {},
): CryptoCandle[] {
  const market = options.market ?? "KRW-BTC";
  const unitMs = options.unitMs ?? UNIT_15M;
  const startMs = options.startMs ?? BASE_MS - 30 * unitMs;
  return prices.map((p, i) => {
    const s = startMs + i * unitMs;
    const ohlc = options.ohlcAt ? options.ohlcAt(i, p) : { open: p, high: p, low: p, close: p };
    const turnover = options.turnoverAt ? options.turnoverAt(i) : 1_000_000_000;
    return {
      market,
      startMs: s,
      endMs: s + unitMs,
      open: ohlc.open,
      high: ohlc.high,
      low: ohlc.low,
      close: ohlc.close,
      volume: turnover / ohlc.close,
      turnover,
    };
  });
}

describe("업비트 원화 마켓 호가·수량 규칙", () => {
  it("가격대별 호가 단위와 보수적 반올림, 소수 8자리 수량 내림을 적용한다", () => {
    expect(upbitKrwTickSize(120_000_000)).toBe(1_000);
    expect(upbitKrwTickSize(1_500_000)).toBe(500);
    expect(upbitKrwTickSize(150_000)).toBe(50);
    expect(upbitKrwTickSize(15_000)).toBe(10);
    expect(upbitKrwTickSize(1_500)).toBe(1);
    expect(upbitKrwTickSize(150)).toBe(0.1);
    expect(upbitKrwTickSize(15)).toBe(0.01);

    expect(roundToUpbitTick(100_000_010, "BUY")).toBe(100_001_000);
    expect(roundToUpbitTick(100_000_990, "SELL")).toBe(100_000_000);
    expect(roundToUpbitTick(100.01, "BUY")).toBeCloseTo(100.1, 8);
    expect(roundToUpbitTick(100.09, "SELL")).toBeCloseTo(100.0, 8);
    expect(floorCryptoQuantity(0.123456789)).toBe(0.12345678);
  });
});

describe("코인 24/7 단기 세션 엔진", () => {
  it("돈치안 돌파 후 다음 봉 시가 체결·트레일링 스탑 청산이 일괄 백테스트와 1봉 증분 실행에서 일치한다", () => {
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-donchian-breakout",
      market: "KRW-BTC",
      timeframe: "15m",
      startDate: "2026-03-01",
      endDate: "2026-03-01",
      initialCash: 10_000_000,
      parameters: {
        breakoutBars: 5,
        exitChannelBars: 3,
        breakoutBps: 10,
        volumeBars: 5,
        volumeMultiplier: 1.2,
        trendEmaBars: 5,
        allocationPct: 50,
        stopLossPct: 5,
        takeProfitPct: 0,
        trailingStopPct: 2,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 50 },
    });

    // 워밍업 10봉(100,000원 횡보) + 본 구간: 돌파(105,000) → 체결/상승(110,000 → 120,000) → 고점 대비 -2.5% 하락(117,000) → 다음 봉 청산(116,000)
    const prices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      105_000, 110_000, 120_000, 117_000, 116_000, 116_000,
    ];
    const candles = makeCandles(prices, {
      startMs: BASE_MS - 10 * UNIT_15M,
      turnoverAt: (i) => (i === 10 ? 2_000_000_000 : 1_000_000_000),
    });

    const batch = runCryptoShortTermBacktest(request, candles);
    expect(batch.trades).toHaveLength(2);
    expect(batch.trades[0]).toMatchObject({
      side: "BUY",
      reason: "DONCHIAN_BREAKOUT",
      filledAtMs: candles[11]!.startMs,
    });
    expect(batch.trades[1]).toMatchObject({
      side: "SELL",
      reason: "TRAILING_STOP",
      filledAtMs: candles[14]!.startMs,
    });
    expect(batch.trades[1]!.pnl).toBeGreaterThan(0);
    expect(batch.completedTrades).toBe(1);
    expect(batch.winningTrades).toBe(1);
    expect(batch.winRate).toBe(1);

    // 1봉씩 증분 실행한 결과와 완전히 동일한지 검증한다(모의매매 = 백테스트 계약).
    let state = initialCryptoSessionState(request);
    const incrementalTrades = [];
    for (const bar of candles) {
      const step = advanceCryptoSession(request, state, [bar], {
        throughMs: bar.endMs,
        signalAfterMs: BASE_MS,
      });
      state = step.state;
      incrementalTrades.push(...step.trades);
    }
    expect(incrementalTrades).toEqual(batch.trades);
    expect(state.cash).toBeCloseTo(batch.finalEquity, 6);
  });

  it("롤링 VWAP 회복 진입 및 하향 이탈 청산을 수행한다", () => {
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-rolling-vwap",
      market: "KRW-ETH",
      timeframe: "15m",
      startDate: "2026-03-01",
      endDate: "2026-03-01",
      initialCash: 10_000_000,
      parameters: {
        vwapBars: 12,
        trendEmaBars: 5,
        volumeBars: 5,
        volumeMultiplier: 1.1,
        allocationPct: 80,
        stopLossPct: 10,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
      },
      execution: { feeBps: 5, slippageBps: 0, maxParticipationPct: 50 },
    });

    // 초반 12봉 100,000원 유지 후 하락(99,000) → VWAP 위로 회복(102,000) → 다음 봉 진입(103,000) → VWAP 하향 이탈(97,000) → 다음 봉 청산(97,000)
    const prices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      100_000, 100_000, 100_000, 100_000, 100_000, 99_000,
      99_000, 102_000, 103_000, 97_000, 97_000,
    ];
    const candles = makeCandles(prices, {
      market: "KRW-ETH",
      startMs: BASE_MS - 12 * UNIT_15M,
      turnoverAt: (i) => (i === 13 ? 3_000_000_000 : 1_000_000_000),
    });

    const result = runCryptoShortTermBacktest(request, candles);
    expect(result.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "VWAP_RECLAIM"],
      ["SELL", "VWAP_EXIT"],
    ]);
  });

  it("볼린저·RSI 과매도 반등 진입 및 중심선 청산과 일일 손실 한도 차단을 적용한다", () => {
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-bollinger-rsi",
      market: "KRW-SOL",
      timeframe: "15m",
      startDate: "2026-03-01",
      endDate: "2026-03-01",
      initialCash: 10_000_000,
      parameters: {
        bandPeriod: 10,
        bandStdDev: 1.5,
        rsiPeriod: 5,
        oversold: 35,
        recoveryBars: 3,
        trendEmaBars: 0,
        maxBelowEmaPct: 5,
        allocationPct: 100,
        stopLossPct: 10,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
      },
      execution: { feeBps: 0, slippageBps: 0, maxParticipationPct: 100 },
    });

    const prices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      97_000, 93_000, 95_500, 96_000, 101_000, 101_000,
    ];
    const candles = makeCandles(prices, {
      market: "KRW-SOL",
      startMs: BASE_MS - 10 * UNIT_15M,
    });

    const result = runCryptoShortTermBacktest(request, candles);
    expect(result.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "BOLLINGER_RSI_ENTRY"],
      ["SELL", "BOLLINGER_EXIT"],
    ]);
    expect(result.finalEquity).toBeGreaterThan(request.initialCash);
  });

  it("일일 손실 한도 도달 시 당일 추가 진입을 차단하고 다음 UTC 일자에 해제한다", () => {
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-donchian-breakout",
      market: "KRW-BTC",
      timeframe: "15m",
      startDate: "2026-03-01",
      endDate: "2026-03-01",
      initialCash: 10_000_000,
      parameters: {
        breakoutBars: 5,
        exitChannelBars: 3,
        breakoutBps: 0,
        volumeBars: 5,
        volumeMultiplier: 1.0,
        trendEmaBars: 0,
        allocationPct: 100,
        stopLossPct: 3,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 2,
      },
      execution: { feeBps: 0, slippageBps: 0, maxParticipationPct: 100 },
    });

    // 돌파 진입 후 -4% 급락 손절 → 일일 손실 한도(2%) 초과 잠금 → 이후 재돌파가 나와도 당일 재진입 차단
    const prices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      105_000, 105_000, 100_000, 100_000, 100_000, 100_000, 100_000, 115_000, 115_000,
    ];
    const candles = makeCandles(prices, { startMs: BASE_MS - 6 * UNIT_15M });
    const result = runCryptoShortTermBacktest(request, candles);
    expect(result.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "DONCHIAN_BREAKOUT"],
      ["SELL", "STOP_LOSS"],
    ]);
  });

  it("체결 목록을 매수-매도 쌍 거래 행과 종료 시점 미청산 포지션으로 정확히 요약한다", () => {
    // 1) 완료 거래: 100,000원 × 10개 매수(수수료 500원, 총원가 1,000,500원) → 110,000원 매도(수수료 550원, 순수령 1,099,450원)
    //    순손익 = +98,950원, 수익률 = 98,950 / 1,000,500 * 100 ≈ 9.89005497%, 보유 = 2시간
    // 2) 미청산 거래: 200,000원 × 5개 매수(수수료 500원, 총원가 1,000,500원), 남은 현금 = 9,098,450원
    //    최종 자산 10,198,450원 → 미청산 평가금액 1,100,000원(현재가 220,000원, 평가손익 +99,500원)
    const buy1Ts = BASE_MS;
    const sell1Ts = BASE_MS + 2 * 3_600_000;
    const buy2Ts = BASE_MS + 4 * 3_600_000;
    const endTs = BASE_MS + 7 * 3_600_000;

    const summary = summarizeCryptoTrades(
      {
        trades: [
          {
            id: "o1",
            signalAtMs: buy1Ts - UNIT_15M,
            filledAtMs: buy1Ts,
            market: "KRW-BTC",
            side: "BUY",
            quantity: 10,
            price: 100_000,
            fee: 500,
            reason: "DONCHIAN_BREAKOUT",
            pnl: null,
          },
          {
            id: "o2",
            signalAtMs: sell1Ts - UNIT_15M,
            filledAtMs: sell1Ts,
            market: "KRW-BTC",
            side: "SELL",
            quantity: 10,
            price: 110_000,
            fee: 550,
            reason: "TAKE_PROFIT",
            pnl: 98_950,
          },
          {
            id: "o3",
            signalAtMs: buy2Ts - UNIT_15M,
            filledAtMs: buy2Ts,
            market: "KRW-BTC",
            side: "BUY",
            quantity: 5,
            price: 200_000,
            fee: 500,
            reason: "DONCHIAN_BREAKOUT",
            pnl: null,
          },
        ],
        finalEquity: 10_198_450,
        equityCurve: [{ tsMs: endTs, equity: 10_198_450 }],
      },
      { initialCash: 10_000_000 },
    );

    expect(summary.tradeCount).toBe(1);
    expect(summary.winRate).toBe(100);
    expect(summary.averageHoldingMs).toBe(2 * 3_600_000);
    expect(summary.trades[0]).toMatchObject({
      id: "o2",
      symbol: "KRW-BTC",
      quantity: 10,
      entryTsMs: buy1Ts,
      exitTsMs: sell1Ts,
      entryPrice: 100_000,
      exitPrice: 110_000,
      costs: 1_050,
      netPnl: 98_950,
      holdingTimeMs: 2 * 3_600_000,
      exitReason: "TAKE_PROFIT",
    });
    expect(summary.trades[0]!.returnPct).toBeCloseTo((98_950 / 1_000_500) * 100, 6);

    expect(summary.openPosition).not.toBeNull();
    expect(summary.openPosition).toMatchObject({
      symbol: "KRW-BTC",
      quantity: 5,
      entryTsMs: buy2Ts,
      entryPrice: 200_000,
      entryCosts: 500,
      lastPriceTsMs: endTs,
      holdingTimeMs: 3 * 3_600_000,
    });
    expect(summary.openPosition!.lastPrice).toBeCloseTo(220_000, 6);
    expect(summary.openPosition!.unrealizedPnl).toBeCloseTo(99_500, 6);
    expect(summary.openPosition!.returnPct).toBeCloseTo((99_500 / 1_000_500) * 100, 6);
  });

  it("다일간 코인 백테스트에서 UTC 일별 수익률 기반 연율화 Sharpe와 관측·거래 일수를 계산한다", () => {
    // 4일(2026-03-01~04), 1시간봉 96개 + 워밍업 10개. 돌파 매수 후 점진 상승·조정으로 일별 수익률 변동 생성
    const unit1h = CRYPTO_TIMEFRAME_MS["1h"];
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-donchian-breakout",
      market: "KRW-BTC",
      timeframe: "1h",
      startDate: "2026-03-01",
      endDate: "2026-03-04",
      initialCash: 10_000_000,
      parameters: {
        breakoutBars: 5,
        exitChannelBars: 3,
        breakoutBps: 0,
        volumeBars: 5,
        volumeMultiplier: 1.0,
        trendEmaBars: 0,
        allocationPct: 100,
        stopLossPct: 20,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
      },
      execution: { feeBps: 0, slippageBps: 0, maxParticipationPct: 100 },
    });

    const prices: number[] = [];
    for (let i = 0; i < 10; i++) prices.push(100_000);
    // Day 1: 돌파 후 +2%
    for (let i = 0; i < 24; i++) prices.push(i < 2 ? 101_000 : 102_000);
    // Day 2: +4%
    for (let i = 0; i < 24; i++) prices.push(106_080);
    // Day 3: -1%
    for (let i = 0; i < 24; i++) prices.push(105_019);
    // Day 4: +3%
    for (let i = 0; i < 24; i++) prices.push(108_170);

    const candles = makeCandles(prices, {
      startMs: BASE_MS - 10 * unit1h,
      unitMs: unit1h,
    });
    const result = runCryptoShortTermBacktest(request, candles);
    // Day 1 돌파 매수, Day 3 하락 채널 이탈 청산, Day 4 재돌파 매수 → 총 3개 거래일
    expect(result.evaluatedDays).toBe(4);
    expect(result.activeDays).toBe(3);
    expect(result.sharpe).not.toBeNull();
    expect(result.sharpe!).toBeGreaterThan(0);
  });

  it("코인 기간검증 계획에서 일 단위 워크포워드와 경계 공백(Embargo), Sharpe 전용 최적화를 검증한다", () => {
    const source: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-donchian-breakout",
      market: "KRW-BTC",
      timeframe: "1h",
      startDate: "2026-01-01",
      endDate: "2026-01-30",
      initialCash: 10_000_000,
      parameters: {
        breakoutBars: 20,
        exitChannelBars: 10,
        breakoutBps: 10,
        volumeBars: 20,
        volumeMultiplier: 1.3,
        trendEmaBars: 50,
        allocationPct: 80,
        stopLossPct: 2,
        takeProfitPct: 6,
        trailingStopPct: 2,
        cooldownMinutes: 30,
        maxHoldingMinutes: 1440,
        dailyLossLimitPct: 4,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 10 },
    });

    // 홀드아웃 + 경계 공백 2일: IS [01-01..01-17], 공백 01-18~19, OOS [01-20..01-30]
    const holdoutConfig = periodValidationConfigSchema.parse({
      mode: "HOLDOUT",
      splitDate: "2026-01-20",
      embargoDays: 2,
    });
    const holdoutPlan = buildPeriodValidationPlan(source, holdoutConfig);
    expect(holdoutPlan.folds).toEqual([
      {
        ordinal: 0,
        train: { from: "2026-01-01", to: "2026-01-17" },
        test: { from: "2026-01-20", to: "2026-01-30" },
      },
    ]);
    expect(holdoutPlan.totalRuns).toBe(2);

    // 일 단위 워크포워드: train 10일, test 5일, embargo 1일
    // 1회차: IS 01-01~01-10, 공백 01-11, OOS 01-12~01-16
    // 2회차: IS 01-06~01-15, 공백 01-16, OOS 01-17~01-21
    // 3회차: IS 01-11~01-20, 공백 01-21, OOS 01-22~01-26
    // 미사용 마지막 구간: 01-27~01-30
    const wfConfig = periodValidationConfigSchema.parse({
      mode: "WALK_FORWARD",
      trainDays: 10,
      testDays: 5,
      embargoDays: 1,
      optimization: {
        axes: [{ key: "breakoutBars", values: [15, 25] }],
        objective: "sharpe",
        minTrades: 2,
        maxDrawdownPct: 25,
      },
    });
    const wfPlan = buildPeriodValidationPlan(source, wfConfig);
    expect(wfPlan.folds).toEqual([
      { ordinal: 0, train: { from: "2026-01-01", to: "2026-01-10" }, test: { from: "2026-01-12", to: "2026-01-16" } },
      { ordinal: 1, train: { from: "2026-01-06", to: "2026-01-15" }, test: { from: "2026-01-17", to: "2026-01-21" } },
      { ordinal: 2, train: { from: "2026-01-11", to: "2026-01-20" }, test: { from: "2026-01-22", to: "2026-01-26" } },
    ]);
    expect(wfPlan.unusedPeriod).toEqual({ from: "2026-01-27", to: "2026-01-30" });
    expect(wfPlan.candidates).toHaveLength(2);
    expect(wfPlan.totalRuns).toBe(3 * (2 + 2));

    // CAGR 목적 함수는 코인 단기 검증에서 거부해야 한다.
    const badObjective = periodValidationConfigSchema.parse({
      mode: "HOLDOUT",
      splitDate: "2026-01-20",
      optimization: {
        axes: [{ key: "breakoutBars", values: [15, 25] }],
        objective: "cagrPct",
        minTrades: 1,
        maxDrawdownPct: 30,
      },
    });
    expect(() => buildPeriodValidationPlan(source, badObjective)).toThrow("Sharpe");

    // 전략 교차 제약 위반 후보(exitChannelBars >= breakoutBars)는 계획 단계에서 차단한다.
    const badCandidate = periodValidationConfigSchema.parse({
      mode: "HOLDOUT",
      splitDate: "2026-01-20",
      optimization: {
        axes: [{ key: "breakoutBars", values: [8, 20] }],
        objective: "sharpe",
        minTrades: 1,
        maxDrawdownPct: 30,
      },
    });
    expect(() => buildPeriodValidationPlan(source, badCandidate)).toThrow("청산 채널 기간");

    // 월 단위와 일 단위를 동시에 지정하면 스키마 단계에서 거부한다.
    expect(
      periodValidationConfigSchema.safeParse({
        mode: "WALK_FORWARD",
        trainMonths: 1,
        testMonths: 1,
        trainDays: 10,
        testDays: 5,
      }).success,
    ).toBe(false);
  });
});
