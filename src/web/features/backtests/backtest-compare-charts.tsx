import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";
import { chartTooltipProps } from "@/components/chart-tooltip";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatDate,
  formatDateTime,
  formatNumber,
  formatSignedPct,
  pnlClass,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import type { CompareColumn, CompareMode, CompareTableModel } from "./backtest-compare-model";
import type { SeriesPoint } from "./types";

const COMPARE_COLORS = [
  "var(--foreground)",
  "#2563eb",
  "#ea580c",
  "#16a34a",
  "#9333ea",
] as const;

const GRID = "var(--border)";
const INK = "var(--muted-foreground)";
const AXIS_TICK = { fontSize: 11, fill: INK } as const;
const DAY_MS = 86_400_000;

export interface CompareEquityInput {
  id: string;
  initialCash: number;
  points: readonly SeriesPoint[];
}

function shortDateTime(tsMs: number): string {
  return formatDateTime(tsMs).replace(/^\d{2}/, "");
}

function columnColor(index: number): string {
  return COMPARE_COLORS[index % COMPARE_COLORS.length]!;
}

function columnTag(column: CompareColumn): string {
  if (column.isAnchor) return "기준";
  if (column.similarityPct !== undefined) {
    return `유사 ${Math.round(column.similarityPct)}%`;
  }
  return shortDateTime(column.createdAtMs);
}

interface FlowAxis {
  key: string;
  label: string;
  group: "setting" | "metric";
  topLabel: string;
  bottomLabel: string;
  /** 각 열의 [0..1] 정규화 위치 (0=위, 1=아래). 값이 없으면 null. */
  positions: Array<number | null>;
  displayValues: string[];
}

/** 비교 모델에서 플로우 차트용 설정 축(최대 4개) + 성과 축(3개)을 구성한다. */
function buildFlowAxes(model: CompareTableModel): FlowAxis[] {
  const axes: FlowAxis[] = [];

  for (const row of model.diffRows.slice(0, 4)) {
    const nums = row.rawValues.map((v) =>
      typeof v === "number" && Number.isFinite(v) ? v : null,
    );
    const finiteNums = nums.filter((v): v is number => v !== null);

    if (finiteNums.length === row.rawValues.length && finiteNums.length > 0) {
      const min = Math.min(...finiteNums);
      const max = Math.max(...finiteNums);
      const span = max - min;
      const positions = nums.map((v) => {
        if (v === null) return null;
        if (span === 0) return 0.5;
        return 0.08 + (1 - (v - min) / span) * 0.84;
      });
      const minIdx = finiteNums.indexOf(min);
      const maxIdx = finiteNums.indexOf(max);
      axes.push({
        key: row.key,
        label: row.label,
        group: "setting",
        topLabel: row.values[maxIdx] ?? String(max),
        bottomLabel: row.values[minIdx] ?? String(min),
        positions,
        displayValues: row.values,
      });
    } else {
      const unique = [...new Set(row.values)];
      const positions = row.values.map((val) => {
        const idx = unique.indexOf(val);
        if (unique.length <= 1) return 0.5;
        return 0.12 + (idx / (unique.length - 1)) * 0.76;
      });
      axes.push({
        key: row.key,
        label: row.label,
        group: "setting",
        topLabel: unique[0] ?? "",
        bottomLabel: unique.at(-1) ?? "",
        positions,
        displayValues: row.values,
      });
    }
  }

  const metricSpecs: Array<{
    key: string;
    label: string;
    pick: (c: CompareColumn) => number | null;
    fmt: (v: number | null) => string;
  }> = [
    {
      key: "metric:return",
      label: "누적 수익률",
      pick: (c) => c.metrics.totalReturnPct,
      fmt: (v) => formatSignedPct(v),
    },
    {
      key: "metric:mdd",
      label: "MDD 방어",
      pick: (c) => c.metrics.maxDrawdownPct,
      fmt: (v) => formatSignedPct(v),
    },
    {
      key: "metric:sharpe",
      label: "Sharpe",
      pick: (c) => c.metrics.sharpe,
      fmt: (v) => formatNumber(v),
    },
  ];

  for (const spec of metricSpecs) {
    const raw = model.columns.map(spec.pick);
    const finite = raw.filter((v): v is number => v !== null && Number.isFinite(v));
    if (finite.length === 0) continue;
    const min = Math.min(...finite);
    const max = Math.max(...finite);
    const span = max - min;
    axes.push({
      key: spec.key,
      label: spec.label,
      group: "metric",
      topLabel: spec.fmt(max),
      bottomLabel: spec.fmt(min),
      positions: raw.map((v) => {
        if (v === null || !Number.isFinite(v)) return null;
        if (span === 0) return 0.5;
        return 0.08 + (1 - (v - min) / span) * 0.84;
      }),
      displayValues: raw.map(spec.fmt),
    });
  }

  return axes;
}

function ParallelFlowChart({
  model,
  highlightedId,
  onHighlight,
}: {
  model: CompareTableModel;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const axes = useMemo(() => buildFlowAxes(model), [model]);
  const settingAxes = axes.filter((a) => a.group === "setting");
  const metricAxes = axes.filter((a) => a.group === "metric");

  const axisSpacing = 148;
  const groupGap = settingAxes.length > 0 && metricAxes.length > 0 ? 78 : 0;
  const padX = 72;
  const width = Math.max(
    520,
    padX * 2 + Math.max(0, axes.length - 1) * axisSpacing + groupGap,
  );
  const height = 276;
  const topY = 64;
  const botY = 220;
  const yOf = (t: number) => topY + t * (botY - topY);

  const axisX = axes.map((axis, index) => {
    const offset = axis.group === "metric" && settingAxes.length > 0 ? groupGap : 0;
    return padX + index * axisSpacing + offset;
  });

  const settingStartX = settingAxes.length > 0 ? axisX[0]! - 54 : 0;
  const settingEndX =
    settingAxes.length > 0 ? axisX[settingAxes.length - 1]! + 54 : 0;
  const metricStartIdx = settingAxes.length;
  const metricStartX =
    metricAxes.length > 0 ? axisX[metricStartIdx]! - 54 : 0;
  const metricEndX =
    metricAxes.length > 0 ? axisX[axes.length - 1]! + 54 : 0;

  const activeColumnIndex = highlightedId
    ? model.columns.findIndex((c) => c.id === highlightedId)
    : -1;
  const activeColumn = activeColumnIndex >= 0 ? model.columns[activeColumnIndex] : null;

  return (
    <div className="space-y-3">
      {settingAxes.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          비교 대상들의 설정이 모두 동일해 핵심 성과 축만 표시합니다.
        </p>
      ) : null}
      <div className="overflow-x-auto pb-1">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="설정에서 성과로 이어지는 평행 좌표 플로우 차트"
          className="block h-auto w-full min-w-[520px]"
        >
          {settingAxes.length > 0 ? (
            <>
              <rect
                x={settingStartX}
                y={10}
                width={settingEndX - settingStartX}
                height={254}
                rx={10}
                fill="var(--muted)"
                fillOpacity={0.35}
                stroke="var(--border)"
              />
              <text
                x={settingStartX + 12}
                y={28}
                fontSize={11}
                fontWeight={600}
                fill={INK}
              >
                차이 설정 축 (원인)
              </text>
            </>
          ) : null}

          {metricAxes.length > 0 ? (
            <>
              <rect
                x={metricStartX}
                y={10}
                width={metricEndX - metricStartX}
                height={254}
                rx={10}
                fill="var(--accent)"
                fillOpacity={0.35}
                stroke="var(--border)"
              />
              <text
                x={metricStartX + 12}
                y={28}
                fontSize={11}
                fontWeight={600}
                fill="#2563eb"
              >
                핵심 성과 축 (결과)
              </text>
            </>
          ) : null}

          {settingAxes.length > 0 && metricAxes.length > 0 ? (
            <g>
              <rect
                x={(settingEndX + metricStartX) / 2 - 28}
                y={14}
                width={56}
                height={20}
                rx={10}
                fill="var(--muted)"
                stroke="var(--border)"
              />
              <text
                x={(settingEndX + metricStartX) / 2}
                y={28}
                textAnchor="middle"
                fontSize={10}
                fontWeight={600}
                fill={INK}
              >
                흐름 →
              </text>
            </g>
          ) : null}

          {axes.map((axis, idx) => {
            const x = axisX[idx]!;
            const shortLabel =
              axis.label.length > 11 ? `${axis.label.slice(0, 10)}…` : axis.label;
            return (
              <g key={axis.key}>
                <line
                  x1={x}
                  y1={topY}
                  x2={x}
                  y2={botY}
                  stroke="var(--border)"
                  strokeWidth={2}
                  strokeLinecap="round"
                />
                <text
                  x={x}
                  y={topY - 10}
                  textAnchor="middle"
                  fontSize={10}
                  fill={INK}
                >
                  {axis.topLabel.length > 12
                    ? `${axis.topLabel.slice(0, 11)}…`
                    : axis.topLabel}
                </text>
                <text
                  x={x}
                  y={botY + 14}
                  textAnchor="middle"
                  fontSize={10}
                  fill={INK}
                >
                  {axis.bottomLabel.length > 12
                    ? `${axis.bottomLabel.slice(0, 11)}…`
                    : axis.bottomLabel}
                </text>
                <text
                  x={x}
                  y={botY + 31}
                  textAnchor="middle"
                  fontSize={11}
                  fontWeight={600}
                  fill="var(--foreground)"
                >
                  <title>{axis.label}</title>
                  {shortLabel}
                </text>
              </g>
            );
          })}

          {model.columns.map((column, colIndex) => {
            const color = columnColor(colIndex);
            const pts: Array<{ x: number; y: number }> = [];
            for (let i = 0; i < axes.length; i += 1) {
              const pos = axes[i]!.positions[colIndex];
              if (pos !== null && pos !== undefined) {
                pts.push({ x: axisX[i]!, y: yOf(pos) });
              }
            }
            if (pts.length === 0) return null;
            let d = `M ${pts[0]!.x} ${pts[0]!.y}`;
            for (let i = 0; i < pts.length - 1; i += 1) {
              const p0 = pts[i]!;
              const p1 = pts[i + 1]!;
              const cx = (p0.x + p1.x) / 2;
              d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
            }
            const isHighlighted = highlightedId === column.id;
            const isDimmed = highlightedId !== null && !isHighlighted;
            const strokeWidth = isHighlighted ? 3.4 : column.isAnchor ? 2.6 : 2;
            const opacity = isHighlighted ? 1 : isDimmed ? 0.22 : 0.85;

            return (
              <g
                key={column.id}
                className="cursor-pointer"
                onMouseEnter={() => onHighlight(column.id)}
                onMouseLeave={() => onHighlight(null)}
                onClick={() =>
                  onHighlight(highlightedId === column.id ? null : column.id)
                }
              >
                <path d={d} fill="none" stroke="transparent" strokeWidth={14} />
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={strokeWidth}
                  strokeOpacity={opacity}
                  strokeLinecap="round"
                />
                {pts.map((p, idx) => (
                  <circle
                    key={idx}
                    cx={p.x}
                    cy={p.y}
                    r={isHighlighted ? 4.8 : column.isAnchor ? 4 : 3.4}
                    fill={color}
                    fillOpacity={opacity}
                    stroke="var(--card)"
                    strokeWidth={1.5}
                  />
                ))}
              </g>
            );
          })}
        </svg>
      </div>

      {activeColumn && activeColumnIndex >= 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs">
          <span className="font-semibold">
            <span
              className="mr-1.5 inline-block size-2.5 rounded-full align-middle"
              style={{ backgroundColor: columnColor(activeColumnIndex) }}
            />
            {shortDateTime(activeColumn.createdAtMs)} ({columnTag(activeColumn)})
          </span>
          <span className="tabular-nums text-muted-foreground">
            {axes
              .map((ax) => `${ax.label} ${ax.displayValues[activeColumnIndex] ?? "—"}`)
              .join(" · ")}
          </span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          선이나 상단 실행 칩을 가리키거나 누르면 해당 경로와 아래 표의 열이 함께 강조됩니다.
        </p>
      )}
    </div>
  );
}

function normalizeToRadar(values: Array<number | null>): Array<number> {
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (finite.length === 0) return values.map(() => 50);
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const span = max - min;
  return values.map((v) => {
    if (v === null || !Number.isFinite(v)) return 20;
    if (span === 0) return 75;
    // 최소값도 도형 윤곽이 보이도록 20~100 범위로 정규화한다.
    return Math.round(20 + ((v - min) / span) * 80);
  });
}

function PerformanceShapeCharts({
  model,
  mode,
  highlightedId,
  onHighlight,
}: {
  model: CompareTableModel;
  mode: CompareMode;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const radarData = useMemo(() => {
    const specs: Array<{
      label: string;
      pick: (c: CompareColumn) => number | null;
      fmt: (v: number | null) => string;
    }> = [
      {
        label: "누적 수익률",
        pick: (c) => c.metrics.totalReturnPct,
        fmt: (v) => formatSignedPct(v),
      },
      ...(mode === "daily"
        ? [
            {
              label: "CAGR",
              pick: (c: CompareColumn) => c.metrics.cagrPct,
              fmt: (v: number | null) => formatSignedPct(v),
            },
          ]
        : []),
      {
        label: "MDD 방어력",
        pick: (c) => c.metrics.maxDrawdownPct,
        fmt: (v) => formatSignedPct(v),
      },
      {
        label: "Sharpe",
        pick: (c) => c.metrics.sharpe,
        fmt: (v) => formatNumber(v),
      },
      {
        label: "승률",
        pick: (c) => c.metrics.winRate,
        fmt: (v) => (v === null ? "—" : `${v.toFixed(1)}%`),
      },
    ];

    return specs.map((spec) => {
      const raw = model.columns.map(spec.pick);
      const norm = normalizeToRadar(raw);
      const row: Record<string, string | number> = { metric: spec.label };
      model.columns.forEach((col, index) => {
        row[col.id] = norm[index]!;
        row[`raw:${col.id}`] = spec.fmt(raw[index] ?? null);
      });
      return row;
    });
  }, [model.columns, mode]);

  const scatterSeries = useMemo(
    () =>
      model.columns
        .map((col, index) => {
          if (
            col.metrics.maxDrawdownPct === null ||
            col.metrics.totalReturnPct === null
          ) {
            return null;
          }
          return {
            col,
            index,
            color: columnColor(index),
            data: [
              {
                name: `${shortDateTime(col.createdAtMs)} (${columnTag(col)})`,
                mdd: col.metrics.maxDrawdownPct,
                ret: col.metrics.totalReturnPct,
                sharpeSize: Math.max(0.3, (col.metrics.sharpe ?? 0.5) + 1),
                sharpe: col.metrics.sharpe,
              },
            ],
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    [model.columns],
  );

  const bestSharpe = useMemo(() => {
    let best: { col: CompareColumn; index: number } | null = null;
    model.columns.forEach((col, index) => {
      if (col.metrics.sharpe === null) return;
      if (!best || col.metrics.sharpe > (best.col.metrics.sharpe ?? -Infinity)) {
        best = { col, index };
      }
    });
    return best as { col: CompareColumn; index: number } | null;
  }, [model.columns]);

  const bestReturn = useMemo(() => {
    let best: { col: CompareColumn; index: number } | null = null;
    model.columns.forEach((col, index) => {
      if (col.metrics.totalReturnPct === null) return;
      if (
        !best ||
        col.metrics.totalReturnPct > (best.col.metrics.totalReturnPct ?? -Infinity)
      ) {
        best = { col, index };
      }
    });
    return best as { col: CompareColumn; index: number } | null;
  }, [model.columns]);

  const bestMdd = useMemo(() => {
    let best: { col: CompareColumn; index: number } | null = null;
    model.columns.forEach((col, index) => {
      if (col.metrics.maxDrawdownPct === null) return;
      if (
        !best ||
        col.metrics.maxDrawdownPct > (best.col.metrics.maxDrawdownPct ?? -Infinity)
      ) {
        best = { col, index };
      }
    });
    return best as { col: CompareColumn; index: number } | null;
  }, [model.columns]);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border bg-muted/20 p-3">
          <p className="mb-1 text-xs font-semibold text-muted-foreground">
            성과 균형 프로파일 (상대 점수 20~100)
          </p>
          <div className="h-64 w-full" role="img" aria-label="성과 균형 레이더 도형 차트">
            <ResponsiveContainer>
              <RadarChart data={radarData} outerRadius="72%">
                <PolarGrid stroke={GRID} />
                <PolarAngleAxis
                  dataKey="metric"
                  tick={{ fontSize: 11, fill: "var(--foreground)" }}
                />
                <PolarRadiusAxis
                  domain={[0, 100]}
                  tick={false}
                  axisLine={false}
                />
                <Tooltip
                  {...chartTooltipProps}
                  formatter={(_value, name, props) => {
                    const colId = String(props?.dataKey ?? "");
                    const payload = props?.payload as
                      | Record<string, string | number>
                      | undefined;
                    return [String(payload?.[`raw:${colId}`] ?? "—"), String(name)];
                  }}
                />
                {model.columns.map((col, index) => {
                  const color = columnColor(index);
                  const isHighlighted = highlightedId === col.id;
                  const isDimmed = highlightedId !== null && !isHighlighted;
                  return (
                    <Radar
                      key={col.id}
                      name={`${shortDateTime(col.createdAtMs)} (${columnTag(col)})`}
                      dataKey={col.id}
                      stroke={color}
                      strokeWidth={isHighlighted ? 3 : col.isAnchor ? 2.4 : 1.8}
                      fill={color}
                      fillOpacity={isHighlighted ? 0.26 : isDimmed ? 0.04 : 0.14}
                      isAnimationActive={false}
                    />
                  );
                })}
              </RadarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-lg border bg-muted/20 p-3">
          <p className="mb-1 text-xs font-semibold text-muted-foreground">
            수익률 vs 최대 낙폭 (우상단일수록 고수익·저낙폭)
          </p>
          <div
            className="h-64 w-full"
            role="img"
            aria-label="수익률 대 최대 낙폭 산점도 차트"
          >
            <ResponsiveContainer>
              <ScatterChart margin={{ top: 12, right: 16, bottom: 8, left: 4 }}>
                <CartesianGrid stroke={GRID} strokeDasharray="2 4" />
                <XAxis
                  type="number"
                  dataKey="mdd"
                  name="MDD"
                  tickFormatter={(v: number) => `${v.toFixed(0)}%`}
                  tick={AXIS_TICK}
                  tickLine={false}
                  axisLine={{ stroke: GRID }}
                  domain={["auto", "auto"]}
                />
                <YAxis
                  type="number"
                  dataKey="ret"
                  name="수익률"
                  tickFormatter={(v: number) => `${v.toFixed(0)}%`}
                  tick={AXIS_TICK}
                  tickLine={false}
                  axisLine={false}
                  width={48}
                  domain={["auto", "auto"]}
                />
                <ZAxis type="number" dataKey="sharpeSize" range={[90, 320]} />
                <Tooltip
                  {...chartTooltipProps}
                  cursor={{ strokeDasharray: "3 3" }}
                  formatter={(value, name) => {
                    if (name === "MDD") return [formatSignedPct(Number(value)), "MDD"];
                    if (name === "수익률")
                      return [formatSignedPct(Number(value)), "수익률"];
                    return [String(value), String(name)];
                  }}
                />
                {scatterSeries.map((entry) => {
                  const isHighlighted = highlightedId === entry.col.id;
                  const isDimmed = highlightedId !== null && !isHighlighted;
                  return (
                    <Scatter
                      key={entry.col.id}
                      name={`${shortDateTime(entry.col.createdAtMs)} (${columnTag(entry.col)})`}
                      data={entry.data}
                      fill={entry.color}
                      fillOpacity={isHighlighted ? 1 : isDimmed ? 0.25 : 0.85}
                      isAnimationActive={false}
                      onMouseEnter={() => onHighlight(entry.col.id)}
                      onMouseLeave={() => onHighlight(null)}
                    />
                  );
                })}
              </ScatterChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-3">
        {bestSharpe ? (
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <p className="text-muted-foreground">최고 위험조정 성과 (Sharpe)</p>
            <p className="mt-0.5 font-semibold">
              {shortDateTime(bestSharpe.col.createdAtMs)} · {columnTag(bestSharpe.col)}
            </p>
            <p className="mt-0.5 tabular-nums text-muted-foreground">
              Sharpe {formatNumber(bestSharpe.col.metrics.sharpe)} · 수익{" "}
              {formatSignedPct(bestSharpe.col.metrics.totalReturnPct)} · MDD{" "}
              {formatSignedPct(bestSharpe.col.metrics.maxDrawdownPct)}
            </p>
          </div>
        ) : null}
        {bestReturn ? (
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <p className="text-muted-foreground">최고 누적 수익률</p>
            <p className="mt-0.5 font-semibold">
              {shortDateTime(bestReturn.col.createdAtMs)} · {columnTag(bestReturn.col)}
            </p>
            <p className="mt-0.5 tabular-nums text-muted-foreground">
              수익 {formatSignedPct(bestReturn.col.metrics.totalReturnPct)} · MDD{" "}
              {formatSignedPct(bestReturn.col.metrics.maxDrawdownPct)}
            </p>
          </div>
        ) : null}
        {bestMdd ? (
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <p className="text-muted-foreground">최저 최대 낙폭 (방어력)</p>
            <p className="mt-0.5 font-semibold">
              {shortDateTime(bestMdd.col.createdAtMs)} · {columnTag(bestMdd.col)}
            </p>
            <p className="mt-0.5 tabular-nums text-muted-foreground">
              MDD {formatSignedPct(bestMdd.col.metrics.maxDrawdownPct)} · 수익{" "}
              {formatSignedPct(bestMdd.col.metrics.totalReturnPct)}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function buildCompareEquityRows(
  inputs: readonly CompareEquityInput[],
  axisMode: "date" | "elapsed",
  maxPoints = 400,
): Array<Record<string, number>> {
  const perRun = inputs
    .filter((item) => item.initialCash > 0 && item.points.length > 0)
    .map((item) => {
      const byDay = new Map<number, { tsMs: number; pct: number }>();
      for (const pt of item.points) {
        if (!Number.isFinite(pt.tsMs) || !Number.isFinite(pt.value)) continue;
        const dayKey = Date.parse(
          `${new Date(pt.tsMs).toISOString().slice(0, 10)}T00:00:00Z`,
        );
        const prev = byDay.get(dayKey);
        if (!prev || pt.tsMs >= prev.tsMs) {
          byDay.set(dayKey, {
            tsMs: pt.tsMs,
            pct: (pt.value / item.initialCash - 1) * 100,
          });
        }
      }
      const sorted = [...byDay.entries()]
        .map(([dayTsMs, entry]) => ({ dayTsMs, pct: entry.pct }))
        .sort((a, b) => a.dayTsMs - b.dayTsMs);
      const startDay = sorted[0]?.dayTsMs ?? 0;
      return {
        id: item.id,
        entries: sorted.map((entry) => ({
          x:
            axisMode === "elapsed"
              ? Math.round((entry.dayTsMs - startDay) / DAY_MS)
              : entry.dayTsMs,
          pct: entry.pct,
        })),
      };
    });

  const timeline = new Set<number>();
  for (const run of perRun) {
    for (const entry of run.entries) timeline.add(entry.x);
  }
  const rows: Array<Record<string, number>> = [...timeline]
    .sort((a, b) => a - b)
    .map((x) => ({ x }));

  for (const run of perRun) {
    let cursor = -1;
    for (const row of rows) {
      const x = row.x!;
      while (
        cursor + 1 < run.entries.length &&
        run.entries[cursor + 1]!.x <= x
      ) {
        cursor += 1;
      }
      if (cursor < 0) continue;
      const prev = run.entries[cursor]!;
      if (prev.x === x) {
        row[run.id] = prev.pct;
        continue;
      }
      const next = run.entries[cursor + 1];
      if (!next) continue;
      const ratio = (x - prev.x) / (next.x - prev.x);
      row[run.id] = prev.pct + (next.pct - prev.pct) * ratio;
    }
  }

  if (rows.length <= maxPoints) return rows;
  const sampled: Array<Record<string, number>> = [];
  const lastIndex = rows.length - 1;
  const step = lastIndex / (maxPoints - 1);
  let prevIndex = -1;
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = i === maxPoints - 1 ? lastIndex : Math.round(i * step);
    if (idx !== prevIndex) {
      sampled.push(rows[idx]!);
      prevIndex = idx;
    }
  }
  return sampled;
}

function EquityOverlayChart({
  model,
  equitySeries,
  seriesLoading,
  highlightedId,
}: {
  model: CompareTableModel;
  equitySeries: readonly CompareEquityInput[];
  seriesLoading?: boolean;
  highlightedId: string | null;
}) {
  const [axisMode, setAxisMode] = useState<"date" | "elapsed">("date");
  const data = useMemo(
    () => buildCompareEquityRows(equitySeries, axisMode),
    [axisMode, equitySeries],
  );

  if (seriesLoading && data.length === 0) {
    return <Skeleton className="h-64 w-full" />;
  }

  if (data.length === 0) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground">
        표시할 자산 곡선 데이터가 없습니다.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">
        <div
          className="inline-flex rounded-md bg-muted p-0.5 text-xs"
          role="group"
          aria-label="자산 곡선 X축 기준"
        >
          <button
            type="button"
            className={cn(
              "rounded px-2.5 py-1 font-medium transition-colors",
              axisMode === "date"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setAxisMode("date")}
          >
            실제 날짜
          </button>
          <button
            type="button"
            className={cn(
              "rounded px-2.5 py-1 font-medium transition-colors",
              axisMode === "elapsed"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setAxisMode("elapsed")}
          >
            경과 일수 (Day 0)
          </button>
        </div>
      </div>
      <div
        className="h-64 w-full"
        role="img"
        aria-label="비교 실행들의 누적 수익률 자산 곡선 오버레이 차트"
      >
        <ResponsiveContainer>
          <LineChart data={data} margin={{ top: 6, right: 12, bottom: 0, left: 4 }}>
            <CartesianGrid stroke={GRID} strokeDasharray="2 4" vertical={false} />
            <XAxis
              dataKey="x"
              type="number"
              scale={axisMode === "date" ? "time" : "linear"}
              domain={["dataMin", "dataMax"]}
              tickFormatter={(v: number) =>
                axisMode === "date" ? formatDate(v).slice(2) : `D+${Math.round(v)}`
              }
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
              width={50}
              domain={["auto", "auto"]}
            />
            <Tooltip
              {...chartTooltipProps}
              separator=": "
              labelFormatter={(v) =>
                axisMode === "date"
                  ? formatDate(Number(v))
                  : `경과 ${Math.round(Number(v))}일`
              }
              itemSorter={(item) =>
                typeof item.value === "number" && Number.isFinite(item.value)
                  ? -item.value
                  : Infinity
              }
              formatter={(value, name) => [
                formatSignedPct(Number(value)),
                String(name),
              ]}
            />
            {model.columns.map((col, index) => {
              const color = columnColor(index);
              const isHighlighted = highlightedId === col.id;
              const isDimmed = highlightedId !== null && !isHighlighted;
              return (
                <Line
                  key={col.id}
                  type="monotone"
                  dataKey={col.id}
                  name={`${shortDateTime(col.createdAtMs)} (${columnTag(col)})`}
                  stroke={color}
                  strokeWidth={isHighlighted ? 3 : col.isAnchor ? 2.4 : 1.8}
                  strokeOpacity={isHighlighted ? 1 : isDimmed ? 0.25 : 0.9}
                  dot={false}
                  connectNulls
                  isAnimationActive={false}
                />
              );
            })}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

/** 비교 화면 상단 시각화 카드 — 플로우(기본) · 성과 도형 · 자산 곡선 3종 탭을 제공한다. */
export function BacktestCompareVisualizations({
  model,
  mode,
  equitySeries,
  seriesLoading = false,
  highlightedId,
  onHighlight,
}: {
  model: CompareTableModel;
  mode: CompareMode;
  equitySeries: readonly CompareEquityInput[];
  seriesLoading?: boolean;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  return (
    <Card>
      <Tabs defaultValue="flow">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <CardTitle className="text-base">비교 시각화</CardTitle>
            <CardDescription>
              설정 차이와 성과 흐름을 플로우·도형·자산 곡선으로 먼저 비교합니다.
            </CardDescription>
          </div>
          <TabsList className="grid w-full grid-cols-3 sm:w-auto">
            <TabsTrigger value="flow" className="text-xs">
              설정→성과 플로우
            </TabsTrigger>
            <TabsTrigger value="shape" className="text-xs">
              성과 도형
            </TabsTrigger>
            <TabsTrigger value="equity" className="text-xs">
              자산 곡선
            </TabsTrigger>
          </TabsList>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2" aria-label="비교 실행 범례">
            {model.columns.map((col, index) => {
              const color = columnColor(index);
              const isHighlighted = highlightedId === col.id;
              const isDimmed = highlightedId !== null && !isHighlighted;
              return (
                <button
                  key={col.id}
                  type="button"
                  onMouseEnter={() => onHighlight(col.id)}
                  onMouseLeave={() => onHighlight(null)}
                  onClick={() =>
                    onHighlight(highlightedId === col.id ? null : col.id)
                  }
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-opacity",
                    col.isAnchor
                      ? "border-foreground bg-muted/60 font-semibold"
                      : "bg-card hover:bg-muted/40",
                    isHighlighted && "ring-2 ring-ring",
                    isDimmed && "opacity-45",
                  )}
                >
                  <span
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  <span className="tabular-nums">
                    {shortDateTime(col.createdAtMs)}
                  </span>
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums",
                      col.isAnchor
                        ? "bg-foreground text-background"
                        : "bg-muted text-foreground",
                    )}
                  >
                    {columnTag(col)}
                  </span>
                  <span
                    className={cn(
                      "tabular-nums",
                      pnlClass(col.metrics.totalReturnPct),
                    )}
                  >
                    {formatSignedPct(col.metrics.totalReturnPct)}
                  </span>
                </button>
              );
            })}
          </div>

          <TabsContent value="flow" className="mt-0">
            <ParallelFlowChart
              model={model}
              highlightedId={highlightedId}
              onHighlight={onHighlight}
            />
          </TabsContent>
          <TabsContent value="shape" className="mt-0">
            <PerformanceShapeCharts
              model={model}
              mode={mode}
              highlightedId={highlightedId}
              onHighlight={onHighlight}
            />
          </TabsContent>
          <TabsContent value="equity" className="mt-0">
            <EquityOverlayChart
              model={model}
              equitySeries={equitySeries}
              seriesLoading={seriesLoading}
              highlightedId={highlightedId}
            />
          </TabsContent>
        </CardContent>
      </Tabs>
    </Card>
  );
}
