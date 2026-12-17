import { describe, expect, it } from "vitest";
import { runBacktest } from "../../src/runtime/modules/backtest/domain/engine.js";
import type {
  BacktestUniverseScheduleEntry,
  ExecutionProfile,
} from "../../src/runtime/modules/backtest/domain/types.js";
import {
  CORPORATE_ACTION_FIELD,
  type Fact,
} from "../../src/runtime/modules/facts/domain/fact.js";
import type { Candle } from "../../src/runtime/modules/market-data/domain/candle.js";
import {
  baseReboundSwingParameters,
  baseReboundSwingStrategy,
} from "../../src/runtime/modules/strategy/strategies/base-rebound-swing.js";

const DAY = 86_400_000;
const START = Date.UTC(2025, 0, 2);

const ZERO_COST: ExecutionProfile = {
  cost: {
    id: "zero",
    version: "1",
    buyCommissionRate: 0,
    sellCommissionRate: 0,
    sellTaxRate: 0,
  },
  slippage: { id: "zero", version: "1", bps: 0, fixed: 0 },
  rules: { tickSize: 0, minOrderQty: 1 },
};

function makeBar(
  symbol: string,
  index: number,
  ohlc: { open: number; high: number; low: number; close: number },
  volume = 10_000,
): Candle {
  return {
    symbol,
    market: "KR",
    timeframe: "1d",
    tsMs: START + index * DAY,
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume,
  };
}

const TEST_PARAMS = {
  trendSmaBars: 0,
  liquidityLookbackBars: 5,
  minAverageTradingValueKrw: 0,
  cooldownBars: 0,
  dropLookbackBars: 12,
  minDropPercent: 12,
  maxDropPercent: 50,
  minBouncePercent: 5,
  lowTolerancePercent: 0,
  baseBars: 3,
  maxBaseRangePercent: 7,
  maxDailyMovePercent: 5,
  atrPeriod: 5,
  maxBaseVolatilityRatio: 0, // 개별 시나리오에서 필요 시 별도 활성화
  maxBreakoutReturnPercent: 8,
  stopLossPercent: 5,
  trailActivationPercent: 6,
  trailStopPercent: 7,
  maxHoldBars: 40,
  maxConcurrentPositions: 5,
  maxPositionWeightPercent: 50,
};

/**
 * 표준 역H&S 오른쪽 어깨 + 3일 바닥 다지기 + 바닥 종가 최고치 양봉 돌파 시나리오.
 * - 0..2: 고점 1200 형성
 * - 3..5: 1차 저점 L1 = 960 (-20%)
 * - 6..8: 중간 반등 P1 = 1060 (+10.4%)
 * - 9..11: 더 높은 2차 저점 바닥(low 990 >= L1 960, 1일차 윗꼬리 high 1045, 종가 최고치 1015)
 * - 12: 종가 1030 양봉 → baseCloseHigh(1015) 돌파 (윗꼬리 1045 미만이어도 진입!)
 * - 13..: 후속 가격 배열(`afterCloses`) 적용
 */
function buildHigherLowBaseCandles(
  symbol: string,
  afterCloses: readonly number[],
  overrides?: {
    secondLowBase?: readonly { open: number; high: number; low: number; close: number }[];
    breakoutBar?: { open: number; high: number; low: number; close: number };
  },
): Candle[] {
  const sequence: Array<{ open: number; high: number; low: number; close: number }> = [
    { open: 1180, high: 1200, low: 1170, close: 1190 }, // 0: 고점 H = 1200
    { open: 1180, high: 1190, low: 1140, close: 1150 }, // 1
    { open: 1140, high: 1150, low: 1080, close: 1090 }, // 2
    { open: 1080, high: 1090, low: 1010, close: 1020 }, // 3
    { open: 1010, high: 1020, low: 960, close: 970 },   // 4: 1차 저점 L1 = 960
    { open: 970, high: 1000, low: 965, close: 995 },    // 5
    { open: 1000, high: 1040, low: 995, close: 1030 },  // 6
    { open: 1030, high: 1060, low: 1020, close: 1050 }, // 7: 중간 반등 P1 = 1060 (+10.4%)
    { open: 1045, high: 1050, low: 1005, close: 1015 }, // 8: 눌림
    ...(overrides?.secondLowBase ?? [
      { open: 1000, high: 1045, low: 990, close: 1010 }, // 9: 윗꼬리 1045, 저가 990(>= 960)
      { open: 1010, high: 1025, low: 995, close: 1015 }, // 10: 종가 최고치 1015
      { open: 1015, high: 1020, low: 1000, close: 1012 }, // 11
    ]),
    overrides?.breakoutBar ?? { open: 1012, high: 1035, low: 1010, close: 1030 }, // 12: 종가 최고치 돌파 양봉
  ];

  const candles = sequence.map((ohlc, index) => makeBar(symbol, index, ohlc));
  for (let i = 0; i < afterCloses.length; i += 1) {
    const close = afterCloses[i]!;
    candles.push(
      makeBar(symbol, sequence.length + i, {
        open: close,
        high: close * 1.005,
        low: close * 0.995,
        close,
      }),
    );
  }
  return candles;
}

describe("baseReboundSwingParameters", () => {
  it("기본값만으로 유효하게 파싱된다", () => {
    const parsed = baseReboundSwingParameters.parse({});
    expect(parsed.baseBars).toBe(3);
    expect(parsed.stopLossPercent).toBe(5);
    expect(parsed.trailActivationPercent).toBe(6);
    expect(parsed.trailStopPercent).toBe(7);
    expect(parsed.maxHoldBars).toBe(40);
    expect(parsed.trendSmaBars).toBe(0);
  });

  it("maxDropPercent <= minDropPercent 또는 너무 짧은 탐색 창을 거부한다", () => {
    expect(
      baseReboundSwingParameters.safeParse({
        minDropPercent: 20,
        maxDropPercent: 20,
      }).success,
    ).toBe(false);
    expect(
      baseReboundSwingParameters.safeParse({
        dropLookbackBars: 10,
        baseBars: 8,
        minBouncePercent: 5,
      }).success,
    ).toBe(false);
  });
});

describe("진입 조건 (아이디어 1 + 방향 B + 바닥 종가 최고치 돌파)", () => {
  it("더 높은 2차 저점 바닥 후 바닥 종가 최고치를 양봉 돌파하면 다음 봉 시가에 진입하고 추적 손절로 이익을 확정한다", () => {
    // 13일차 시가 1030 체결 → 1150(+11.6%, 활성화 6% 초과) → 1060(고점 대비 -7.8% < -7%)에서 TRAIL_STOP
    const candles = buildHigherLowBaseCandles("AAA", [1030, 1080, 1150, 1060, 1050]);
    const result = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });

    const buys = result.fills.filter((f) => f.side === "BUY");
    const sells = result.fills.filter((f) => f.side === "SELL");
    expect(buys).toHaveLength(1);
    expect(buys[0]?.reason).toBe("BASE_REBOUND");
    expect(buys[0]?.tsMs).toBe(START + 13 * DAY);
    expect(buys[0]?.price).toBe(1030);

    expect(sells).toHaveLength(1);
    expect(sells[0]?.reason).toBe("TRAIL_STOP");
    expect(sells[0]?.tsMs).toBe(START + 17 * DAY);
  });

  it("바닥 구간이 3일 연속 하락해 누적 박스폭 상한을 넘기면 진입하지 않는다", () => {
    const candles = buildHigherLowBaseCandles("AAA", [1020, 1050], {
      // 일간 등락률은 모두 4% 미만이지만 누적 박스폭 (1040-940)/940 = 10.6% > 7%
      secondLowBase: [
        { open: 1035, high: 1040, low: 1000, close: 1005 },
        { open: 1005, high: 1010, low: 970, close: 975 },
        { open: 975, high: 980, low: 940, close: 950 },
      ],
      breakoutBar: { open: 950, high: 1020, low: 950, close: 1015 },
    });
    const result = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });
    expect(result.fills.filter((f) => f.side === "BUY")).toHaveLength(0);
  });

  it("2차 저점이 1차 저점(L1)을 하향 이탈하면 방향 B 조건으로 차단하고, minBouncePercent=0에서는 단순 바닥으로 허용한다", () => {
    const candles = buildHigherLowBaseCandles("AAA", [995, 1020], {
      // L1=960 아래인 low=940으로 깨지지만 일간 등락률(|970-1015|/1015=4.43%)과 박스폭(4.26%)은 바닥 기준 이내
      secondLowBase: [
        { open: 975, high: 980, low: 940, close: 970 },
        { open: 970, high: 975, low: 945, close: 968 },
        { open: 968, high: 975, low: 950, close: 965 },
      ],
      breakoutBar: { open: 965, high: 995, low: 965, close: 990 },
    });

    const withHigherLow = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });
    expect(withHigherLow.fills.filter((f) => f.side === "BUY")).toHaveLength(0);

    const simpleBaseOnly = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: { ...TEST_PARAMS, minBouncePercent: 0 },
      randomSeed: 1,
      maxPositions: 5,
    });
    expect(simpleBaseOnly.fills.filter((f) => f.side === "BUY")).toHaveLength(1);
  });

  it("돌파 당일 상승률이 과열 상한을 넘으면 추격 매수를 차단한다", () => {
    const candles = buildHigherLowBaseCandles("AAA", [1120, 1130], {
      // 전일 종가 1012 대비 +10.7% 급등 (> maxBreakoutReturnPercent 8%)
      breakoutBar: { open: 1015, high: 1125, low: 1015, close: 1120 },
    });
    const result = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });
    expect(result.fills.filter((f) => f.side === "BUY")).toHaveLength(0);
  });
});

describe("청산 조건 (초기 5% 손절 · 시간 청산)", () => {
  it("진입가 대비 5% 이상 하락하면 STOP으로 청산한다", () => {
    // 진입가 1030 → 손절선 978.5 → 종가 970에서 STOP 신호, 다음 봉 청산
    const candles = buildHigherLowBaseCandles("AAA", [1030, 1000, 970, 965]);
    const result = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });
    const sells = result.fills.filter((f) => f.side === "SELL");
    expect(sells).toHaveLength(1);
    expect(sells[0]?.reason).toBe("STOP");
    expect(sells[0]?.tsMs).toBe(START + 16 * DAY);
  });

  it("최대 보유 봉 수에 도달하면 TIME으로 청산한다", () => {
    const candles = buildHigherLowBaseCandles("AAA", [1030, 1040, 1035, 1045, 1040]);
    const result = runBacktest(baseReboundSwingStrategy, {
      candles,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: { ...TEST_PARAMS, maxHoldBars: 3 },
      randomSeed: 1,
      maxPositions: 5,
    });
    const sells = result.fills.filter((f) => f.side === "SELL");
    expect(sells).toHaveLength(1);
    expect(sells[0]?.reason).toBe("TIME");
  });
});

describe("시가총액 우선순위 선별", () => {
  it("동시 매수 신호 발생 시 시드와 무관하게 시가총액이 높은 종목을 우선 매수한다", () => {
    // 심볼 사전순은 AAA < BBB 지만, 시가총액은 BBB가 더 크다
    const candles = [
      ...buildHigherLowBaseCandles("AAA", [1030, 1040]),
      ...buildHigherLowBaseCandles("BBB", [1030, 1040]),
    ];
    const universeSchedule: BacktestUniverseScheduleEntry[] = [
      {
        fromTsMs: START,
        members: [
          { symbol: "AAA", marketCapKrw: "500000000000", volume: 10_000, tradingValueKrw: "10000000000" },
          { symbol: "BBB", marketCapKrw: "9000000000000", volume: 10_000, tradingValueKrw: "10000000000" },
        ],
      },
    ];

    for (const randomSeed of [1, 7, 42, 99]) {
      const result = runBacktest(baseReboundSwingStrategy, {
        candles,
        universeSchedule,
        initialCash: 10_000_000,
        execution: ZERO_COST,
        parameters: { ...TEST_PARAMS, maxConcurrentPositions: 1 },
        randomSeed,
        maxPositions: 5,
      });
      const buys = result.fills.filter((f) => f.side === "BUY");
      expect(buys).toHaveLength(1);
      expect(buys[0]?.symbol).toBe("BBB");
    }
  });
});

describe("자본변동(액면분할) 가격 상태 보정", () => {
  it("2:1 분할 직후에도 과거 가격 창과 손절선이 비율 보정되어 정상적으로 진입·유지된다", () => {
    const raw = buildHigherLowBaseCandles("AAA", [1030, 1050, 1060]);
    const splitIndex = 10; // 바닥 구간 도중 2:1 액면분할 발생
    const splitCandles = raw.map((bar, index) =>
      index < splitIndex
        ? bar
        : {
            ...bar,
            open: bar.open / 2,
            high: bar.high / 2,
            low: bar.low / 2,
            close: bar.close / 2,
            volume: bar.volume * 2,
          },
    );
    const facts: Fact[] = [
      {
        scope: "SYMBOL",
        key: "AAA",
        field: CORPORATE_ACTION_FIELD,
        periodKey: "2025-01-12",
        asOfTsMs: START,
        value: 2,
        unit: "ratio",
      },
    ];

    const result = runBacktest(baseReboundSwingStrategy, {
      candles: splitCandles,
      facts,
      initialCash: 10_000_000,
      execution: ZERO_COST,
      parameters: TEST_PARAMS,
      randomSeed: 1,
      maxPositions: 5,
    });

    const buys = result.fills.filter((f) => f.side === "BUY");
    const sells = result.fills.filter((f) => f.side === "SELL");
    expect(buys).toHaveLength(1);
    expect(buys[0]?.tsMs).toBe(START + 13 * DAY);
    expect(buys[0]?.price).toBe(515);
    expect(sells).toHaveLength(0);
  });
});
