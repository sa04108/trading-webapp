import { describe, expect, it } from "vitest";
import {
  cryptoBacktestRequestSchema,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
} from "../../src/shared/crypto.js";
import { summarizeCryptoTrades } from "../../src/shared/crypto-trades.js";
import {
  buildPeriodValidationPlan,
  periodValidationConfigSchema,
} from "../../src/shared/schemas/period-validation.js";
import {
  advanceCryptoSession,
  initialCryptoSessionState,
  runCryptoBacktest,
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

describe("코인 24/7 세션 엔진", () => {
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

    const batch = runCryptoBacktest(request, candles);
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

  it("폐기된 롤링 VWAP·볼린저 전략을 거부하고 돈치안 1.2.0 기본값·하위 호환 버전을 유지한다", async () => {
    const { CRYPTO_STRATEGIES, getCryptoStrategy } = await import("../../src/shared/crypto-strategies.js");
    const { findCryptoStrategyVersion, latestCryptoStrategyVersion } = await import(
      "../../src/runtime/modules/crypto/domain/strategy-versions.js"
    );

    expect(CRYPTO_STRATEGIES.map((item) => item.id)).toEqual(["crypto-donchian-breakout"]);
    const donchian = getCryptoStrategy("crypto-donchian-breakout");
    expect(donchian.version).toBe("1.2.0");
    expect(donchian.defaultTimeframe).toBe("1h");
    expect(donchian.defaults).toMatchObject({
      breakoutBars: 40,
      exitChannelBars: 10,
      breakoutBps: 10,
      volumeBars: 20,
      volumeMultiplier: 2,
      trendEmaBars: 200,
      btcRegimeEmaDays: 0,
    });

    const v100 = findCryptoStrategyVersion("crypto-donchian-breakout@1.0.0");
    const v110 = findCryptoStrategyVersion("crypto-donchian-breakout@1.1.0");
    const latest = latestCryptoStrategyVersion("crypto-donchian-breakout");
    expect(v100?.version).toBe("crypto-donchian-breakout@1.0.0");
    expect(v110?.version).toBe("crypto-donchian-breakout@1.1.0");
    expect(latest.version).toBe("crypto-donchian-breakout@1.2.0");
    expect(latest.compatibleFrom).toEqual([
      "crypto-donchian-breakout@1.0.0",
      "crypto-donchian-breakout@1.1.0",
    ]);

    const parsedDefaults = cryptoBacktestRequestSchema.parse({
      strategyId: "crypto-donchian-breakout",
      market: "KRW-BTC",
      timeframe: "1h",
      startDate: "2026-03-01",
      endDate: "2026-03-02",
      parameters: {},
    });
    expect(parsedDefaults.parameters).toMatchObject({
      breakoutBars: 40,
      volumeMultiplier: 2,
      trendEmaBars: 200,
      takeProfitPct: 6,
      btcRegimeEmaDays: 0,
    });

    for (const retiredId of ["crypto-rolling-vwap", "crypto-bollinger-rsi"]) {
      expect(
        cryptoBacktestRequestSchema.safeParse({
          strategyId: retiredId,
          market: "KRW-BTC",
          timeframe: "1h",
          startDate: "2026-03-01",
          endDate: "2026-03-02",
          parameters: {},
        }).success,
      ).toBe(false);
    }
  });

  it("BTC 일봉 레짐 게이트는 직전 확정 일봉 기준 하락 레짐에서 진입을 차단하고 당일 미확정 일봉을 참조하지 않는다", () => {
    const dayMs = 86_400_000;
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-donchian-breakout",
      market: "KRW-ETH",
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
        allocationPct: 80,
        stopLossPct: 5,
        takeProfitPct: 0,
        trailingStopPct: 2,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
        btcRegimeEmaDays: 3,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 50 },
    });

    const ethPrices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      105_000, 110_000, 120_000, 117_000, 116_000,
    ];
    const ethCandles = makeCandles(ethPrices, {
      market: "KRW-ETH",
      startMs: BASE_MS - 6 * UNIT_15M,
    });

    const makeDaily = (closes: number[], firstDayStartMs: number): CryptoCandle[] =>
      closes.map((close, idx) => ({
        market: "KRW-BTC",
        startMs: firstDayStartMs + idx * dayMs,
        endMs: firstDayStartMs + (idx + 1) * dayMs,
        open: close,
        high: close,
        low: close,
        close,
        volume: 100,
        turnover: 100 * close,
      }));

    // 직전 3일 하락(100 -> 95 -> 90)이지만 당일(2026-03-01) 급등(200): 미래 정보 차단으로 당일 일봉을 보지 않아 진입 차단!
    const bearishWithSameDaySpike = makeDaily([100_000_000, 95_000_000, 90_000_000, 200_000_000], BASE_MS - 3 * dayMs);
    const blocked = runCryptoBacktest(request, ethCandles, { btcDailyCandles: bearishWithSameDaySpike });
    expect(blocked.trades).toHaveLength(0);

    // 직전 3일 상승(90 -> 95 -> 110): 직전 확정 일봉이 EMA 위이므로 진입 허용 + 비용 민감도 비교 산출
    const bullishPrior = makeDaily([90_000_000, 95_000_000, 110_000_000], BASE_MS - 3 * dayMs);
    const allowed = runCryptoBacktest(request, ethCandles, { btcDailyCandles: bullishPrior });
    expect(allowed.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "DONCHIAN_BREAKOUT"],
      ["SELL", "TRAILING_STOP"],
    ]);
    expect(allowed.costSensitivity).toBeDefined();
    expect(allowed.costSensitivity!.gross.feeBps).toBe(0);
    expect(allowed.costSensitivity!.gross.slippageBps).toBe(0);
    expect(allowed.costSensitivity!.net.totalReturn).toBeCloseTo(allowed.totalReturn, 10);
    expect(allowed.costSensitivity!.doubleSlippage.feeBps).toBe(5);
    expect(allowed.costSensitivity!.doubleSlippage.slippageBps).toBe(10);
    expect(allowed.costSensitivity!.gross.totalReturn).toBeGreaterThan(allowed.costSensitivity!.net.totalReturn);
    expect(allowed.costSensitivity!.net.totalReturn).toBeGreaterThan(
      allowed.costSensitivity!.doubleSlippage.totalReturn,
    );
  });

  it("splitCryptoDateBlocks가 장기간을 연속 비중복 블록으로 정확히 분할한다", async () => {
    const { splitCryptoDateBlocks } = await import("../../src/shared/crypto.js");
    const blocks = splitCryptoDateBlocks("2025-01-01", "2026-02-04", 180);
    expect(blocks).toEqual([
      { index: 1, startDate: "2025-01-01", endDate: "2025-06-29", days: 180 },
      { index: 2, startDate: "2025-06-30", endDate: "2025-12-26", days: 180 },
      { index: 3, startDate: "2025-12-27", endDate: "2026-02-04", days: 40 },
    ]);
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
    const result = runCryptoBacktest(request, candles);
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
    const result = runCryptoBacktest(request, candles);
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

    // CAGR 목적 함수는 코인 검증에서 거부해야 한다.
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
