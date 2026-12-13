import { describe, expect, it } from "vitest";
import { createIntradaySignalModel } from "../../src/runtime/modules/intraday/domain/signal-model.js";
import { getIntradayStrategy, intradayRunRequestSchema } from "../../src/shared/schemas/intraday-strategies.js";
import {
  intradayRequestSchema,
  type IntradayBar,
  type IntradayRequest,
} from "../../src/shared/schemas/intraday.js";

function makeRequest(
  strategyId:
    | "intraday-vwap-pullback-reclaim"
    | "intraday-opening-range-breakout"
    | "intraday-dip-reclaim"
    | "intraday-strong-close-continuation"
    | "intraday-trend-pullback-swing"
    | "intraday-volatility-expansion-swing",
  overrides: Record<string, number> = {},
): IntradayRequest {
  const def = getIntradayStrategy(strategyId);
  return intradayRunRequestSchema.parse({
    mode: "intraday",
    strategyId,
    symbol: "005930",
    period: { from: "2024-01-02", to: "2024-01-31" },
    timeframe: "5m",
    initialCash: 10_000_000,
    parameters: { ...def.defaults, ...overrides },
    execution: {
      holdingPolicy: def.holdingPolicy,
      commissionBps: 0,
      taxBps: 0,
      slippageBps: 0,
      latencyMs: 1,
      orderExpiryMinutes: 1,
      maxParticipationPct: 10,
    },
  });
}

function bar(
  minute: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100,
  day = "2024-01-02",
): IntradayBar {
  return {
    endMs: Date.parse(`${day}T09:00:00+09:00`) + minute * 60_000,
    open,
    high,
    low,
    close,
    volume,
  };
}

/** 5분 단위로 1분봉 5개와 집계 5분봉을 시그널 모델에 투입한다. */
function feed5m(
  model: ReturnType<typeof createIntradaySignalModel>,
  endMinute: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volumePerMin = 100,
  day = "2024-01-02",
) {
  let lastDecision = { entry: null as string | null, exit: null as string | null, volumeRejected: false };
  const signalBar = bar(endMinute, open, high, low, close, volumePerMin * 5, day);
  for (let m = endMinute - 4; m <= endMinute; m++) {
    const minuteBar = bar(m, open, high, low, close, volumePerMin, day);
    lastDecision = model.onMinute(minuteBar, m === endMinute ? signalBar : undefined);
  }
  return lastDecision;
}

describe("신규 분봉 6전략 신호 모델", () => {
  it("A1: 강세 확인 → VWAP 터치 → 눌림 고가 회복(낙폭 3% 미만)에서 진입하고 청산 후 재진입한다", () => {
    const req = makeRequest("intraday-vwap-pullback-reclaim", {
      entryStartMinutes: 15,
      minExcursionPct: 1.5,
      pullbackToleranceBps: 30,
      maxDipFromHighPct: 3,
    });
    const model = createIntradaySignalModel(req);
    // 시가 10,000, 09:05~09:15 횡보 후 09:20에 고점 10,200(+2%) 도달 → ARMED (저가 10,150은 VWAP+30bps 위)
    feed5m(model, 5, 10000, 10050, 10000, 10050, 100);
    feed5m(model, 10, 10050, 10100, 10050, 10100, 100);
    feed5m(model, 15, 10100, 10120, 10100, 10120, 100);
    feed5m(model, 20, 10150, 10200, 10150, 10180, 100);
    // 09:25 VWAP(~10100) 터치(저가 10100, 종가 10110 >= 시가 10000), 고점 대비 낙폭 ~0.98% (< 3%)
    const touch = feed5m(model, 25, 10180, 10180, 10100, 10110, 100);
    expect(touch.entry).toBeNull();
    // 09:30 눌림 봉 고가(10180) 돌파 + VWAP 위 → VWAP_PULLBACK 진입
    const entry1 = feed5m(model, 30, 10110, 10210, 10110, 10200, 100);
    expect(entry1.entry).toBe("VWAP_PULLBACK");
    // 눌림 저점(10100) 이탈 시 손절 신호
    const stop = feed5m(model, 35, 10200, 10200, 10050, 10080, 100);
    expect(stop.exit).toBe("STOP_LOSS");
    // 청산 후 onPositionClosed() → a1Touched 초기화, a1Armed 유지 → 새 눌림 후 재진입 가능
    model.onPositionClosed();
    feed5m(model, 40, 10120, 10160, 10110, 10120, 100);
    const entry2 = feed5m(model, 45, 10120, 10220, 10120, 10200, 100);
    expect(entry2.entry).toBe("VWAP_PULLBACK");
  });

  it("A1 vs A3: 고점 대비 정확히 3.0% 낙폭 경계에서 A1(<3%)은 제외되고 A3(>=3%)만 성립한다", () => {
    const a1 = createIntradaySignalModel(
      makeRequest("intraday-vwap-pullback-reclaim", {
        entryStartMinutes: 10,
        minExcursionPct: 4,
        maxDipFromHighPct: 3,
      }),
    );
    const a3 = createIntradaySignalModel(
      makeRequest("intraday-dip-reclaim", {
        minExcursionPct: 4,
        dipFromHighPct: 3,
      }),
    );
    // 시가 10,000 → 고점 10,500(+5%) → 저점 10,185(고점 대비 정확히 3.00% 하락) → VWAP 아래 마감 후 VWAP 상향 돌파
    for (const model of [a1, a3]) {
      feed5m(model, 5, 10000, 10500, 10000, 10450, 100);
      feed5m(model, 10, 10450, 10500, 10400, 10450, 100);
      // VWAP ~10383. 저점 10185는 고점 10500 대비 정확히 3.0%, 종가 10250(시가 10000 위, VWAP 아래)
      feed5m(model, 15, 10450, 10450, 10185, 10250, 100);
    }
    const a1Out = feed5m(a1, 20, 10250, 10480, 10250, 10470, 100);
    const a3Out = feed5m(a3, 20, 10250, 10480, 10250, 10470, 100);
    expect(a1Out.entry).toBeNull();
    expect(a3Out.entry).toBe("DIP_RECLAIM");

    // A3 청산 후 onPositionClosed()로 급락 트리거 초기화 확인: 추가 급락 없이 VWAP 교차만으로는 재진입 불가
    a3.onPositionClosed();
    feed5m(a3, 25, 10470, 10470, 10300, 10310, 100); // 낙폭 < 3%
    const a3NoReentry = feed5m(a3, 30, 10310, 10490, 10310, 10480, 100);
    expect(a3NoReentry.entry).toBeNull();
  });

  it("A2: 시초 레인지 폭 필터, 첫 돌파 봉 orbFired 즉시 소모(거래량 미달 시 당일 무진입), 동적 익절을 검증한다", () => {
    const req = makeRequest("intraday-opening-range-breakout", {
      openingMinutes: 15,
      breakoutBufferBps: 10,
      minRangePct: 1,
      maxRangePct: 3,
      breakoutVolumeMultiple: 1.5,
      takeProfitRangeMultiple: 1.5,
      takeProfitPct: 3,
    });
    // 시초 15분 레인지: 10,000 ~ 10,150 (폭 1.5%), 분당 평균 거래량 100
    const failedFirst = createIntradaySignalModel(req);
    feed5m(failedFirst, 5, 10000, 10100, 10000, 10080, 100);
    feed5m(failedFirst, 10, 10080, 10150, 10050, 10120, 100);
    feed5m(failedFirst, 15, 10120, 10150, 10080, 10140, 100);
    expect(failedFirst.a2TakeProfitPct()).toBeCloseTo(2.25); // min(3, 1.5 * 1.5)
    // 첫 돌파(09:20): 종가 10,200 > 10,160.15이지만 분당 거래량 100 < 150 → volumeRejected + orbFired 소모
    const firstTry = feed5m(failedFirst, 20, 10140, 10200, 10140, 10200, 100);
    expect(firstTry).toEqual({ entry: null, exit: null, volumeRejected: true });
    // 두 번째 돌파(09:25): 거래량이 충분해도 첫 돌파에서 소모되었으므로 진입 불가
    const secondTry = feed5m(failedFirst, 25, 10200, 10300, 10200, 10280, 300);
    expect(secondTry.entry).toBeNull();

    // 첫 돌파에서 거래량 충족 시 ORB_V2 진입, 레인지 중간값(10,075) 이탈 시 ORB_V2 청산
    const okModel = createIntradaySignalModel(req);
    feed5m(okModel, 5, 10000, 10100, 10000, 10080, 100);
    feed5m(okModel, 10, 10080, 10150, 10050, 10120, 100);
    feed5m(okModel, 15, 10120, 10150, 10080, 10140, 100);
    expect(feed5m(okModel, 20, 10140, 10220, 10140, 10200, 160).entry).toBe("ORB_V2");
    expect(feed5m(okModel, 25, 10200, 10200, 10050, 10070, 100).exit).toBe("ORB_V2");
  });

  it("B1: 동일 시각 누적 거래량 비교, 단일 5분봉 평가, 갭상승 음봉 차단, 자본변동 거래량 보정을 검증한다", () => {
    const req = makeRequest("intraday-strong-close-continuation", {
      dayReturnMinPct: 3,
      closePositionMin: 0.8,
      volumeLookbackDays: 5,
      volumeSurgeMultiple: 1.5,
      entryStartMinutes: 360,
    });
    const model = createIntradaySignalModel(req);
    // 직전 5거래일 워밍업: 매일 15:05(elapsed=365) 누적 거래량 = 500, 종가 10,000
    const warmupDays = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08"];
    for (const d of warmupDays) {
      feed5m(model, 365, 10000, 10050, 9950, 10000, 100, d);
    }
    // 2:1 액면분할 보정 → 직전 종가 5,000, 직전 15:05 누적 거래량 1,000으로 환산
    model.onCorporateAction(2);
    // 당일(2024-01-09): 시가 5,050, 종가 5,200(전일 대비 +4%, 양봉, 종가 위치 1.0), 15:05 누적 거래량 1,500(= 1,000 * 1.5)
    const entry = feed5m(model, 365, 5050, 5200, 5050, 5200, 300, "2024-01-09");
    expect(entry.entry).toBe("STRONG_CLOSE");
    // 같은 날 15:10에는 이미 평가했으므로 반복 진입 신호 없음
    const repeat = feed5m(model, 370, 5200, 5250, 5200, 5250, 300, "2024-01-09");
    expect(repeat.entry).toBeNull();

    // 갭상승 음봉(전일 5,200 → 시가 5,500, 종가 5,450: 전일 대비 +4.8%이지만 음봉)은 차단
    const bearishGap = feed5m(model, 365, 5500, 5500, 5400, 5450, 1000, "2024-01-10");
    expect(bearishGap.entry).toBeNull();
  });

  it("B2: 당일 제외 5거래일 고점 대비 눌림 + VWAP 위 + 당일 고점 갱신에서 진입한다", () => {
    const req = makeRequest("intraday-trend-pullback-swing", {
      pullbackMinPct: 5,
      pullbackMaxPct: 12,
      entryStartMinutes: 30,
      entryDeadlineMinutes: 300,
    });
    const model = createIntradaySignalModel(req);
    const warmupDays = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08"];
    for (const d of warmupDays) {
      feed5m(model, 30, 10000, 10000, 9800, 9900, 100, d);
    }
    // 당일(2024-01-09): 5일 고점 10,000 대비 -8%(9,200) 부근에서 VWAP 위 + 고점 갱신
    feed5m(model, 25, 9100, 9150, 9050, 9120, 100, "2024-01-09");
    const entry = feed5m(model, 30, 9120, 9220, 9120, 9200, 100, "2024-01-09");
    expect(entry.entry).toBe("TREND_PULLBACK");
  });

  it("B3: 5일/20일 레인지 압축 + 동일 시각 누적 레인지 확장 + 3중 상승 방향 필터를 검증한다", () => {
    const req = makeRequest("intraday-volatility-expansion-swing", {
      compressionRatio: 0.75,
      rangeExpansionMultiple: 1.4,
      entryStartMinutes: 60,
      entryDeadlineMinutes: 300,
    });
    const model = createIntradaySignalModel(req);
    // 15일간 넓은 레인지(6%), 최근 5일간 좁은 레인지(2%) → 5d/20d = 2 / 5 = 0.4 <= 0.75
    for (let i = 0; i < 20; i++) {
      const day = new Date(Date.parse("2024-01-02T00:00:00Z") + i * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const wide = i < 15;
      const high = wide ? 10600 : 10200;
      feed5m(model, 60, 10000, high, 10000, 10100, 100, day);
    }
    // 21일차: 오전 09:55 시가 10,000, 고가 10,150 → 10:00에 고가 10,350(레인지 3.5% >= 2% * 1.4 = 2.8%), 종가 > 시가·VWAP, 고점 갱신
    feed5m(model, 55, 10000, 10150, 10000, 10100, 100, "2024-02-01");
    const entry = feed5m(model, 60, 10100, 10350, 10100, 10320, 100, "2024-02-01");
    expect(entry.entry).toBe("VOL_EXPANSION");

    // 하락 방향 확장(종가 < 시가)은 진입 차단
    const downModel = createIntradaySignalModel(req);
    for (let i = 0; i < 20; i++) {
      const day = new Date(Date.parse("2024-01-02T00:00:00Z") + i * 86_400_000)
        .toISOString()
        .slice(0, 10);
      feed5m(downModel, 60, 10000, i < 15 ? 10600 : 10200, 10000, 10100, 100, day);
    }
    feed5m(downModel, 55, 10000, 10050, 9900, 9950, 100, "2024-02-01");
    const downOut = feed5m(downModel, 60, 9950, 10060, 9600, 9650, 100, "2024-02-01");
    expect(downOut.entry).toBeNull();
  });

  it("폐기된 기존 5전략은 실행 시 즉시 거부한다", () => {
    const legacy = intradayRequestSchema.parse({
      mode: "intraday",
      strategyId: "intraday-ema",
      symbol: "005930",
      period: { from: "2024-01-02", to: "2024-01-03" },
      timeframe: "15m",
      initialCash: 100_000,
      parameters: { fast: 2, slow: 3, allocationPct: 50, stopLossPct: 1, takeProfitPct: 2 },
      execution: {
        holdingPolicy: "DAY_ONLY",
        commissionBps: 0,
        taxBps: 0,
        slippageBps: 0,
        latencyMs: 1,
        orderExpiryMinutes: 1,
        maxParticipationPct: 10,
      },
    });
    expect(() => createIntradaySignalModel(legacy)).toThrow(/폐기된 분봉 전략/);
    expect(intradayRunRequestSchema.safeParse(legacy).success).toBe(false);
  });
});
