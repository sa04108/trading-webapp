import type { BacktestRequest } from "./schemas/backtest-request.js";
import { cryptoRequestMarkets, type CryptoBacktestRequest } from "./crypto.js";

const DAY_MS = 86_400_000;

/** 동일 전략 내 비교 시 유사 기간 우선 가중치(합계 1.0). */
export const SIMILARITY_WEIGHTS = {
  period: 0.45,
  strategy: 0.35,
  target: 0.10,
  execution: 0.10,
} as const;

export interface SimilarityBreakdown {
  /** 기간 겹침률 (0~100) */
  period: number;
  /** 전략 파라미터 유사도 (0~100) */
  strategy: number;
  /** 투자 대상·유니버스·봉 주기 유사도 (0~100) */
  target: number;
  /** 자금·리스크·체결 설정 유사도 (0~100) */
  execution: number;
}

export interface SimilarBacktestItem {
  id: string;
  /** 가중 합산 유사도 (0~100) */
  similarityPct: number;
  breakdown: SimilarityBreakdown;
}

export interface SimilarBacktestsResponse {
  anchorId: string;
  items: SimilarBacktestItem[];
}

const CRYPTO_ZERO_DISABLED_KEYS = new Set([
  "takeProfitPct",
  "trailingStopPct",
  "maxHoldingMinutes",
  "dailyLossLimitPct",
  "trendEmaBars",
  "btcRegimeEmaDays",
]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundPct(ratio: number): number {
  return Math.round(clamp01(ratio) * 1000) / 10;
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 1;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** 두 ISO 날짜 구간(양끝 포함)의 겹침률(IoU, 0~1)을 계산한다. */
export function periodOverlapSimilarity(
  aFrom: string,
  aTo: string,
  bFrom: string,
  bTo: string,
): number {
  const aStart = Date.parse(`${aFrom}T00:00:00Z`);
  const aEnd = Date.parse(`${aTo}T00:00:00Z`);
  const bStart = Date.parse(`${bFrom}T00:00:00Z`);
  const bEnd = Date.parse(`${bTo}T00:00:00Z`);
  if (
    !Number.isFinite(aStart) ||
    !Number.isFinite(aEnd) ||
    !Number.isFinite(bStart) ||
    !Number.isFinite(bEnd)
  ) {
    return aFrom === bFrom && aTo === bTo ? 1 : 0;
  }
  const aDays = Math.max(1, Math.round((aEnd - aStart) / DAY_MS) + 1);
  const bDays = Math.max(1, Math.round((bEnd - bStart) / DAY_MS) + 1);
  const interStart = Math.max(aStart, bStart);
  const interEnd = Math.min(aEnd, bEnd);
  const intersection =
    interStart > interEnd ? 0 : Math.round((interEnd - interStart) / DAY_MS) + 1;
  const union = aDays + bDays - intersection;
  return union > 0 ? clamp01(intersection / union) : 0;
}

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function numericSimilarity(
  a: number | null | undefined,
  b: number | null | undefined,
  observedSpan = 0,
  options?: { logScale?: boolean; zeroMeansDisabled?: boolean },
): number {
  const aMissing = a == null || !Number.isFinite(a);
  const bMissing = b == null || !Number.isFinite(b);
  if (aMissing && bMissing) return 1;
  if (aMissing || bMissing) return 0;

  if (options?.zeroMeansDisabled) {
    if (a === 0 && b === 0) return 1;
    if (a === 0 || b === 0) return 0;
  }

  if (a === b) return 1;

  if (options?.logScale) {
    const la = Math.log10(Math.max(1, a));
    const lb = Math.log10(Math.max(1, b));
    const span = Math.max(observedSpan, 2);
    return clamp01(1 - Math.abs(la - lb) / span);
  }

  // 표본이 적을 때도 작은 수치 차이가 0점으로 왜곡되지 않도록 기준 크기와 관측 범위를 함께 반영한다.
  const scale = Math.max(observedSpan, Math.max(Math.abs(a), Math.abs(b)), 1);
  return clamp01(1 - Math.abs(a - b) / scale);
}

function compareParameterMaps(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  spans: ReadonlyMap<string, number>,
  zeroDisabledKeys?: ReadonlySet<string>,
): number {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  if (keys.size === 0) return 1;
  const scores: number[] = [];
  for (const key of keys) {
    const va = a[key];
    const vb = b[key];
    if (typeof va === "number" && typeof vb === "number") {
      scores.push(
        numericSimilarity(va, vb, spans.get(key) ?? 0, {
          zeroMeansDisabled: zeroDisabledKeys?.has(key),
        }),
      );
    } else if (va == null && vb == null) {
      scores.push(1);
    } else if (va == null || vb == null) {
      scores.push(0);
    } else if (typeof va === "object" || typeof vb === "object") {
      scores.push(JSON.stringify(va) === JSON.stringify(vb) ? 1 : 0);
    } else {
      scores.push(va === vb ? 1 : 0);
    }
  }
  return average(scores);
}

function collectParamSpans(maps: readonly Record<string, unknown>[]): Map<string, number> {
  const bounds = new Map<string, { min: number; max: number }>();
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const cur = bounds.get(key);
      if (!cur) bounds.set(key, { min: value, max: value });
      else {
        if (value < cur.min) cur.min = value;
        if (value > cur.max) cur.max = value;
      }
    }
  }
  const spans = new Map<string, number>();
  for (const [key, { min, max }] of bounds) {
    spans.set(key, max - min);
  }
  return spans;
}

function combineBreakdown(raw: {
  period: number;
  strategy: number;
  target: number;
  execution: number;
}): { similarityPct: number; breakdown: SimilarityBreakdown } {
  const weighted =
    raw.period * SIMILARITY_WEIGHTS.period +
    raw.strategy * SIMILARITY_WEIGHTS.strategy +
    raw.target * SIMILARITY_WEIGHTS.target +
    raw.execution * SIMILARITY_WEIGHTS.execution;
  return {
    similarityPct: roundPct(weighted),
    breakdown: {
      period: roundPct(raw.period),
      strategy: roundPct(raw.strategy),
      target: roundPct(raw.target),
      execution: roundPct(raw.execution),
    },
  };
}

function compareUniverseStages(
  aStages: BacktestRequest["universeRule"]["stages"],
  bStages: BacktestRequest["universeRule"]["stages"],
): number {
  const maxLen = Math.max(aStages.length, bStages.length);
  if (maxLen === 0) return 1;
  const scores: number[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    const sa = aStages[i];
    const sb = bStages[i];
    if (!sa || !sb) {
      scores.push(0);
      continue;
    }
    const parts = [
      sa.criterion === sb.criterion ? 1 : 0,
      sa.direction === sb.direction ? 1 : 0,
      numericSimilarity(sa.limit, sb.limit, 0),
    ];
    if (sa.criterion === "DECLINE" && sb.criterion === "DECLINE") {
      parts.push(
        numericSimilarity(
          sa.lookbackTradingDays ?? 20,
          sb.lookbackTradingDays ?? 20,
          0,
        ),
      );
    }
    scores.push(average(parts));
  }
  return average(scores);
}

export type DailySimilarityRequest = Omit<BacktestRequest, "timeframe"> & {
  timeframe?: string;
};

/** 동일 전략 일봉 백테스트 후보들 중 기준 요청과 유사도가 높은 상위 항목을 계산한다. */
export function rankSimilarDailyBacktests(
  anchor: { id: string; request: DailySimilarityRequest },
  candidates: ReadonlyArray<{
    id: string;
    request: DailySimilarityRequest;
    createdAtMs: number;
  }>,
  limit = 4,
): SimilarBacktestItem[] {
  const spans = collectParamSpans([
    anchor.request.parameters,
    ...candidates.map((c) => c.request.parameters),
  ]);

  const scored = candidates
    .filter((c) => c.id !== anchor.id)
    .map((candidate) => {
      const a = anchor.request;
      const b = candidate.request;

      const period = periodOverlapSimilarity(
        a.period.from,
        a.period.to,
        b.period.from,
        b.period.to,
      );
      const strategy = compareParameterMaps(a.parameters, b.parameters, spans);

      const rebalanceScore =
        a.universeRule.rebalanceInterval.unit ===
        b.universeRule.rebalanceInterval.unit
          ? 0.6 +
            0.4 *
              numericSimilarity(
                a.universeRule.rebalanceInterval.value,
                b.universeRule.rebalanceInterval.value,
              )
          : 0;
      const target = average([
        jaccardSimilarity(a.universeRule.markets, b.universeRule.markets),
        compareUniverseStages(a.universeRule.stages, b.universeRule.stages),
        rebalanceScore,
        (a.timeframe ?? "1d") === (b.timeframe ?? "1d") ? 1 : 0,
      ]);

      const execution = average([
        numericSimilarity(a.capital.initialCash, b.capital.initialCash, 2, {
          logScale: true,
        }),
        a.execution.commissionProfileId === b.execution.commissionProfileId
          ? 1
          : 0,
        a.execution.slippageProfileId === b.execution.slippageProfileId ? 1 : 0,
        numericSimilarity(a.risk.maxPositions, b.risk.maxPositions),
        numericSimilarity(
          a.risk.maxPositionWeightPercent ?? null,
          b.risk.maxPositionWeightPercent ?? null,
        ),
      ]);

      const combined = combineBreakdown({ period, strategy, target, execution });
      return {
        id: candidate.id,
        createdAtMs: candidate.createdAtMs,
        ...combined,
      };
    });

  scored.sort(
    (a, b) =>
      b.similarityPct - a.similarityPct ||
      b.createdAtMs - a.createdAtMs ||
      a.id.localeCompare(b.id),
  );

  return scored
    .slice(0, Math.max(0, limit))
    .map(({ id, similarityPct, breakdown }) => ({
      id,
      similarityPct,
      breakdown,
    }));
}

/** 동일 전략 코인 백테스트 후보들 중 기준 요청과 유사도가 높은 상위 항목을 계산한다. */
export function rankSimilarCryptoBacktests(
  anchor: { id: string; request: CryptoBacktestRequest },
  candidates: ReadonlyArray<{
    id: string;
    request: CryptoBacktestRequest;
    createdAtMs: number;
  }>,
  limit = 4,
): SimilarBacktestItem[] {
  const spans = collectParamSpans([
    anchor.request.parameters as Record<string, unknown>,
    ...candidates.map((c) => c.request.parameters as Record<string, unknown>),
  ]);

  const scored = candidates
    .filter((c) => c.id !== anchor.id)
    .map((candidate) => {
      const a = anchor.request;
      const b = candidate.request;

      const period = periodOverlapSimilarity(
        a.startDate,
        a.endDate,
        b.startDate,
        b.endDate,
      );
      const strategy = compareParameterMaps(
        a.parameters as Record<string, unknown>,
        b.parameters as Record<string, unknown>,
        spans,
        CRYPTO_ZERO_DISABLED_KEYS,
      );

      const target = average([
        a.mode === b.mode ? 1 : 0,
        jaccardSimilarity(cryptoRequestMarkets(a), cryptoRequestMarkets(b)),
        a.timeframe === b.timeframe ? 1 : 0,
      ]);

      const execParts = [
        numericSimilarity(a.initialCash, b.initialCash, 2, { logScale: true }),
        numericSimilarity(a.execution.feeBps, b.execution.feeBps),
        numericSimilarity(a.execution.slippageBps, b.execution.slippageBps),
        numericSimilarity(
          a.execution.maxParticipationPct,
          b.execution.maxParticipationPct,
        ),
      ];
      if (a.mode === "PORTFOLIO" || b.mode === "PORTFOLIO") {
        execParts.push(
          numericSimilarity(a.maxPositions ?? null, b.maxPositions ?? null),
          numericSimilarity(
            a.maxPositionWeightPct ?? null,
            b.maxPositionWeightPct ?? null,
          ),
        );
      }
      const execution = average(execParts);

      const combined = combineBreakdown({ period, strategy, target, execution });
      return {
        id: candidate.id,
        createdAtMs: candidate.createdAtMs,
        ...combined,
      };
    });

  scored.sort(
    (a, b) =>
      b.similarityPct - a.similarityPct ||
      b.createdAtMs - a.createdAtMs ||
      a.id.localeCompare(b.id),
  );

  return scored
    .slice(0, Math.max(0, limit))
    .map(({ id, similarityPct, breakdown }) => ({
      id,
      similarityPct,
      breakdown,
    }));
}
