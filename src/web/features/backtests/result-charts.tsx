import { useMemo } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { formatDate, formatKrw, formatSignedPct } from "@/lib/format";
import { chartTooltipProps } from "@/components/chart-tooltip";
import type { SeriesPoint } from "./types";
import { type BenchmarkComparison, type BenchmarkId } from "../../../shared/schemas/benchmark.js";

const GAIN = "var(--gain)";
const LOSS = "var(--loss)";
const GRID = "var(--border)";
const INK = "var(--muted-foreground)";
const AXIS_TICK = { fontSize: 11, fill: INK } as const;

function compactKrw(value: number): string {
  if (Math.abs(value) >= 1e8) return `${(value / 1e8).toFixed(1)}억`;
  if (Math.abs(value) >= 1e4) return `${(value / 1e4).toFixed(0)}만`;
  return String(Math.round(value));
}

/** 자산 곡선 — 단일 시리즈 라인 (범례 불필요, 제목이 시리즈를 명명) */
export function EquityChart({
  points,
  summary,
  formatTimestamp = formatDate,
  formatTick = (ts: number) => formatDate(ts).slice(2),
}: {
  points: SeriesPoint[];
  summary: string;
  formatTimestamp?: (ts: number) => string;
  formatTick?: (ts: number) => string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">자산 곡선</CardTitle>
        <CardDescription>{summary}</CardDescription>
      </CardHeader>
      <CardContent>
        <div
          className="h-60 w-full"
          role="img"
          aria-label={`자산 곡선 차트. ${summary}`}
        >
          <ResponsiveContainer>
            <LineChart
              data={points}
              margin={{ top: 4, right: 8, bottom: 0, left: 4 }}
            >
              <CartesianGrid
                stroke={GRID}
                strokeDasharray="2 4"
                vertical={false}
              />
              <XAxis
                dataKey="tsMs"
                type="number"
                scale="time"
                domain={["dataMin", "dataMax"]}
                tickFormatter={formatTick}
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={{ stroke: GRID }}
                minTickGap={48}
              />
              <YAxis
                tickFormatter={compactKrw}
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={false}
                width={52}
                domain={["auto", "auto"]}
              />
              <Tooltip
                {...chartTooltipProps}
                labelFormatter={(ts) => formatTimestamp(Number(ts))}
                formatter={(value) => [formatKrw(Number(value)), "평가금액"]}
              />
              <Line
                type="monotone"
                dataKey="value"
                stroke="var(--primary)"
                strokeWidth={2}
                dot={false}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}

export type BenchmarkComparisonMode = "daily" | "intraday" | "crypto";

export interface BenchmarkComparisonRow {
  tsMs: number;
  [key: string]: number | undefined;
}

const KST_OFFSET_MS = 9 * 3_600_000;
const COMPARISON_MAX_POINTS = 1_000;

/**
 * 백테스트 모드별 타임스탬프를 비교 차트용 UTC 자정(YYYY-MM-DDT00:00:00Z)으로 정규화한다.
 * - daily: 일봉 기준 UTC 자정 그대로 사용
 * - intraday: KRX 장중 시각이므로 KST 날짜 기준
 * - crypto: bar.endMs(배타적 종료 시각)이므로 1ms 이전 시각의 UTC 날짜 기준
 */
function toComparisonDayTsMs(tsMs: number, mode: BenchmarkComparisonMode): number {
  const adjusted =
    mode === "intraday"
      ? tsMs + KST_OFFSET_MS
      : mode === "crypto"
        ? tsMs - 1
        : tsMs;
  const date = new Date(adjusted).toISOString().slice(0, 10);
  return Date.parse(`${date}T00:00:00Z`);
}

/**
 * 정렬된 일별 포인트 목록에서 각 대상 날짜(tsMs)의 값을 채운다.
 * - 해당 날짜에 실제 포인트가 있으면 그대로 사용한다.
 * - 두 실제 포인트 사이의 빈 날짜(휴장·주말 등)는 차트 선이 지나가는 선형 보간 값으로 채워
 *   그래프가 가리키는 위치와 툴팁 수치가 일치하도록 한다.
 * - 첫 포인트 이전이나 마지막 포인트 이후(선이 그려지지 않는 구간)는 비워 둔다.
 */
function fillInterpolated(
  rows: BenchmarkComparisonRow[],
  key: string,
  points: ReadonlyArray<{ dayTsMs: number; value: number }>,
): void {
  let cursor = -1;
  for (const row of rows) {
    while (cursor + 1 < points.length && points[cursor + 1]!.dayTsMs <= row.tsMs) {
      cursor += 1;
    }
    if (cursor < 0) continue;
    const prev = points[cursor]!;
    if (prev.dayTsMs === row.tsMs) {
      row[key] = prev.value;
      continue;
    }
    const next = points[cursor + 1];
    if (!next) continue;
    const ratio = (row.tsMs - prev.dayTsMs) / (next.dayTsMs - prev.dayTsMs);
    row[key] = prev.value + (next.value - prev.value) * ratio;
  }
}

/**
 * 전략과 벤치마크를 공통 일자 축으로 병합한다.
 * 같은 날짜에 여러 전략 포인트가 있으면(분봉·코인) 마지막 시점의 평가액을 일별 종가로 사용한다.
 * 두 거래일 사이의 휴장·주말 구간은 선형 보간해 그래프 선과 툴팁 수치를 일치시킨다.
 * 전략이 서버에서 이미 다운샘플링된 장기 일봉 백테스트에서는 전략에 포함된 날짜를 공통 축으로 삼아
 * LTTB로 빠진 날짜에 불필요한 행이 늘어나지 않도록 한다.
 */
export function buildBenchmarkComparisonSeries(
  strategy: readonly SeriesPoint[],
  comparisons: readonly BenchmarkComparison[],
  initialCash: number,
  options?: {
    mode?: BenchmarkComparisonMode;
    strategyDownsampled?: boolean;
    maxPoints?: number;
  },
): BenchmarkComparisonRow[] {
  const mode = options?.mode ?? "daily";
  const strategyDownsampled = options?.strategyDownsampled ?? false;
  const maxPoints = options?.maxPoints ?? COMPARISON_MAX_POINTS;

  const strategyByDay = new Map<number, { tsMs: number; value: number }>();
  for (const point of strategy) {
    if (!Number.isFinite(point.tsMs) || !Number.isFinite(point.value)) continue;
    const dayTsMs = toComparisonDayTsMs(point.tsMs, mode);
    if (!Number.isFinite(dayTsMs)) continue;
    const prev = strategyByDay.get(dayTsMs);
    if (!prev || point.tsMs >= prev.tsMs) {
      strategyByDay.set(dayTsMs, {
        tsMs: point.tsMs,
        value: (point.value / initialCash - 1) * 100,
      });
    }
  }

  const strategyEntries = [...strategyByDay.entries()]
    .map(([dayTsMs, entry]) => ({ dayTsMs, value: entry.value }))
    .sort((a, b) => a.dayTsMs - b.dayTsMs);

  const timeline = new Set<number>(strategyEntries.map((entry) => entry.dayTsMs));
  const comparisonSeries = comparisons.map((comparison) => {
    const byDay = new Map<number, number>();
    for (const point of comparison.points) {
      if (!Number.isFinite(point.tsMs) || !Number.isFinite(point.value)) continue;
      const dayTsMs = toComparisonDayTsMs(point.tsMs, "daily");
      if (!Number.isFinite(dayTsMs)) continue;
      byDay.set(dayTsMs, point.value);
      if (!strategyDownsampled) timeline.add(dayTsMs);
    }
    const entries = [...byDay.entries()]
      .map(([dayTsMs, value]) => ({ dayTsMs, value }))
      .sort((a, b) => a.dayTsMs - b.dayTsMs);
    return { benchmarkId: comparison.benchmarkId, entries };
  });

  const sorted: BenchmarkComparisonRow[] = [...timeline]
    .sort((a, b) => a - b)
    .map((tsMs) => ({ tsMs }));

  fillInterpolated(sorted, "strategy", strategyEntries);
  for (const series of comparisonSeries) {
    fillInterpolated(sorted, series.benchmarkId, series.entries);
  }

  if (sorted.length <= maxPoints || maxPoints < 2) return sorted;

  // 행 단위로 균등 샘플링해 같은 날짜의 모든 시리즈가 항상 함께 유지되도록 한다.
  const sampled: BenchmarkComparisonRow[] = [];
  const lastIndex = sorted.length - 1;
  const step = lastIndex / (maxPoints - 1);
  let prevIndex = -1;
  for (let i = 0; i < maxPoints; i += 1) {
    const index = i === maxPoints - 1 ? lastIndex : Math.round(i * step);
    if (index !== prevIndex) {
      sampled.push(sorted[index]!);
      prevIndex = index;
    }
  }
  return sampled;
}

export function BenchmarkComparisonChart({
  strategy,
  comparisons,
  initialCash,
  mode = "daily",
  strategyDownsampled = false,
}: {
  strategy: SeriesPoint[];
  comparisons: BenchmarkComparison[];
  initialCash: number;
  mode?: BenchmarkComparisonMode;
  strategyDownsampled?: boolean;
}) {
  const data = useMemo(
    () =>
      buildBenchmarkComparisonSeries(strategy, comparisons, initialCash, {
        mode,
        strategyDownsampled,
      }),
    [strategy, comparisons, initialCash, mode, strategyDownsampled],
  );
  const colors: Record<BenchmarkId, string> = {
    KOSPI: "#2563eb",
    KOSDAQ: "#d97706",
    SP500: "#7c3aed",
    NASDAQCOM: "#0891b2",
    NASDAQ100: "#db2777",
    DJIA: "#4d7c0f",
    BTC: "#f97316",
    ETH: "#6366f1",
  };
  return (
    <div className="h-60 w-full" role="img" aria-label="전략과 선택한 벤치마크 수익률 비교 차트">
      <ResponsiveContainer>
        <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 4 }}>
          <CartesianGrid stroke={GRID} strokeDasharray="2 4" vertical={false} />
          <XAxis dataKey="tsMs" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={(ts: number) => formatDate(ts).slice(2)} tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: GRID }} minTickGap={48} />
          <YAxis tickFormatter={(value: number) => `${value}%`} tick={AXIS_TICK} tickLine={false} axisLine={false} width={50} domain={["auto", "auto"]} />
          <Tooltip
            {...chartTooltipProps}
            separator=": "
            labelFormatter={(ts) => formatDate(Number(ts))}
            itemSorter={(item) => typeof item.value === "number" && Number.isFinite(item.value) ? -item.value : Infinity}
            formatter={(value, name) => [`${Number(value).toFixed(2)}%`, String(name)]}
          />
          <Legend />
          <Line type="monotone" dataKey="strategy" name="전략" stroke="var(--primary)" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
          {comparisons.map((comparison) => <Line key={comparison.benchmarkId} type="monotone" dataKey={comparison.benchmarkId} name={comparison.name} stroke={colors[comparison.benchmarkId]} strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />)}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Drawdown — 손실 극성이므로 loss 색 단일 영역 */
export function DrawdownChart({
  points,
  summary,
}: {
  points: SeriesPoint[];
  summary: string;
}) {
  const percentPoints = points.map((p) => ({
    tsMs: p.tsMs,
    value: p.value * 100,
  }));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Drawdown</CardTitle>
        <CardDescription>{summary}</CardDescription>
      </CardHeader>
      <CardContent>
        <div
          className="h-52 w-full"
          role="img"
          aria-label={`낙폭 차트. ${summary}`}
        >
          <ResponsiveContainer>
            <AreaChart
              data={percentPoints}
              margin={{ top: 4, right: 8, bottom: 0, left: 4 }}
            >
              <CartesianGrid
                stroke={GRID}
                strokeDasharray="2 4"
                vertical={false}
              />
              <XAxis
                dataKey="tsMs"
                type="number"
                scale="time"
                domain={["dataMin", "dataMax"]}
                tickFormatter={(ts: number) => formatDate(ts).slice(2)}
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={{ stroke: GRID }}
                minTickGap={48}
              />
              <YAxis
                tickFormatter={(v: number) => `${v.toFixed(0)}%`}
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={false}
                width={44}
              />
              <Tooltip
                {...chartTooltipProps}
                labelFormatter={(ts) => formatDate(Number(ts))}
                formatter={(value) => [`${Number(value).toFixed(2)}%`, "낙폭"]}
              />
              <Area
                type="monotone"
                dataKey="value"
                stroke={LOSS}
                strokeWidth={2}
                fill={LOSS}
                fillOpacity={0.15}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}

/** 월별 수익률 — 극성(+/-) bar. 색 + 부호 텍스트 병행 (스펙 §17) */
export function MonthlyReturnsChart({
  monthly,
}: {
  monthly: Array<{ year: number; month: number; returnPct: number }>;
}) {
  const data = monthly.map((m) => ({
    label: `${String(m.year).slice(2)}.${String(m.month).padStart(2, "0")}`,
    returnPct: m.returnPct,
  }));
  const best = monthly.reduce(
    (a, b) => (b.returnPct > a ? b.returnPct : a),
    -Infinity,
  );
  const worst = monthly.reduce(
    (a, b) => (b.returnPct < a ? b.returnPct : a),
    Infinity,
  );
  const summary =
    monthly.length > 0
      ? `최고 ${formatSignedPct(best)} · 최저 ${formatSignedPct(worst)} (빨강 +수익 / 파랑 -손실)`
      : "데이터 없음";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">월별 수익률</CardTitle>
        <CardDescription>{summary}</CardDescription>
      </CardHeader>
      <CardContent>
        <div
          className="h-52 w-full"
          role="img"
          aria-label={`월별 수익률 차트. ${summary}`}
        >
          <ResponsiveContainer>
            <BarChart
              data={data}
              margin={{ top: 4, right: 8, bottom: 0, left: 4 }}
              barCategoryGap="25%"
            >
              <CartesianGrid
                stroke={GRID}
                strokeDasharray="2 4"
                vertical={false}
              />
              <XAxis
                dataKey="label"
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={{ stroke: GRID }}
                minTickGap={24}
              />
              <YAxis
                tickFormatter={(v: number) => `${v.toFixed(0)}%`}
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={false}
                width={44}
              />
              <Tooltip
                {...chartTooltipProps}
                formatter={(value) => [
                  formatSignedPct(Number(value)),
                  "수익률",
                ]}
                cursor={{ fill: "var(--muted)", opacity: 0.4 }}
              />
              <Bar
                dataKey="returnPct"
                radius={[4, 4, 0, 0]}
                isAnimationActive={false}
              >
                {data.map((entry) => (
                  <Cell
                    key={entry.label}
                    fill={entry.returnPct >= 0 ? GAIN : LOSS}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}
