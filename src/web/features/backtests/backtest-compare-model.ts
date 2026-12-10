import type { CryptoRunDetail } from "@shared/crypto";
import { CRYPTO_RISK_FIELDS, getCryptoStrategy } from "@shared/crypto-strategies";
import type { IntradayRun } from "@shared/schemas/intraday";
import { getIntradayStrategy, INTRADAY_TRADE_CONTROL_FIELDS } from "@shared/schemas/intraday-strategies";
import {
  formatKrw,
  formatNumber,
  formatSignedPct,
  pnlClass,
  sharpeClass,
  timeframeLabel,
} from "@/lib/format";
import type { BacktestDetail } from "./api";
import { historyPeriod } from "./history-controls";
import { resolveJobTimeframe } from "./job-timeframe";
import { formatUniverseRuleSummary } from "./universe-summary";

export type CompareMode = "daily" | "intraday" | "crypto";

export interface CompareColumn {
  id: string;
  href: string;
  period: string;
  createdAtMs: number;
  strategyId: string;
}

export interface CompareSettingRow {
  key: string;
  label: string;
  values: string[];
  different: boolean;
}

export interface CompareMetricCell {
  text: string;
  className?: string;
}

export interface CompareMetricRow {
  key: string;
  label: string;
  cells: CompareMetricCell[];
}

export interface CompareTableModel {
  strategyId: string;
  columns: CompareColumn[];
  diffRows: CompareSettingRow[];
  metricRows: CompareMetricRow[];
  sameRows: CompareSettingRow[];
}

/** 모드별 비교 페이지 경로를 만든다. */
export function comparePath(mode: CompareMode, ids: readonly string[]): string {
  const base =
    mode === "intraday"
      ? "/backtests/intraday/compare"
      : mode === "crypto"
        ? "/backtests/crypto/compare"
        : "/backtests/compare";
  const params = new URLSearchParams({ ids: ids.join(",") });
  return `${base}?${params}`;
}

/** 모드별 목록 페이지 경로를 반환한다. */
export function compareListPath(mode: CompareMode): string {
  if (mode === "intraday") return "/backtests/intraday";
  if (mode === "crypto") return "/backtests/crypto";
  return "/backtests";
}

/** 쿼리스트링의 `ids`를 순서를 보존하며 중복 제거해 파싱한다. */
export function parseCompareIds(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

interface SettingDraft {
  key: string;
  label: string;
  rawValues: unknown[];
  displayValues: string[];
}

function normalizeRawValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return `${typeof value}:${String(value)}`;
  }
  return JSON.stringify(value);
}

/** 설정 행들을 값 차이 여부로 분류해 차이가 있는 행을 상단 그룹으로 분리한다. */
function partitionSettingRows(drafts: readonly SettingDraft[]): {
  diffRows: CompareSettingRow[];
  sameRows: CompareSettingRow[];
} {
  const diffRows: CompareSettingRow[] = [];
  const sameRows: CompareSettingRow[] = [];
  for (const draft of drafts) {
    const distinctRaw = new Set(draft.rawValues.map(normalizeRawValue));
    const distinctDisplay = new Set(draft.displayValues);
    const different = distinctRaw.size > 1 || distinctDisplay.size > 1;
    const row: CompareSettingRow = {
      key: draft.key,
      label: draft.label,
      values: draft.displayValues,
      different,
    };
    if (different) diffRows.push(row);
    else sameRows.push(row);
  }
  return { diffRows, sameRows };
}

function formatNumberKo(value: number): string {
  return value.toLocaleString("ko-KR", { maximumSignificantDigits: 15 });
}

function formatRateBps(bps: number): string {
  return `${formatNumberKo(bps / 100)}% (${bps}bp)`;
}

function formatDailyParamValue(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "boolean") return value ? "사용" : "사용 안 함";
  if (typeof value === "number") return formatNumberKo(value);
  return String(value);
}

function collectOrderedKeys(
  preferredOrder: readonly string[],
  maps: readonly Record<string, unknown>[],
): string[] {
  const present = new Set<string>();
  for (const map of maps) {
    for (const key of Object.keys(map)) present.add(key);
  }
  const ordered: string[] = [];
  for (const key of preferredOrder) {
    if (present.has(key)) {
      ordered.push(key);
      present.delete(key);
    }
  }
  for (const key of present) ordered.push(key);
  return ordered;
}

/** 일봉 백테스트 상세 목록으로 단일 비교 표 모델을 구성한다. */
export function buildDailyCompareModel(
  details: readonly BacktestDetail[],
  options: { schema?: Record<string, unknown>; supportsRandomSeed?: boolean } = {},
): CompareTableModel {
  const strategyId = details[0]?.job.strategyId ?? "";
  const columns: CompareColumn[] = details.map(({ job }) => ({
    id: job.id,
    href: `/backtests/${encodeURIComponent(job.id)}`,
    period: historyPeriod(job.request.period.from, job.request.period.to),
    createdAtMs: job.createdAtMs,
    strategyId: job.strategyId,
  }));

  const schemaProps = (options.schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const paramKeys = collectOrderedKeys(
    Object.keys(schemaProps),
    details.map((item) => item.job.request.parameters),
  );

  const drafts: SettingDraft[] = [];
  for (const key of paramKeys) {
    const title = typeof schemaProps[key]?.title === "string" ? (schemaProps[key].title as string) : key;
    const rawValues = details.map((item) => item.job.request.parameters[key]);
    drafts.push({
      key: `param:${key}`,
      label: title,
      rawValues,
      displayValues: rawValues.map(formatDailyParamValue),
    });
  }

  drafts.push(
    {
      key: "period",
      label: "기간",
      rawValues: details.map((item) => `${item.job.request.period.from}~${item.job.request.period.to}`),
      displayValues: details.map((item) => historyPeriod(item.job.request.period.from, item.job.request.period.to)),
    },
    {
      key: "universeRule",
      label: "유니버스",
      rawValues: details.map((item) => item.job.request.universeRule),
      displayValues: details.map((item) => formatUniverseRuleSummary(item.job.request.universeRule)),
    },
    {
      key: "timeframe",
      label: "봉 주기",
      rawValues: details.map((item) => resolveJobTimeframe(item.job)),
      displayValues: details.map((item) => {
        const tf = resolveJobTimeframe(item.job);
        return tf ? timeframeLabel(tf) : "—";
      }),
    },
    {
      key: "initialCash",
      label: "초기 자본",
      rawValues: details.map((item) => item.job.request.capital.initialCash),
      displayValues: details.map((item) => formatKrw(item.job.request.capital.initialCash)),
    },
    {
      key: "maxPositions",
      label: "최대 동시 보유",
      rawValues: details.map((item) => item.job.request.risk?.maxPositions ?? null),
      displayValues: details.map((item) =>
        item.job.request.risk?.maxPositions == null ? "—" : `${item.job.request.risk.maxPositions}`,
      ),
    },
    {
      key: "maxPositionWeightPercent",
      label: "종목별 최대 비중",
      rawValues: details.map((item) => item.job.request.risk?.maxPositionWeightPercent ?? null),
      displayValues: details.map((item) =>
        item.job.request.risk?.maxPositionWeightPercent == null
          ? "제한 없음"
          : `${item.job.request.risk.maxPositionWeightPercent}%`,
      ),
    },
    {
      key: "commissionProfile",
      label: "수수료 모델",
      rawValues: details.map((item) => item.run?.feeModelVersion ?? item.job.request.execution.commissionProfileId),
      displayValues: details.map((item) => item.run?.feeModelVersion ?? item.job.request.execution.commissionProfileId),
    },
    {
      key: "slippageProfile",
      label: "슬리피지 모델",
      rawValues: details.map((item) => item.run?.slippageModelVersion ?? item.job.request.execution.slippageProfileId),
      displayValues: details.map(
        (item) => item.run?.slippageModelVersion ?? item.job.request.execution.slippageProfileId,
      ),
    },
    {
      key: "strategyVersion",
      label: "전략 버전",
      rawValues: details.map((item) => item.run?.strategyVersion ?? null),
      displayValues: details.map((item) => (item.run?.strategyVersion ? `v${item.run.strategyVersion}` : "—")),
    },
  );

  const seedValues = details.map((item) => item.run?.randomSeed ?? item.job.request.randomSeed);
  if (options.supportsRandomSeed || new Set(seedValues).size > 1) {
    drafts.push({
      key: "randomSeed",
      label: "난수 시드",
      rawValues: seedValues,
      displayValues: seedValues.map(String),
    });
  }

  const { diffRows, sameRows } = partitionSettingRows(drafts);

  const metricRows: CompareMetricRow[] = [
    {
      key: "returnPct",
      label: "수익률",
      cells: details.map((item) => ({
        text: formatSignedPct(item.metrics?.totalReturnPct),
        className: `font-semibold ${pnlClass(item.metrics?.totalReturnPct)}`,
      })),
    },
    {
      key: "cagrPct",
      label: "CAGR",
      cells: details.map((item) => ({
        text: formatSignedPct(item.metrics?.cagrPct),
        className: pnlClass(item.metrics?.cagrPct),
      })),
    },
    {
      key: "mddPct",
      label: "MDD",
      cells: details.map((item) => ({
        text: formatSignedPct(item.metrics?.maxDrawdownPct),
        className: pnlClass(item.metrics?.maxDrawdownPct),
      })),
    },
    {
      key: "sharpe",
      label: "Sharpe",
      cells: details.map((item) => ({
        text: formatNumber(item.metrics?.sharpe),
        className: sharpeClass(item.metrics?.sharpe),
      })),
    },
    {
      key: "winRate",
      label: "승률",
      cells: details.map((item) => ({
        text: item.metrics?.winRate == null ? "—" : `${item.metrics.winRate.toFixed(1)}%`,
      })),
    },
    {
      key: "tradeCount",
      label: "매도 체결",
      cells: details.map((item) => ({
        text: item.metrics ? `${item.metrics.tradeCount}건` : "—",
      })),
    },
  ];

  return { strategyId, columns, diffRows, metricRows, sameRows };
}

function formatIntradayParam(
  key: string,
  value: unknown,
  fields: readonly { key: string; label: string }[],
): { label: string; text: string } {
  const num = typeof value === "number" ? value : null;
  if (key === "allocationPct") return { label: "매수 비중", text: num == null ? "—" : `${formatNumberKo(num)}%` };
  if (key === "stopLossPct") return { label: "손절 기준", text: num == null ? "—" : `-${formatNumberKo(num)}%` };
  if (key === "takeProfitPct") return { label: "익절 기준", text: num == null ? "—" : `+${formatNumberKo(num)}%` };
  if (key === "breakoutBps") return { label: "돌파 여유", text: num == null ? "—" : formatRateBps(num) };
  const field = fields.find((candidate) => candidate.key === key);
  const label = field?.label.replace(/ \((분|봉|배|회)\)$/, "") ?? key;
  const unit =
    field?.label.match(/\((분|봉|배|회)\)$/)?.[1] ??
    (key === "fast" || key === "slow" ? "봉" : key === "bandStdDev" ? "배" : "");
  return { label, text: num == null ? "—" : `${formatNumberKo(num)}${unit}` };
}

/** 분봉 백테스트 상세 목록으로 단일 비교 표 모델을 구성한다. */
export function buildIntradayCompareModel(
  runs: readonly IntradayRun[],
  options: { stockNameOf?: (symbol: string) => string | null } = {},
): CompareTableModel {
  const strategyId = runs[0]?.request.strategyId ?? "";
  const strategy = runs[0] ? getIntradayStrategy(runs[0].request.strategyId) : null;
  const fields = strategy ? [...strategy.fields, ...INTRADAY_TRADE_CONTROL_FIELDS] : [...INTRADAY_TRADE_CONTROL_FIELDS];
  const columns: CompareColumn[] = runs.map((run) => ({
    id: run.id,
    href: `/backtests/intraday/${encodeURIComponent(run.id)}`,
    period: historyPeriod(run.request.period.from, run.request.period.to),
    createdAtMs: run.createdAtMs,
    strategyId: run.request.strategyId,
  }));

  const preferredOrder = [
    ...(strategy ? strategy.fields.map((f) => f.key) : []),
    "allocationPct",
    "stopLossPct",
    "takeProfitPct",
    ...INTRADAY_TRADE_CONTROL_FIELDS.map((f) => f.key),
  ];
  const paramKeys = collectOrderedKeys(
    preferredOrder,
    runs.map((run) => run.request.parameters as Record<string, unknown>),
  );

  const drafts: SettingDraft[] = [];
  for (const key of paramKeys) {
    const rawValues = runs.map((run) => (run.request.parameters as Record<string, unknown>)[key]);
    const formatted = rawValues.map((val) => formatIntradayParam(key, val, fields));
    drafts.push({
      key: `param:${key}`,
      label: formatted[0]?.label ?? key,
      rawValues,
      displayValues: formatted.map((entry) => entry.text),
    });
  }

  drafts.push(
    {
      key: "period",
      label: "기간",
      rawValues: runs.map((run) => `${run.request.period.from}~${run.request.period.to}`),
      displayValues: runs.map((run) => historyPeriod(run.request.period.from, run.request.period.to)),
    },
    {
      key: "symbol",
      label: "종목",
      rawValues: runs.map((run) => run.request.symbol),
      displayValues: runs.map((run) => {
        const name = options.stockNameOf?.(run.request.symbol);
        return name ? `${name} (${run.request.symbol})` : run.request.symbol;
      }),
    },
    {
      key: "timeframe",
      label: "봉 주기",
      rawValues: runs.map((run) => run.request.timeframe),
      displayValues: runs.map((run) => timeframeLabel(run.request.timeframe)),
    },
    {
      key: "initialCash",
      label: "초기 자금",
      rawValues: runs.map((run) => run.request.initialCash),
      displayValues: runs.map((run) => formatKrw(run.request.initialCash)),
    },
    {
      key: "commissionBps",
      label: "수수료",
      rawValues: runs.map((run) => run.request.execution.commissionBps),
      displayValues: runs.map((run) => formatRateBps(run.request.execution.commissionBps)),
    },
    {
      key: "taxBps",
      label: "세금",
      rawValues: runs.map((run) => run.request.execution.taxBps),
      displayValues: runs.map((run) => formatRateBps(run.request.execution.taxBps)),
    },
    {
      key: "slippageBps",
      label: "슬리피지",
      rawValues: runs.map((run) => run.request.execution.slippageBps),
      displayValues: runs.map((run) => formatRateBps(run.request.execution.slippageBps)),
    },
    {
      key: "latencyMs",
      label: "체결 대기",
      rawValues: runs.map((run) => run.request.execution.latencyMs),
      displayValues: runs.map((run) => `${formatNumberKo(run.request.execution.latencyMs / 1000)}초`),
    },
    {
      key: "orderExpiryMinutes",
      label: "주문 유효",
      rawValues: runs.map((run) => run.request.execution.orderExpiryMinutes),
      displayValues: runs.map((run) => `${formatNumberKo(run.request.execution.orderExpiryMinutes)}분`),
    },
    {
      key: "maxParticipationPct",
      label: "거래량 한도",
      rawValues: runs.map((run) => run.request.execution.maxParticipationPct),
      displayValues: runs.map((run) => `${formatNumberKo(run.request.execution.maxParticipationPct)}%`),
    },
    {
      key: "strategyVersion",
      label: "전략 버전",
      rawValues: runs.map((run) => run.result?.strategyVersion ?? null),
      displayValues: runs.map((run) => (run.result?.strategyVersion ? `v${run.result.strategyVersion}` : "—")),
    },
  );

  const { diffRows, sameRows } = partitionSettingRows(drafts);

  const metricRows: CompareMetricRow[] = [
    {
      key: "returnPct",
      label: "수익률",
      cells: runs.map((run) => ({
        text: formatSignedPct(run.result?.metrics.returnPct),
        className: `font-semibold ${pnlClass(run.result?.metrics.returnPct)}`,
      })),
    },
    {
      key: "mddPct",
      label: "MDD",
      cells: runs.map((run) => ({
        text: formatSignedPct(run.result?.metrics.maxDrawdownPct),
        className: pnlClass(run.result?.metrics.maxDrawdownPct),
      })),
    },
    {
      key: "sharpe",
      label: "Sharpe",
      cells: runs.map((run) => ({
        text: formatNumber(run.result?.metrics.sharpe),
        className: sharpeClass(run.result?.metrics.sharpe),
      })),
    },
    {
      key: "completedTrades",
      label: "체결 수",
      cells: runs.map((run) => ({
        text: run.result ? `${run.result.metrics.completedTrades}건` : "—",
      })),
    },
  ];

  return { strategyId, columns, diffRows, metricRows, sameRows };
}

function formatCryptoParam(
  key: string,
  value: unknown,
  fields: readonly { key: string; label: string }[],
): { label: string; text: string } {
  const num = typeof value === "number" ? value : null;
  if (key === "allocationPct") return { label: "매수 비중", text: num == null ? "—" : `${formatNumberKo(num)}%` };
  if (key === "stopLossPct") return { label: "손절 기준", text: num == null ? "—" : `-${formatNumberKo(num)}%` };
  if (key === "takeProfitPct") {
    return { label: "익절 기준", text: num == null ? "—" : num === 0 ? "사용 안 함" : `+${formatNumberKo(num)}%` };
  }
  if (key === "trailingStopPct") {
    return { label: "트레일링 스탑", text: num == null ? "—" : num === 0 ? "사용 안 함" : `-${formatNumberKo(num)}%` };
  }
  if (key === "cooldownMinutes") return { label: "재진입 대기", text: num == null ? "—" : `${formatNumberKo(num)}분` };
  if (key === "maxHoldingMinutes") {
    return { label: "최대 보유", text: num == null ? "—" : num === 0 ? "제한 없음" : `${formatNumberKo(num)}분` };
  }
  if (key === "dailyLossLimitPct") {
    return { label: "일일 손실 한도", text: num == null ? "—" : num === 0 ? "사용 안 함" : `-${formatNumberKo(num)}%` };
  }
  if (key === "breakoutBps") return { label: "돌파 여유", text: num == null ? "—" : formatRateBps(num) };

  const field = fields.find((candidate) => candidate.key === key);
  const label = field?.label.replace(/ \(([^)]+)\)$/, "") ?? key;
  const unitMatch = field?.label.match(/\((분|봉|배|회|%)\)$/);
  if (key === "trendEmaBars" && num === 0) return { label, text: "사용 안 함" };
  if (key === "btcRegimeEmaDays" && num === 0) return { label, text: "사용 안 함" };
  return { label, text: num == null ? "—" : `${formatNumberKo(num)}${unitMatch ? unitMatch[1] : ""}` };
}

/** 코인 백테스트 상세 목록으로 단일 비교 표 모델을 구성한다. */
export function buildCryptoCompareModel(
  runs: readonly CryptoRunDetail[],
  options: { marketNameOf?: (market: string) => string | null } = {},
): CompareTableModel {
  const strategyId = runs[0]?.request.strategyId ?? "";
  const strategy = runs[0] ? getCryptoStrategy(runs[0].request.strategyId) : null;
  const fields = strategy ? [...strategy.fields, ...CRYPTO_RISK_FIELDS] : [...CRYPTO_RISK_FIELDS];
  const columns: CompareColumn[] = runs.map((run) => ({
    id: run.id,
    href: `/backtests/crypto/${encodeURIComponent(run.id)}`,
    period: historyPeriod(run.request.startDate, run.request.endDate),
    createdAtMs: run.createdAtMs,
    strategyId: run.request.strategyId,
  }));

  const paramKeys = collectOrderedKeys(
    fields.map((f) => f.key),
    runs.map((run) => run.request.parameters as Record<string, unknown>),
  );

  const drafts: SettingDraft[] = [];
  for (const key of paramKeys) {
    const rawValues = runs.map((run) => (run.request.parameters as Record<string, unknown>)[key]);
    const formatted = rawValues.map((val) => formatCryptoParam(key, val, fields));
    drafts.push({
      key: `param:${key}`,
      label: formatted[0]?.label ?? key,
      rawValues,
      displayValues: formatted.map((entry) => entry.text),
    });
  }

  drafts.push(
    {
      key: "period",
      label: "기간",
      rawValues: runs.map((run) => `${run.request.startDate}~${run.request.endDate}`),
      displayValues: runs.map((run) => historyPeriod(run.request.startDate, run.request.endDate)),
    },
    {
      key: "market",
      label: "마켓",
      rawValues: runs.map((run) => run.request.market),
      displayValues: runs.map((run) => {
        const name = options.marketNameOf?.(run.request.market);
        return name ? `${name} (${run.request.market})` : run.request.market;
      }),
    },
    {
      key: "timeframe",
      label: "봉 주기",
      rawValues: runs.map((run) => run.request.timeframe),
      displayValues: runs.map((run) => timeframeLabel(run.request.timeframe)),
    },
    {
      key: "initialCash",
      label: "초기 자금",
      rawValues: runs.map((run) => run.request.initialCash),
      displayValues: runs.map((run) => formatKrw(run.request.initialCash)),
    },
    {
      key: "feeBps",
      label: "수수료",
      rawValues: runs.map((run) => run.request.execution.feeBps),
      displayValues: runs.map((run) => formatRateBps(run.request.execution.feeBps)),
    },
    {
      key: "slippageBps",
      label: "슬리피지",
      rawValues: runs.map((run) => run.request.execution.slippageBps),
      displayValues: runs.map((run) => formatRateBps(run.request.execution.slippageBps)),
    },
    {
      key: "maxParticipationPct",
      label: "거래대금 한도",
      rawValues: runs.map((run) => run.request.execution.maxParticipationPct),
      displayValues: runs.map((run) => `${formatNumberKo(run.request.execution.maxParticipationPct)}%`),
    },
    {
      key: "strategyVersion",
      label: "전략 버전",
      rawValues: runs.map((run) => run.strategyVersion),
      displayValues: runs.map((run) => (run.strategyVersion ? `v${run.strategyVersion}` : "—")),
    },
  );

  const { diffRows, sameRows } = partitionSettingRows(drafts);

  const metricRows: CompareMetricRow[] = [
    {
      key: "returnPct",
      label: "수익률",
      cells: runs.map((run) => {
        const value = run.result ? run.result.totalReturn * 100 : null;
        return { text: formatSignedPct(value), className: `font-semibold ${pnlClass(value)}` };
      }),
    },
    {
      key: "mddPct",
      label: "MDD",
      cells: runs.map((run) => {
        const value = run.result ? (run.result.maxDrawdown > 0 ? -run.result.maxDrawdown * 100 : 0) : null;
        return { text: formatSignedPct(value), className: pnlClass(value) };
      }),
    },
    {
      key: "sharpe",
      label: "Sharpe",
      cells: runs.map((run) => ({
        text: formatNumber(run.result?.sharpe),
        className: sharpeClass(run.result?.sharpe),
      })),
    },
    {
      key: "winRate",
      label: "승률",
      cells: runs.map((run) => ({
        text: run.result ? `${(run.result.winRate * 100).toFixed(1)}%` : "—",
      })),
    },
    {
      key: "completedTrades",
      label: "매도 체결",
      cells: runs.map((run) => ({
        text: run.result ? `${run.result.completedTrades}건` : "—",
      })),
    },
  ];

  return { strategyId, columns, diffRows, metricRows, sameRows };
}
