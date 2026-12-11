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

  it("폐기된 롤링 VWAP·볼린저 전략을 거부하고 코인 전략 5종 기본값·제약·하위 호환 버전을 유지한다", async () => {
    const { CRYPTO_STRATEGIES, getCryptoStrategy } = await import("../../src/shared/crypto-strategies.js");
    const { findCryptoStrategyVersion, latestCryptoStrategyVersion } = await import(
      "../../src/runtime/modules/crypto/domain/strategy-versions.js"
    );

    expect(CRYPTO_STRATEGIES.map((item) => item.id)).toEqual([
      "crypto-donchian-breakout",
      "crypto-vol-target-trend",
      "crypto-squeeze-breakout",
      "crypto-btc-rs-breakout",
      "crypto-oversold-rebound",
    ]);
    const donchian = getCryptoStrategy("crypto-donchian-breakout");
    expect(donchian.version).toBe("1.2.0");
    expect(donchian.defaultTimeframe).toBe("1h");
    expect(donchian.timeframes).toEqual(["5m", "15m", "1h", "4h", "1d"]);
    expect(donchian.defaults).toMatchObject({
      breakoutBars: 40,
      exitChannelBars: 10,
      breakoutBps: 10,
      volumeBars: 20,
      volumeMultiplier: 2,
      trendEmaBars: 200,
      btcRegimeEmaDays: 0,
    });
    const volTarget = getCryptoStrategy("crypto-vol-target-trend");
    const squeeze = getCryptoStrategy("crypto-squeeze-breakout");
    const btcRs = getCryptoStrategy("crypto-btc-rs-breakout");
    const rebound = getCryptoStrategy("crypto-oversold-rebound");
    expect(volTarget.defaultTimeframe).toBe("4h");
    expect(volTarget.defaults).toMatchObject({
      fastEmaBars: 20,
      slowEmaBars: 100,
      atrBars: 28,
      btcRegimeEmaDays: 0,
    });
    expect(squeeze.defaultTimeframe).toBe("4h");
    expect(squeeze.timeframes).toEqual(["1h", "4h", "1d"]);
    expect(squeeze.defaults).toMatchObject({
      bandBars: 30,
      bbStdDev: 2.5,
      trendEmaBars: 200,
    });
    expect(btcRs.defaultTimeframe).toBe("4h");
    expect(btcRs.timeframes).toEqual(["1h", "4h", "1d"]);
    expect(btcRs.defaults).toMatchObject({
      rsBreakoutBps: 100,
      volumeMultiplier: 1,
    });
    expect(rebound.defaultTimeframe).toBe("4h");
    expect(rebound.timeframes).toEqual(["4h", "1d"]);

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
    const latestVt = latestCryptoStrategyVersion("crypto-vol-target-trend");
    expect(latestVt.version).toBe("crypto-vol-target-trend@1.1.0");
    expect(latestVt.compatibleFrom).toEqual(["crypto-vol-target-trend@1.0.0"]);
    const latestSq = latestCryptoStrategyVersion("crypto-squeeze-breakout");
    expect(latestSq.version).toBe("crypto-squeeze-breakout@1.1.0");
    expect(latestSq.compatibleFrom).toEqual(["crypto-squeeze-breakout@1.0.0"]);
    const latestRs = latestCryptoStrategyVersion("crypto-btc-rs-breakout");
    expect(latestRs.version).toBe("crypto-btc-rs-breakout@1.1.0");
    expect(latestRs.compatibleFrom).toEqual(["crypto-btc-rs-breakout@1.0.0"]);
    expect(latestCryptoStrategyVersion("crypto-oversold-rebound").version).toBe(
      "crypto-oversold-rebound@1.0.0",
    );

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

    // 전략별 허용 봉 주기 검증 (VT·SQ·RS는 15m 거부, 과매도 반등은 1h 이하 거부)
    for (const id of [
      "crypto-vol-target-trend",
      "crypto-squeeze-breakout",
      "crypto-btc-rs-breakout",
    ] as const) {
      expect(
        cryptoBacktestRequestSchema.safeParse({
          strategyId: id,
          market: id === "crypto-btc-rs-breakout" ? "KRW-ETH" : "KRW-BTC",
          timeframe: "15m",
          startDate: "2026-03-01",
          endDate: "2026-03-10",
          parameters: {},
        }).success,
      ).toBe(false);
    }
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-oversold-rebound",
        market: "KRW-BTC",
        timeframe: "1h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: {},
      }).success,
    ).toBe(false);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-oversold-rebound",
        market: "KRW-BTC",
        timeframe: "4h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: { rsiOversold: 40, rsiExit: 40 },
      }).success,
    ).toBe(false);

    // 신규 전략 교차 제약 위반 검증
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-vol-target-trend",
        market: "KRW-BTC",
        timeframe: "4h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: { fastEmaBars: 20, slowEmaBars: 20 },
      }).success,
    ).toBe(false);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-vol-target-trend",
        market: "KRW-BTC",
        timeframe: "4h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: { allocationPct: 40, minAllocationPct: 50 },
      }).success,
    ).toBe(false);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-btc-rs-breakout",
        market: "KRW-BTC",
        timeframe: "1h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: {},
      }).success,
    ).toBe(false);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        strategyId: "crypto-btc-rs-breakout",
        market: "KRW-ETH",
        timeframe: "1h",
        startDate: "2026-03-01",
        endDate: "2026-03-10",
        parameters: { rsBreakoutBars: 12, rsExitBars: 12 },
      }).success,
    ).toBe(false);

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

  it("변동성 타깃 추세추종(4h)이 ATR 변동성에 반비례해 투입 비중을 조절하고 일괄·증분 결과가 일치한다", () => {
    const unit4h = CRYPTO_TIMEFRAME_MS["4h"];
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-vol-target-trend",
      market: "KRW-BTC",
      timeframe: "4h",
      startDate: "2026-03-01",
      endDate: "2026-03-05",
      initialCash: 10_000_000,
      parameters: {
        fastEmaBars: 3,
        slowEmaBars: 10,
        atrBars: 5,
        targetDailyVolPct: 2,
        minAllocationPct: 20,
        allocationPct: 90,
        stopLossPct: 20,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
        btcRegimeEmaDays: 0,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
    });

    // 워밍업 12봉 횡보 → 상승 전환(진입) → 하락 이탈(청산)
    const prices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      104_000, 108_000, 112_000, 115_000, 100_000, 95_000, 94_000, 94_000,
    ];
    const buildWithRange = (spreadPct: number) =>
      makeCandles(prices, {
        startMs: BASE_MS - 12 * unit4h,
        unitMs: unit4h,
        ohlcAt: (_i, p) => ({
          open: p,
          high: p * (1 + spreadPct),
          low: p * (1 - spreadPct),
          close: p,
        }),
      });

    const calmResult = runCryptoBacktest(request, buildWithRange(0.002));
    const wildResult = runCryptoBacktest(request, buildWithRange(0.04));

    expect(calmResult.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "TREND_EMA_ENTRY"],
      ["SELL", "TREND_EMA_EXIT"],
    ]);
    expect(wildResult.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "TREND_EMA_ENTRY"],
      ["SELL", "TREND_EMA_EXIT"],
    ]);
    // 고변동성(±4%) 구간은 저변동성(±0.2%) 대비 투입 수량이 크게 축소되어야 한다.
    const calmBuyNotional = calmResult.trades[0]!.quantity * calmResult.trades[0]!.price;
    const wildBuyNotional = wildResult.trades[0]!.quantity * wildResult.trades[0]!.price;
    expect(wildBuyNotional).toBeLessThan(calmBuyNotional * 0.5);
    expect(wildBuyNotional).toBeGreaterThanOrEqual(request.initialCash * 0.19);
    expect(calmResult.costSensitivity).toBeDefined();
    expect(calmResult.costSensitivity!.gross.totalReturn).toBeGreaterThan(
      calmResult.costSensitivity!.net.totalReturn,
    );

    // 1봉 증분 실행과의 동등성 검증
    const wildCandles = buildWithRange(0.04);
    let state = initialCryptoSessionState(request);
    const incTrades = [];
    for (const bar of wildCandles) {
      const step = advanceCryptoSession(request, state, [bar], {
        throughMs: bar.endMs,
        signalAfterMs: BASE_MS,
      });
      state = step.state;
      incTrades.push(...step.trades);
    }
    expect(incTrades).toEqual(wildResult.trades);
  });

  it("변동성 스퀴즈 돌파는 압축 후 상향 이탈만 진입하고 고변동 횡보 돌파는 차단한다", () => {
    const unit1h = CRYPTO_TIMEFRAME_MS["1h"];
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-squeeze-breakout",
      market: "KRW-BTC",
      timeframe: "1h",
      startDate: "2026-03-01",
      endDate: "2026-03-02",
      initialCash: 10_000_000,
      parameters: {
        bandBars: 10,
        bbStdDev: 2,
        kcAtrMult: 1.5,
        squeezeLookbackBars: 4,
        volumeBars: 10,
        volumeMultiplier: 1.5,
        trendEmaBars: 0,
        allocationPct: 80,
        stopLossPct: 20,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
        btcRegimeEmaDays: 0,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
    });

    // 스퀴즈(좁은 가격 변동 + 적정 일중 범위로 BB < KC) 후 상향 돌파(108,000) → 중심선 이탈(101,000)
    const squeezedPrices = [
      100_000, 100_100, 99_900, 100_000, 100_050, 99_950, 100_000, 100_050, 99_950, 100_000,
      100_000, 100_050, 108_000, 110_000, 101_000, 101_000,
    ];
    const squeezedCandles = makeCandles(squeezedPrices, {
      startMs: BASE_MS - 12 * unit1h,
      unitMs: unit1h,
      ohlcAt: (_i, p) => ({ open: p, high: p * 1.005, low: p * 0.995, close: p }),
      turnoverAt: (i) => (i === 12 ? 3_000_000_000 : 1_000_000_000),
    });

    const squeezedResult = runCryptoBacktest(request, squeezedCandles);
    expect(squeezedResult.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "SQUEEZE_BREAKOUT"],
      ["SELL", "SQUEEZE_EXIT"],
    ]);
    expect(squeezedResult.costSensitivity).toBeDefined();

    // 스퀴즈 없는 비압축(다봉 큰 추세 이동으로 BB 2σ가 KC 1.5×ATR을 크게 초과) 구간에서 상향 돌파해도 진입 차단
    const noisyPrices = [
      90_000, 90_000, 90_000, 90_000, 90_000, 115_000, 115_000, 115_000, 115_000, 115_000,
      115_000, 115_000, 145_000, 147_000, 145_000,
    ];
    const noisyCandles = makeCandles(noisyPrices, {
      startMs: BASE_MS - 12 * unit1h,
      unitMs: unit1h,
      turnoverAt: (i) => (i === 12 ? 3_000_000_000 : 1_000_000_000),
    });
    const noisyResult = runCryptoBacktest(request, noisyCandles);
    expect(noisyResult.trades).toHaveLength(0);

    // 1봉 증분 실행 동등성 검증
    let state = initialCryptoSessionState(request);
    const incTrades = [];
    for (const bar of squeezedCandles) {
      const step = advanceCryptoSession(request, state, [bar], {
        throughMs: bar.endMs,
        signalAfterMs: BASE_MS,
      });
      state = step.state;
      incTrades.push(...step.trades);
    }
    expect(incTrades).toEqual(squeezedResult.trades);
  });

  it("BTC 상대강도 돌파(ALT/BTC)는 BTC 상승 추세에서 상대비율 돌파 시 진입하고 일괄·증분 결과가 일치한다", () => {
    const unit1h = CRYPTO_TIMEFRAME_MS["1h"];
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-btc-rs-breakout",
      market: "KRW-ETH",
      timeframe: "1h",
      startDate: "2026-03-01",
      endDate: "2026-03-02",
      initialCash: 10_000_000,
      parameters: {
        rsBreakoutBars: 6,
        rsExitBars: 3,
        rsBreakoutBps: 20,
        btcTrendEmaBars: 5,
        volumeBars: 6,
        volumeMultiplier: 1.5,
        allocationPct: 70,
        stopLossPct: 20,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
        btcRegimeEmaDays: 0,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
    });

    // BTC 완만한 상승(100M -> 106M), ETH는 초반 횡보(RS 유지) 후 급등(RS 돌파) → 상대 약화(RS 이탈)
    const btcUpPrices = [
      100_000_000, 100_500_000, 101_000_000, 101_500_000, 102_000_000, 102_500_000, 103_000_000, 103_500_000,
      104_000_000, 104_500_000, 105_000_000, 105_500_000, 106_000_000,
    ];
    const ethPrices = [
      3_000_000, 3_015_000, 3_030_000, 3_045_000, 3_060_000, 3_075_000, 3_090_000, 3_105_000,
      3_400_000, 3_500_000, 3_600_000, 3_250_000, 3_250_000,
    ];
    const ethCandles = makeCandles(ethPrices, {
      market: "KRW-ETH",
      startMs: BASE_MS - 8 * unit1h,
      unitMs: unit1h,
      turnoverAt: (i) => (i === 8 ? 3_000_000_000 : 1_000_000_000),
    });
    const btcUpCandles = makeCandles(btcUpPrices, {
      market: "KRW-BTC",
      startMs: BASE_MS - 8 * unit1h,
      unitMs: unit1h,
    });

    const result = runCryptoBacktest(request, ethCandles, { btcCandles: btcUpCandles });
    expect(result.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "BTC_RS_BREAKOUT"],
      ["SELL", "BTC_RS_EXIT"],
    ]);
    expect(result.costSensitivity).toBeDefined();
    expect(result.costSensitivity!.gross.totalReturn).toBeGreaterThan(
      result.costSensitivity!.doubleSlippage.totalReturn,
    );

    // BTC 하락 추세에서는 ALT/BTC가 돌파해도 진입 차단
    const btcDownPrices = btcUpPrices.map((_, i) => 108_000_000 - i * 1_000_000);
    const btcDownCandles = makeCandles(btcDownPrices, {
      market: "KRW-BTC",
      startMs: BASE_MS - 8 * unit1h,
      unitMs: unit1h,
    });
    const blocked = runCryptoBacktest(request, ethCandles, { btcCandles: btcDownCandles });
    expect(blocked.trades).toHaveLength(0);

    // 1봉 증분 실행 동등성 검증
    let state = initialCryptoSessionState(request);
    const incTrades = [];
    for (const bar of ethCandles) {
      const step = advanceCryptoSession(request, state, [bar], {
        throughMs: bar.endMs,
        signalAfterMs: BASE_MS,
        btcCandles: btcUpCandles,
      });
      state = step.state;
      incTrades.push(...step.trades);
    }
    expect(incTrades).toEqual(result.trades);
  });

  it("과매도 반등(4h+)은 연속 음봉 급락을 차단하고 양봉·RSI 반등 확인 후 평균회귀 청산하며 일괄·증분이 일치한다", () => {
    const unit4h = CRYPTO_TIMEFRAME_MS["4h"];
    const request: CryptoBacktestRequest = cryptoBacktestRequestSchema.parse({
      mode: "SINGLE",
      strategyId: "crypto-oversold-rebound",
      market: "KRW-BTC",
      timeframe: "4h",
      startDate: "2026-03-01",
      endDate: "2026-03-06",
      initialCash: 10_000_000,
      parameters: {
        bandBars: 6,
        zScoreEntry: 1.5,
        rsiPeriod: 4,
        rsiOversold: 30,
        rsiExit: 60,
        reboundWindowBars: 3,
        trendEmaBars: 0,
        maxBelowEmaPct: 25,
        allocationPct: 50,
        stopLossPct: 15,
        takeProfitPct: 0,
        trailingStopPct: 0,
        cooldownMinutes: 0,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
        btcRegimeEmaDays: 0,
      },
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 100 },
    });

    // 워밍업 10봉(소폭 등락으로 양의 표준편차 형성) → 본 구간:
    // i=10: 급락 음봉(88,000, Z-Score < -1.5 & RSI < 30 → 과매도 대기 시작)
    // i=11: 추가 하락 음봉(86,000 → 칼날 잡기 차단)
    // i=12: 양봉 반등 확인(open 86,000 → close 91,000, 직전 종가·RSI 상승, 직전 중심선 미만 → 다음 봉 시가 매수 예약)
    // i=13: 시가 91,000 매수 체결 후 종가 99,000으로 중심선 회귀 → 다음 봉 시가 매도 예약
    // i=14: 시가 99,000 매도 체결
    const ohlcSeries: { open: number; high: number; low: number; close: number }[] = [
      { open: 100_000, high: 101_000, low: 99_000, close: 100_000 },
      { open: 100_000, high: 102_000, low: 99_500, close: 101_000 },
      { open: 101_000, high: 101_500, low: 99_000, close: 99_500 },
      { open: 99_500, high: 101_000, low: 99_000, close: 100_500 },
      { open: 100_500, high: 101_000, low: 99_000, close: 99_500 },
      { open: 99_500, high: 101_500, low: 99_000, close: 101_000 },
      { open: 101_000, high: 101_500, low: 99_500, close: 100_000 },
      { open: 100_000, high: 101_500, low: 99_500, close: 100_500 },
      { open: 100_500, high: 101_000, low: 99_000, close: 99_500 },
      { open: 99_500, high: 101_000, low: 99_000, close: 100_000 },
      { open: 100_000, high: 100_000, low: 87_500, close: 88_000 },
      { open: 88_000, high: 88_500, low: 85_500, close: 86_000 },
      { open: 86_000, high: 91_500, low: 85_500, close: 91_000 },
      { open: 91_000, high: 99_500, low: 90_500, close: 99_000 },
      { open: 99_000, high: 100_000, low: 98_500, close: 99_500 },
    ];
    const candles = makeCandles(
      ohlcSeries.map((c) => c.close),
      {
        startMs: BASE_MS - 10 * unit4h,
        unitMs: unit4h,
        ohlcAt: (i) => ohlcSeries[i]!,
      },
    );

    const batch = runCryptoBacktest(request, candles);
    expect(batch.trades.map((t) => [t.side, t.reason])).toEqual([
      ["BUY", "OVERSOLD_REBOUND_ENTRY"],
      ["SELL", "OVERSOLD_REBOUND_EXIT"],
    ]);
    expect(batch.trades[0]!.filledAtMs).toBe(candles[13]!.startMs);
    expect(batch.trades[1]!.filledAtMs).toBe(candles[14]!.startMs);
    expect(batch.totalReturn).toBeGreaterThan(0);
    expect(batch.costSensitivity).toBeDefined();
    expect(batch.costSensitivity!.gross.totalReturn).toBeGreaterThan(
      batch.costSensitivity!.net.totalReturn,
    );
    expect(batch.costSensitivity!.net.totalReturn).toBeGreaterThan(
      batch.costSensitivity!.doubleSlippage.totalReturn,
    );

    // 반등 양봉 없이 연속 음봉 하락만 이어지는 구간에서는 진입을 차단해야 한다.
    const fallingSeries = ohlcSeries.slice(0, 10).concat([
      { open: 100_000, high: 100_000, low: 87_500, close: 88_000 },
      { open: 88_000, high: 88_500, low: 83_500, close: 84_000 },
      { open: 84_000, high: 84_500, low: 79_500, close: 80_000 },
      { open: 80_000, high: 80_500, low: 75_500, close: 76_000 },
      { open: 76_000, high: 76_500, low: 71_500, close: 72_000 },
    ]);
    const fallingCandles = makeCandles(
      fallingSeries.map((c) => c.close),
      {
        startMs: BASE_MS - 10 * unit4h,
        unitMs: unit4h,
        ohlcAt: (i) => fallingSeries[i]!,
      },
    );
    expect(runCryptoBacktest(request, fallingCandles).trades).toHaveLength(0);

    // 1봉 증분 실행과의 동등성 검증(Wilder RSI·과매도 대기 체크포인트 복원 포함)
    let state = initialCryptoSessionState(request);
    const incTrades = [];
    for (const bar of candles) {
      const step = advanceCryptoSession(request, state, [bar], {
        throughMs: bar.endMs,
        signalAfterMs: BASE_MS,
      });
      state = step.state;
      incTrades.push(...step.trades);
    }
    expect(incTrades).toEqual(batch.trades);
    expect(state.cash).toBeCloseTo(batch.finalEquity, 6);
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

  it("봉 주기별 최대 백테스트 기간 상한과 장기 워크포워드 기간검증 계획을 올바르게 적용한다", () => {
    const base = {
      mode: "SINGLE" as const,
      strategyId: "crypto-donchian-breakout" as const,
      market: "KRW-BTC",
      initialCash: 10_000_000,
      parameters: {},
      execution: { feeBps: 5, slippageBps: 5, maxParticipationPct: 10 },
    };

    // 5m: 최대 180일 허용, 181일 거부
    expect(
      cryptoBacktestRequestSchema.safeParse({
        ...base,
        timeframe: "5m",
        startDate: "2025-01-01",
        endDate: "2025-06-29", // 180일
      }).success,
    ).toBe(true);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        ...base,
        timeframe: "5m",
        startDate: "2025-01-01",
        endDate: "2025-06-30", // 181일
      }).success,
    ).toBe(false);

    // 15m: 최대 365일 허용, 366일 거부
    expect(
      cryptoBacktestRequestSchema.safeParse({
        ...base,
        timeframe: "15m",
        startDate: "2025-01-01",
        endDate: "2025-12-31", // 365일
      }).success,
    ).toBe(true);
    expect(
      cryptoBacktestRequestSchema.safeParse({
        ...base,
        timeframe: "15m",
        startDate: "2025-01-01",
        endDate: "2026-01-01", // 366일
      }).success,
    ).toBe(false);

    // 1h / 4h / 1d: 최대 2,200일 허용, 2,201일 거부
    for (const timeframe of ["1h", "4h", "1d"] as const) {
      expect(
        cryptoBacktestRequestSchema.safeParse({
          ...base,
          timeframe,
          startDate: "2020-01-01",
          endDate: "2026-01-08", // 2,200일
        }).success,
      ).toBe(true);
      expect(
        cryptoBacktestRequestSchema.safeParse({
          ...base,
          timeframe,
          startDate: "2020-01-01",
          endDate: "2026-01-09", // 2,201일
        }).success,
      ).toBe(false);
    }

    // 3년 1h 백테스트에 대해 최적화 꺼짐 워크포워드(학습 365일 · 평가 180일 · 공백 1일) 계획 생성 확인
    const longRequest = cryptoBacktestRequestSchema.parse({
      ...base,
      timeframe: "1h",
      startDate: "2023-01-01",
      endDate: "2025-12-31",
    });
    const wfConfig = periodValidationConfigSchema.parse({
      mode: "WALK_FORWARD",
      trainDays: 365,
      testDays: 180,
      embargoDays: 1,
    });
    const plan = buildPeriodValidationPlan(longRequest, wfConfig);
    expect(plan.folds.length).toBeGreaterThanOrEqual(4);
    expect(plan.candidates).toHaveLength(1);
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
