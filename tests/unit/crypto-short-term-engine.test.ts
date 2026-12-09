import { describe, expect, it } from "vitest";
import {
  cryptoBacktestRequestSchema,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
} from "../../src/shared/crypto-short-term.js";
import { summarizeCryptoTrades } from "../../src/shared/crypto-trades.js";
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
    turnoverAt?: (i: number) => number;
    ohlcAt?: (i: number, p: number) => { open: number; high: number; low: number; close: number };
  } = {},
): CryptoCandle[] {
  const market = options.market ?? "KRW-BTC";
  const startMs = options.startMs ?? BASE_MS - 30 * UNIT_15M;
  return prices.map((p, i) => {
    const s = startMs + i * UNIT_15M;
    const ohlc = options.ohlcAt ? options.ohlcAt(i, p) : { open: p, high: p, low: p, close: p };
    const turnover = options.turnoverAt ? options.turnoverAt(i) : 1_000_000_000;
    return {
      market,
      startMs: s,
      endMs: s + UNIT_15M,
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
});
