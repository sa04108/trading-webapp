import { describe, expect, it } from "vitest";
import {
  computeWalkForwardEfficiency,
  DAYS_PER_MONTH,
  median,
  normalizeReturnPct,
  periodInclusiveDays,
  populationStd,
  selectNormalizedReturnScale,
  summarizeValidationComparison,
} from "../../src/web/features/backtests/period-validation-summary.js";
import type {
  PeriodValidationDto,
  ValidationFold,
  ValidationMetrics,
  ValidationTrialDto,
} from "../../src/shared/schemas/period-validation.js";

const makeMetrics = (overrides: Partial<ValidationMetrics> = {}): ValidationMetrics => ({
  totalReturnPct: 0,
  cagrPct: null,
  maxDrawdownPct: -5,
  sharpe: 1,
  tradeCount: 10,
  ...overrides,
});

const makeTrial = (
  overrides: Partial<ValidationTrialDto> & Pick<ValidationTrialDto, "fold" | "role" | "status">,
): ValidationTrialDto => ({
  id: `${overrides.role}-${overrides.fold}-${overrides.candidate ?? "x"}`,
  candidate: overrides.role === "TRAIN" || overrides.role === "OOS" ? 0 : null,
  period: { from: "2020-01-01", to: "2020-12-30" },
  parameters: { x: 10 },
  jobId: null,
  progress: null,
  error: null,
  metrics: null,
  skipReason: null,
  selection: null,
  ...overrides,
});

const makeExperiment = (
  folds: ValidationFold[],
  trials: ValidationTrialDto[],
  withOptimization = false,
): Pick<PeriodValidationDto, "config" | "plan" | "trials"> => {
  const optimization = withOptimization
    ? {
        axes: [{ key: "x", values: [10, 20] }],
        objective: "sharpe" as const,
        minTrades: 5,
        maxDrawdownPct: 30,
      }
    : undefined;
  const config: PeriodValidationDto["config"] =
    folds.length >= 2
      ? { mode: "WALK_FORWARD", trainMonths: 12, testMonths: 6, ...(optimization ? { optimization } : {}) }
      : { mode: "HOLDOUT", splitDate: folds[0]!.test.from, ...(optimization ? { optimization } : {}) };
  return {
    config,
    plan: {
      folds,
      candidates: withOptimization ? [{ x: 10 }, { x: 20 }] : [{ x: 10 }],
      totalRuns: trials.length,
      unusedPeriod: null,
    },
    trials,
  };
};

describe("환산 단위 선택과 기간 일수 계산", () => {
  it("시작일·종료일을 포함한 달력 일수를 계산한다", () => {
    expect(periodInclusiveDays({ from: "2021-01-01", to: "2021-12-31" })).toBe(365);
    expect(periodInclusiveDays({ from: "2021-02-01", to: "2021-02-28" })).toBe(28);
    expect(periodInclusiveDays({ from: "2021-01-10", to: "2021-01-01" })).toBeNull();
  });

  it("실험 내 최단 구간 일수로 CAGR/CMGR/CDGR 단위를 통일한다", () => {
    expect(
      selectNormalizedReturnScale([
        {
          ordinal: 0,
          train: { from: "2019-01-01", to: "2020-12-31" },
          test: { from: "2021-01-01", to: "2021-12-31" },
        },
      ]),
    ).toMatchObject({ unit: "YEAR", code: "CAGR", unitDays: 365, minDays: 365 });

    // 2월(28일) 1개월 OOS 구간이 일환산으로 떨어지지 않고 월환산으로 유지된다.
    expect(
      selectNormalizedReturnScale([
        {
          ordinal: 0,
          train: { from: "2020-01-01", to: "2021-01-31" },
          test: { from: "2021-02-01", to: "2021-02-28" },
        },
      ]),
    ).toMatchObject({ unit: "MONTH", code: "CMGR", unitDays: DAYS_PER_MONTH, minDays: 28 });

    expect(
      selectNormalizedReturnScale([
        {
          ordinal: 0,
          train: { from: "2024-01-01", to: "2024-01-14" },
          test: { from: "2024-01-15", to: "2024-01-21" },
        },
      ]),
    ).toMatchObject({ unit: "DAY", code: "CDGR", unitDays: 1, minDays: 7 });
  });
});

describe("동일 단위 환산 수익률과 로그수익률 기반 WFE", () => {
  it("손검산 가능한 복리 수익률을 정확히 환산하고 월·연 정합성을 유지한다", () => {
    // 730일 동안 +21% (1.1^2 - 1) → 365일 연환산 정확히 +10%
    expect(normalizeReturnPct(21, 730, 365)).toBeCloseTo(10, 10);
    // 월환산(365/12일)을 12제곱하면 연환산(365일)과 정확히 일치한다.
    const cmgr = normalizeReturnPct(21, 730, DAYS_PER_MONTH)!;
    expect(((1 + cmgr / 100) ** 12 - 1) * 100).toBeCloseTo(10, 10);
    // 전액 손실은 -100%로 고정한다.
    expect(normalizeReturnPct(-100, 90, 365)).toBe(-100);
    expect(normalizeReturnPct(Infinity, 90, 365)).toBeNull();
  });

  it("IS와 OOS 기간이 달라도 같은 로그 페이스면 WFE가 100%이고 절반 페이스면 50%이다", () => {
    // IS 730일 +44% (= 1.2^2 - 1), OOS 365일 +20% (= 1.2 - 1) → 동일 페이스 100%
    expect(computeWalkForwardEfficiency(44, 730, 20, 365)).toEqual({
      valuePct: expect.closeTo(100, 10),
      reason: null,
    });
    // OOS 365일 (sqrt(1.2) - 1) → 절반 로그 페이스 50%
    const halfLogReturnPct = (Math.sqrt(1.2) - 1) * 100;
    expect(computeWalkForwardEfficiency(44, 730, halfLogReturnPct, 365)).toEqual({
      valuePct: expect.closeTo(50, 10),
      reason: null,
    });
    // OOS 손실은 음수 WFE로 방향 반전을 드러낸다.
    const reversed = computeWalkForwardEfficiency(20, 365, -10, 180);
    expect(reversed.reason).toBeNull();
    expect(reversed.valuePct!).toBeLessThan(0);
  });

  it("IS가 연환산 1% 미만이거나 OOS가 전액 손실이면 WFE를 계산하지 않는다", () => {
    expect(computeWalkForwardEfficiency(0.5, 365, 10, 180)).toEqual({
      valuePct: null,
      reason: "IS_RETURN_TOO_LOW",
    });
    expect(computeWalkForwardEfficiency(-5, 365, 10, 180)).toEqual({
      valuePct: null,
      reason: "IS_RETURN_TOO_LOW",
    });
    expect(computeWalkForwardEfficiency(20, 365, -100, 180)).toEqual({
      valuePct: null,
      reason: "OOS_TOTAL_LOSS",
    });
  });

  it("큰 유한 값에서도 중앙값과 모집단 표준편차가 오버플로하지 않는다", () => {
    expect(median([1e308, -1e308])).toBe(0);
    expect(populationStd([1e308, -1e308])).toBe(1e308);
    expect(populationStd([5])).toBeNull();
  });
});

describe("기간 검증 IS→OOS 비교 요약", () => {
  it("평가가 없으면 모든 요약 지표를 null로 두고 미평가 건수를 센다", () => {
    const fold: ValidationFold = {
      ordinal: 0,
      train: { from: "2020-01-01", to: "2020-12-31" },
      test: { from: "2021-01-01", to: "2021-12-31" },
    };
    const summary = summarizeValidationComparison(
      makeExperiment(
        [fold],
        [
          makeTrial({
            fold: 0,
            role: "OOS",
            status: "NOT_EVALUATED",
            candidate: null,
            period: fold.test,
            skipReason: "NO_ELIGIBLE_CANDIDATE",
          }),
        ],
        true,
      ),
    );
    expect(summary).toMatchObject({
      evaluated: 0,
      notEvaluated: 1,
      isNormalizedReturnMedian: null,
      oosNormalizedReturnMedian: null,
      oosNormalizedReturnStd: null,
      wfeMedian: null,
      isSharpeMedian: null,
      oosSharpeMedian: null,
      sharpeDeltaMedian: null,
      worstOosNormalizedReturn: null,
    });
  });

  it("워크포워드 다회차에서 중앙값·WFE 가드·Sharpe 차이·고정 전략 대조·체결 부족을 집계한다", () => {
    // 3회차 모두 365일 IS / 365일 OOS로 손검산이 바로 되도록 구성 (단위=YEAR)
    const folds: ValidationFold[] = [
      { ordinal: 0, train: { from: "2019-01-01", to: "2019-12-31" }, test: { from: "2020-01-01", to: "2020-12-30" } },
      { ordinal: 1, train: { from: "2020-01-01", to: "2020-12-30" }, test: { from: "2021-01-01", to: "2021-12-31" } },
      { ordinal: 2, train: { from: "2021-01-01", to: "2021-12-31" }, test: { from: "2022-01-01", to: "2022-12-31" } },
    ];
    const trials: ValidationTrialDto[] = [
      // 1회차: IS +20%, OOS +20% (WFE 100%), Sharpe 2.0 → 1.5 (-0.5), 고정 OOS +10% (우위), 체결 3건(부족)
      makeTrial({ fold: 0, role: "TRAIN", status: "COMPLETED", candidate: 1, period: folds[0]!.train, metrics: makeMetrics({ totalReturnPct: 20, sharpe: 2.0 }) }),
      makeTrial({ fold: 0, role: "OOS", status: "COMPLETED", candidate: 1, period: folds[0]!.test, metrics: makeMetrics({ totalReturnPct: 20, sharpe: 1.5, tradeCount: 3 }) }),
      makeTrial({ fold: 0, role: "BASELINE", status: "COMPLETED", period: folds[0]!.test, metrics: makeMetrics({ totalReturnPct: 10, sharpe: 1.0 }) }),
      // 2회차: IS +0.5% (WFE 가드 제외), OOS -10%, Sharpe 0.4 → -0.6 (-1.0), 고정 OOS -5% (열위), 체결 8건
      makeTrial({ fold: 1, role: "TRAIN", status: "COMPLETED", candidate: 0, period: folds[1]!.train, metrics: makeMetrics({ totalReturnPct: 0.5, sharpe: 0.4 }) }),
      makeTrial({ fold: 1, role: "OOS", status: "COMPLETED", candidate: 0, period: folds[1]!.test, metrics: makeMetrics({ totalReturnPct: -10, sharpe: -0.6, tradeCount: 8 }) }),
      makeTrial({ fold: 1, role: "BASELINE", status: "COMPLETED", period: folds[1]!.test, metrics: makeMetrics({ totalReturnPct: -5, sharpe: -0.2 }) }),
      // 3회차: IS 완료(+50%)지만 OOS 미평가 → IS→OOS 비교 쌍에서 제외돼야 한다
      makeTrial({ fold: 2, role: "TRAIN", status: "COMPLETED", candidate: 0, period: folds[2]!.train, metrics: makeMetrics({ totalReturnPct: 50, sharpe: 3.0 }) }),
      makeTrial({ fold: 2, role: "OOS", status: "NOT_EVALUATED", candidate: null, period: folds[2]!.test, skipReason: "NO_ELIGIBLE_CANDIDATE" }),
      makeTrial({ fold: 2, role: "BASELINE", status: "COMPLETED", period: folds[2]!.test, metrics: makeMetrics({ totalReturnPct: 5, sharpe: 0.5 }) }),
    ];

    const summary = summarizeValidationComparison(makeExperiment(folds, trials, true));

    expect(summary.scale).toMatchObject({ unit: "YEAR", code: "CAGR" });
    expect(summary.isWalkForward).toBe(true);
    expect(summary.evaluated).toBe(2);
    expect(summary.notEvaluated).toBe(1);
    expect(summary.profitable).toBe(1);
    // 평가된 2개 회차(IS: 20%, 0.5% / OOS: 20%, -10%) 중앙값
    expect(summary.isNormalizedReturnMedian).toBeCloseTo(10.25, 6);
    expect(summary.oosNormalizedReturnMedian).toBeCloseTo(5, 6);
    expect(summary.oosNormalizedReturnStd).toBeCloseTo(15, 6);
    expect(summary.worstOosNormalizedReturn).toBeCloseTo(-10, 6);
    // WFE는 2회차가 IS_RETURN_TOO_LOW로 제외되어 1회차(100%)만 집계된다.
    expect(summary.wfeEvaluated).toBe(1);
    expect(summary.wfeMedian).toBeCloseTo(100, 6);
    expect(summary.folds[1]!.wfe.reason).toBe("IS_RETURN_TOO_LOW");
    // Sharpe 중앙값: IS (2.0, 0.4) → 1.2 / OOS (1.5, -0.6) → 0.45 / Δ (-0.5, -1.0) → -0.75
    expect(summary.isSharpeMedian).toBeCloseTo(1.2, 6);
    expect(summary.oosSharpeMedian).toBeCloseTo(0.45, 6);
    expect(summary.sharpeDeltaMedian).toBeCloseTo(-0.75, 6);
    // 고정 전략 대비: 1회차 +10%p 우위, 2회차 -5%p 열위 → 우위 1/2, 차이 중앙값 +2.5%p
    expect(summary.baselineComparison.compared).toBe(2);
    expect(summary.baselineComparison.outperformed).toBe(1);
    expect(summary.baselineComparison.returnDiffMedian).toBeCloseTo(2.5, 6);
    expect(summary.baselineComparison.sharpeDiffMedian).toBeCloseTo(0.05, 6);
    // 표본 부족 힌트: 1회차 3건(true), 2회차 8건(false)
    expect(summary.folds[0]!.lowOosSample).toBe(true);
    expect(summary.folds[1]!.lowOosSample).toBe(false);
  });
});
