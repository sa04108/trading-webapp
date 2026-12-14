import {
  getValidationOptimization,
  type PeriodValidationDto,
  type ValidationFold,
  type ValidationTrialDto,
} from "../../../shared/schemas/period-validation.js";
import type { BacktestPeriod } from "../../../shared/schemas/backtest-request.js";

const MS_PER_DAY = 86_400_000;

/** 월환산 기준일(365/12)을 사용해 12개월 복리가 연환산(365일)과 정확히 정합되게 한다. */
export const DAYS_PER_MONTH = 365 / 12;

/** IS 연환산 수익률이 1% 미만(음수·0 포함)이면 WFE 분모 왜곡을 막기 위해 계산하지 않는다. */
export const WFE_MIN_IS_ANNUAL_RETURN_PCT = 1;
const WFE_MIN_IS_DAILY_LOG_RETURN = Math.log(1 + WFE_MIN_IS_ANNUAL_RETURN_PCT / 100) / 365;

/** OOS 매도 체결이 이 미만이면 표본 부족 힌트를 표시한다. */
export const LOW_SAMPLE_TRADE_THRESHOLD = 5;

export type NormalizedReturnUnit = "YEAR" | "MONTH" | "DAY";

export interface NormalizedReturnScale {
  unit: NormalizedReturnUnit;
  /** 환산 기준 일수 (연=365, 월=365/12, 일=1) */
  unitDays: number;
  /** 표 컬럼·요약에 쓰는 짧은 단위 라벨 */
  label: "연환산" | "월환산" | "일환산";
  /** 영문 약어 */
  code: "CAGR" | "CMGR" | "CDGR";
  /** 실험 내 최단 구간 일수 */
  minDays: number;
}

export type WfeUnavailableReason =
  | "MISSING_DATA"
  | "IS_RETURN_TOO_LOW"
  | "OOS_TOTAL_LOSS";

export interface WfeResult {
  valuePct: number | null;
  reason: WfeUnavailableReason | null;
}

export interface ValidationFoldComparison {
  fold: ValidationFold;
  train: ValidationTrialDto | undefined;
  oos: ValidationTrialDto | undefined;
  baseline: ValidationTrialDto | undefined;
  isDays: number | null;
  oosDays: number | null;
  isNormalizedReturnPct: number | null;
  oosNormalizedReturnPct: number | null;
  baselineNormalizedReturnPct: number | null;
  wfe: WfeResult;
  isSharpe: number | null;
  oosSharpe: number | null;
  sharpeDelta: number | null;
  baselineReturnDiffPct: number | null;
  baselineSharpeDiff: number | null;
  lowOosSample: boolean;
}

export interface ValidationBaselineSummary {
  compared: number;
  outperformed: number;
  returnDiffMedian: number | null;
  sharpeDiffMedian: number | null;
}

export interface ValidationComparisonSummary {
  scale: NormalizedReturnScale;
  foldCount: number;
  isWalkForward: boolean;
  evaluated: number;
  notEvaluated: number;
  isNormalizedReturnMedian: number | null;
  oosNormalizedReturnMedian: number | null;
  oosNormalizedReturnStd: number | null;
  profitable: number;
  worstOosNormalizedReturn: number | null;
  wfeMedian: number | null;
  wfeEvaluated: number;
  isSharpeMedian: number | null;
  oosSharpeMedian: number | null;
  sharpeDeltaMedian: number | null;
  baselineComparison: ValidationBaselineSummary;
  folds: ValidationFoldComparison[];
}

const isFiniteNumber = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** 시작일·종료일을 모두 포함한 달력 일수를 반환한다. */
export function periodInclusiveDays(period: BacktestPeriod | null | undefined): number | null {
  if (!period) return null;
  const start = Date.parse(`${period.from}T00:00:00Z`);
  const end = Date.parse(`${period.to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.floor((end - start) / MS_PER_DAY) + 1;
}

/**
 * 실험 내 모든 IS·OOS 구간 중 최단 일수를 기준으로 공통 환산 단위를 고른다.
 * 2월(28일) 1개월 구간이 일환산으로 떨어지지 않도록 월환산 하한을 28일로 둔다.
 */
export function selectNormalizedReturnScale(
  folds: readonly ValidationFold[],
): NormalizedReturnScale {
  const daysList = folds.flatMap((fold) => {
    const trainDays = periodInclusiveDays(fold.train);
    const testDays = periodInclusiveDays(fold.test);
    return [
      ...(trainDays !== null ? [trainDays] : []),
      ...(testDays !== null ? [testDays] : []),
    ];
  });
  const minDays = daysList.length > 0 ? Math.min(...daysList) : 365;
  if (minDays >= 365) {
    return { unit: "YEAR", unitDays: 365, label: "연환산", code: "CAGR", minDays };
  }
  if (minDays >= 28) {
    return { unit: "MONTH", unitDays: DAYS_PER_MONTH, label: "월환산", code: "CMGR", minDays };
  }
  return { unit: "DAY", unitDays: 1, label: "일환산", code: "CDGR", minDays };
}

/** 총수익률(%)을 지정한 기준 일수(연/월/일)의 복리 수익률(%)로 환산한다. */
export function normalizeReturnPct(
  totalReturnPct: number | null | undefined,
  days: number | null,
  unitDays: number,
): number | null {
  if (!isFiniteNumber(totalReturnPct) || !isFiniteNumber(days) || days <= 0 || !isFiniteNumber(unitDays) || unitDays <= 0) {
    return null;
  }
  const growth = 1 + totalReturnPct / 100;
  if (growth <= 0) return -100;
  const normalized = (growth ** (unitDays / days) - 1) * 100;
  return Number.isFinite(normalized) ? normalized : null;
}

/**
 * 단위(연/월/일) 선택에 영향받지 않는 로그수익률 비율로 WFE(%)를 계산한다.
 * IS가 연환산 1% 미만이거나 OOS가 전액 손실이면 계산 불가 사유와 함께 null을 반환한다.
 */
export function computeWalkForwardEfficiency(
  isTotalReturnPct: number | null | undefined,
  isDays: number | null,
  oosTotalReturnPct: number | null | undefined,
  oosDays: number | null,
): WfeResult {
  if (
    !isFiniteNumber(isTotalReturnPct) ||
    !isFiniteNumber(oosTotalReturnPct) ||
    !isFiniteNumber(isDays) ||
    isDays <= 0 ||
    !isFiniteNumber(oosDays) ||
    oosDays <= 0
  ) {
    return { valuePct: null, reason: "MISSING_DATA" };
  }
  const isGrowth = 1 + isTotalReturnPct / 100;
  if (isGrowth <= 0) {
    return { valuePct: null, reason: "IS_RETURN_TOO_LOW" };
  }
  const isDailyLog = Math.log(isGrowth) / isDays;
  if (!Number.isFinite(isDailyLog) || isDailyLog < WFE_MIN_IS_DAILY_LOG_RETURN) {
    return { valuePct: null, reason: "IS_RETURN_TOO_LOW" };
  }
  const oosGrowth = 1 + oosTotalReturnPct / 100;
  if (oosGrowth <= 0) {
    return { valuePct: null, reason: "OOS_TOTAL_LOSS" };
  }
  const oosDailyLog = Math.log(oosGrowth) / oosDays;
  const wfe = (oosDailyLog / isDailyLog) * 100;
  return Number.isFinite(wfe)
    ? { valuePct: wfe, reason: null }
    : { valuePct: null, reason: "MISSING_DATA" };
}

/** 오버플로 없이 유한 숫자 배열의 중앙값을 구한다. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return sorted[mid - 1]! / 2 + sorted[mid]! / 2;
}

/** 큰 유한 값에서도 오버플로 없이 모집단 표준편차를 구한다. 표본이 2개 미만이면 null이다. */
export function populationStd(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const scale = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  if (scale === 0) return 0;
  const normalizedMean = values.reduce(
    (sum, value) => sum + value / scale / values.length,
    0,
  );
  const variance = values.reduce(
    (sum, value) => sum + (value / scale - normalizedMean) ** 2 / values.length,
    0,
  );
  return scale * Math.min(1, Math.sqrt(variance));
}

/**
 * 섹터와 무관하게 PeriodValidationDto만으로 IS→OOS 과최적화 비교 지표를 집계한다.
 */
export function summarizeValidationComparison(
  experiment: Pick<PeriodValidationDto, "config" | "plan" | "trials">,
): ValidationComparisonSummary {
  const optimization = getValidationOptimization(experiment.config);
  const scale = selectNormalizedReturnScale(experiment.plan.folds);

  const folds: ValidationFoldComparison[] = experiment.plan.folds.map((fold) => {
    const foldTrials = experiment.trials.filter((trial) => trial.fold === fold.ordinal);
    const oos = foldTrials.find((trial) => trial.role === "OOS");
    const train = foldTrials.find(
      (trial) =>
        trial.role === "TRAIN" &&
        trial.candidate === (!optimization ? 0 : oos?.candidate),
    );
    const baseline = foldTrials.find((trial) => trial.role === "BASELINE");

    const trainMetrics = train?.status === "COMPLETED" ? train.metrics : null;
    const oosMetrics = oos?.status === "COMPLETED" ? oos.metrics : null;
    const baselineMetrics = baseline?.status === "COMPLETED" ? baseline.metrics : null;

    const isDays = periodInclusiveDays(train?.period ?? fold.train);
    const oosDays = periodInclusiveDays(oos?.period ?? fold.test);
    const baselineDays = periodInclusiveDays(baseline?.period ?? fold.test);

    const isNormalizedReturnPct = normalizeReturnPct(
      trainMetrics?.totalReturnPct,
      isDays,
      scale.unitDays,
    );
    const oosNormalizedReturnPct = normalizeReturnPct(
      oosMetrics?.totalReturnPct,
      oosDays,
      scale.unitDays,
    );
    const baselineNormalizedReturnPct = normalizeReturnPct(
      baselineMetrics?.totalReturnPct,
      baselineDays,
      scale.unitDays,
    );

    const wfe = computeWalkForwardEfficiency(
      trainMetrics?.totalReturnPct,
      isDays,
      oosMetrics?.totalReturnPct,
      oosDays,
    );

    const isSharpe = isFiniteNumber(trainMetrics?.sharpe) ? trainMetrics.sharpe : null;
    const oosSharpe = isFiniteNumber(oosMetrics?.sharpe) ? oosMetrics.sharpe : null;
    const sharpeDelta =
      isSharpe !== null && oosSharpe !== null && Number.isFinite(oosSharpe - isSharpe)
        ? oosSharpe - isSharpe
        : null;

    const baselineReturnDiffPct =
      oosNormalizedReturnPct !== null &&
      baselineNormalizedReturnPct !== null &&
      Number.isFinite(oosNormalizedReturnPct - baselineNormalizedReturnPct)
        ? oosNormalizedReturnPct - baselineNormalizedReturnPct
        : null;
    const baselineSharpe = isFiniteNumber(baselineMetrics?.sharpe)
      ? baselineMetrics.sharpe
      : null;
    const baselineSharpeDiff =
      oosSharpe !== null &&
      baselineSharpe !== null &&
      Number.isFinite(oosSharpe - baselineSharpe)
        ? oosSharpe - baselineSharpe
        : null;

    const lowOosSample =
      oosMetrics !== null &&
      isFiniteNumber(oosMetrics.tradeCount) &&
      oosMetrics.tradeCount < LOW_SAMPLE_TRADE_THRESHOLD;

    return {
      fold,
      train,
      oos,
      baseline,
      isDays,
      oosDays,
      isNormalizedReturnPct,
      oosNormalizedReturnPct,
      baselineNormalizedReturnPct,
      wfe,
      isSharpe,
      oosSharpe,
      sharpeDelta,
      baselineReturnDiffPct,
      baselineSharpeDiff,
      lowOosSample,
    };
  });

  const oosReturns = folds.flatMap((row) =>
    row.oosNormalizedReturnPct !== null ? [row.oosNormalizedReturnPct] : [],
  );
  // IS→OOS 비교 쌍은 OOS가 실제 평가된 회차의 IS만 모아 짝을 맞춘다.
  const pairedIsReturns = folds.flatMap((row) =>
    row.isNormalizedReturnPct !== null && row.oosNormalizedReturnPct !== null
      ? [row.isNormalizedReturnPct]
      : [],
  );
  const wfeValues = folds.flatMap((row) =>
    row.wfe.valuePct !== null ? [row.wfe.valuePct] : [],
  );
  const pairedIsSharpes = folds.flatMap((row) =>
    row.isSharpe !== null && row.oosSharpe !== null ? [row.isSharpe] : [],
  );
  const pairedOosSharpes = folds.flatMap((row) =>
    row.isSharpe !== null && row.oosSharpe !== null ? [row.oosSharpe] : [],
  );
  const sharpeDeltas = folds.flatMap((row) =>
    row.sharpeDelta !== null ? [row.sharpeDelta] : [],
  );
  const baselineReturnDiffs = folds.flatMap((row) =>
    row.baselineReturnDiffPct !== null ? [row.baselineReturnDiffPct] : [],
  );
  const baselineSharpeDiffs = folds.flatMap((row) =>
    row.baselineSharpeDiff !== null ? [row.baselineSharpeDiff] : [],
  );

  return {
    scale,
    foldCount: experiment.plan.folds.length,
    isWalkForward: experiment.plan.folds.length >= 2,
    evaluated: oosReturns.length,
    notEvaluated: experiment.trials.filter(
      (trial) =>
        trial.role === "OOS" &&
        trial.status === "NOT_EVALUATED" &&
        trial.skipReason === "NO_ELIGIBLE_CANDIDATE",
    ).length,
    isNormalizedReturnMedian: median(pairedIsReturns),
    oosNormalizedReturnMedian: median(oosReturns),
    oosNormalizedReturnStd: populationStd(oosReturns),
    profitable: oosReturns.filter((value) => value > 0).length,
    worstOosNormalizedReturn: oosReturns.length > 0 ? Math.min(...oosReturns) : null,
    wfeMedian: median(wfeValues),
    wfeEvaluated: wfeValues.length,
    isSharpeMedian: median(pairedIsSharpes),
    oosSharpeMedian: median(pairedOosSharpes),
    sharpeDeltaMedian: median(sharpeDeltas),
    baselineComparison: {
      compared: baselineReturnDiffs.length,
      outperformed: baselineReturnDiffs.filter((diff) => diff > 0).length,
      returnDiffMedian: median(baselineReturnDiffs),
      sharpeDiffMedian: median(baselineSharpeDiffs),
    },
    folds,
  };
}
