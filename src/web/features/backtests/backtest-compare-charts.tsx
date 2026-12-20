import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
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
      label: "MDD",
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
  onHover,
  onTogglePin,
}: {
  model: CompareTableModel;
  highlightedId: string | null;
  onHover: (id: string | null) => void;
  onTogglePin: (id: string) => void;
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
          onMouseLeave={() => onHover(null)}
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
                onPointerEnter={(event) => {
                  if (event.pointerType === "mouse") onHover(column.id);
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType === "mouse") onHover(null);
                }}
                onClick={() => onTogglePin(column.id)}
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

      {/* 호버·클릭 여부에 관계없이 높이를 고정해 하단 비교 표가 위아래로 흔들리지 않게 한다. */}
      <div className="flex h-9 items-center justify-between gap-3 overflow-x-auto whitespace-nowrap rounded-md border bg-muted/40 px-3 text-xs">
        {activeColumn && activeColumnIndex >= 0 ? (
          <>
            <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: columnColor(activeColumnIndex) }}
              />
              {columnTag(activeColumn)}
            </span>
            <span className="tabular-nums text-muted-foreground">
              {axes
                .map((ax) => `${ax.label} ${ax.displayValues[activeColumnIndex] ?? "—"}`)
                .join(" · ")}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">
            선이나 상단 실행 칩을 가리키거나 누르면 해당 경로와 아래 표 열이 강조됩니다.
          </span>
        )}
      </div>
    </div>
  );
}

function normalizeToRadar(values: Array<number | null>): Array<number> {
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (finite.length === 0) return values.map(() => 0.5);
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const span = max - min;
  return values.map((v) => {
    if (v === null || !Number.isFinite(v)) return 0.2;
    if (span === 0) return 0.75;
    // 최소값도 도형 윤곽이 보이도록 0.2~1.0 비율로 정규화한다.
    return 0.2 + ((v - min) / span) * 0.8;
  });
}

/** ResizeObserver 없이 브라우저 네이티브 SVG viewBox로 렌더링하는 성과 균형 레이더 도형. */
function NativeRadarChart({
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
  const [hoveredAxis, setHoveredAxis] = useState<number | null>(null);

  const specs = useMemo(() => {
    const list: Array<{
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
        label: "MDD",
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
    return list.map((spec) => {
      const raw = model.columns.map(spec.pick);
      return {
        label: spec.label,
        ratios: normalizeToRadar(raw),
        formatted: raw.map(spec.fmt),
      };
    });
  }, [model.columns, mode]);

  const cx = 190;
  const cy = 132;
  const R = 92;
  const angles = specs.map((_, i) => (-90 + (i * 360) / specs.length) * (Math.PI / 180));
  const pt = (angle: number, ratio: number): [number, number] => [
    cx + Math.cos(angle) * R * ratio,
    cy + Math.sin(angle) * R * ratio,
  ];

  const activeAxisSpec = hoveredAxis !== null ? specs[hoveredAxis] : null;
  const highlightedIdx = highlightedId
    ? model.columns.findIndex((c) => c.id === highlightedId)
    : -1;

  return (
    <div
      className="relative rounded-lg border bg-muted/20 p-3"
      onMouseLeave={() => {
        setHoveredAxis(null);
        onHighlight(null);
      }}
    >
      <p className="mb-1 text-xs font-semibold text-muted-foreground">
        성과 균형 프로파일 (상대 위치)
      </p>
      <svg
        viewBox="0 0 380 264"
        role="img"
        aria-label="성과 균형 레이더 도형 차트"
        className="mx-auto block h-60 w-full max-w-[380px]"
      >
        {[0.25, 0.5, 0.75, 1].map((r) => (
          <polygon
            key={r}
            points={angles.map((a) => pt(a, r).join(",")).join(" ")}
            fill="none"
            stroke={GRID}
            strokeWidth={1}
          />
        ))}
        {angles.map((a, i) => {
          const [x2, y2] = pt(a, 1);
          const [lx, ly] = pt(a, 1.2);
          const isAxisHovered = hoveredAxis === i;
          return (
            <g
              key={specs[i]!.label}
              className="cursor-pointer"
              onMouseEnter={() => setHoveredAxis(i)}
            >
              <line x1={cx} y1={cy} x2={x2} y2={y2} stroke={GRID} strokeWidth={1} />
              <line
                x1={cx}
                y1={cy}
                x2={x2}
                y2={y2}
                stroke="transparent"
                strokeWidth={16}
              />
              <text
                x={lx}
                y={ly + 4}
                textAnchor="middle"
                fontSize={11}
                fontWeight={isAxisHovered ? 700 : 600}
                fill={isAxisHovered ? "var(--primary)" : "var(--foreground)"}
              >
                {specs[i]!.label}
              </text>
            </g>
          );
        })}

        {model.columns.map((col, colIndex) => {
          const color = columnColor(colIndex);
          const isHighlighted = highlightedId === col.id;
          const isDimmed = highlightedId !== null && !isHighlighted;
          const polygonPoints = angles
            .map((a, axisIndex) => pt(a, specs[axisIndex]!.ratios[colIndex]!).join(","))
            .join(" ");
          return (
            <g
              key={col.id}
              className="cursor-pointer"
              onMouseEnter={() => onHighlight(col.id)}
              onMouseLeave={() => onHighlight(null)}
            >
              <polygon
                points={polygonPoints}
                fill={color}
                fillOpacity={isHighlighted ? 0.24 : isDimmed ? 0.04 : 0.12}
                stroke={color}
                strokeWidth={isHighlighted ? 2.8 : col.isAnchor ? 2.2 : 1.7}
                strokeOpacity={isDimmed ? 0.35 : 0.95}
              />
              {angles.map((a, axisIndex) => {
                const [px, py] = pt(a, specs[axisIndex]!.ratios[colIndex]!);
                return (
                  <circle
                    key={axisIndex}
                    cx={px}
                    cy={py}
                    r={isHighlighted ? 3.8 : 2.6}
                    fill={color}
                    fillOpacity={isDimmed ? 0.35 : 1}
                    onMouseEnter={() => {
                      setHoveredAxis(axisIndex);
                      onHighlight(col.id);
                    }}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>

      {activeAxisSpec ? (
        <div
          role="status"
          className="pointer-events-none absolute top-9 right-3 rounded-md border bg-popover/95 px-2.5 py-2 text-xs shadow-md"
        >
          <p className="mb-1 font-semibold text-foreground">
            {activeAxisSpec.label}
          </p>
          <ul className="space-y-1">
            {model.columns.map((col, index) => (
              <li key={col.id} className="flex items-center justify-between gap-3">
                <span
                  aria-label={columnTag(col)}
                  className="inline-block size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: columnColor(index) }}
                />
                <span className="tabular-nums font-medium text-foreground">
                  {activeAxisSpec.formatted[index]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : highlightedIdx >= 0 ? (
        <div
          role="status"
          className="pointer-events-none absolute top-9 right-3 rounded-md border bg-popover/95 px-2.5 py-2 text-xs shadow-md"
        >
          <div className="mb-1 flex items-center gap-1.5 font-semibold">
            <span
              className="inline-block size-2.5 rounded-full"
              style={{ backgroundColor: columnColor(highlightedIdx) }}
            />
            <span>{columnTag(model.columns[highlightedIdx]!)}</span>
          </div>
          <ul className="space-y-0.5 tabular-nums text-muted-foreground">
            {specs.map((spec) => (
              <li key={spec.label} className="flex justify-between gap-3">
                <span>{spec.label}</span>
                <span className="font-medium text-foreground">
                  {spec.formatted[highlightedIdx]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/** ResizeObserver·가짜 ZAxis 없이 네이티브 SVG로 렌더링하는 수익률 vs MDD 산점도. */
function NativeReturnMddScatter({
  model,
  highlightedId,
  onHover,
  onTogglePin,
}: {
  model: CompareTableModel;
  highlightedId: string | null;
  onHover: (id: string | null) => void;
  onTogglePin: (id: string) => void;
}) {
  const points = useMemo(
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
            mdd: col.metrics.maxDrawdownPct,
            ret: col.metrics.totalReturnPct,
            sharpe: col.metrics.sharpe,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    [model.columns],
  );

  const W = 400;
  const H = 264;
  const padL = 52;
  const padR = 20;
  const padT = 22;
  const padB = 36;

  const mdds = points.map((p) => p.mdd);
  const rets = points.map((p) => p.ret);
  const minMdd = mdds.length ? Math.min(...mdds) : -20;
  const maxMdd = mdds.length ? Math.max(...mdds) : 0;
  const mddPad = Math.max(2, (maxMdd - minMdd) * 0.2);
  const xMin = minMdd - mddPad;
  const xMax = Math.min(0, maxMdd + mddPad);
  const xSpan = Math.max(1, xMax - xMin);

  const minRet = rets.length ? Math.min(...rets) : 0;
  const maxRet = rets.length ? Math.max(...rets) : 20;
  const retPad = Math.max(3, (maxRet - minRet) * 0.2);
  const yMin = minRet - retPad;
  const yMax = maxRet + retPad;
  const ySpan = Math.max(1, yMax - yMin);

  const xOf = (mdd: number) => padL + ((mdd - xMin) / xSpan) * (W - padL - padR);
  const yOf = (ret: number) => H - padB - ((ret - yMin) / ySpan) * (H - padT - padB);
  const rOf = (sharpe: number | null) => {
    if (sharpe === null || !Number.isFinite(sharpe)) return 7;
    return Math.max(5.5, Math.min(13, 6.5 + sharpe * 2.5));
  };

  const xTicks = [0, 0.33, 0.67, 1].map((t) => xMin + t * xSpan);
  const yTicks = [0, 0.33, 0.67, 1].map((t) => yMin + t * ySpan);
  const hoveredPoint = highlightedId
    ? points.find((p) => p.col.id === highlightedId) ?? null
    : null;

  return (
    <div
      className="relative rounded-lg border bg-muted/20 p-3"
      onMouseLeave={() => onHover(null)}
    >
      <p className="mb-1 text-xs font-semibold text-muted-foreground">
        수익률 vs MDD (우상단일수록 고수익·저낙폭 · 원 크기 = Sharpe)
      </p>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="수익률 대 MDD 산점도 차트"
        className="block h-60 w-full"
        onMouseLeave={() => onHover(null)}
      >
        {yTicks.map((v, idx) => (
          <g key={idx}>
            <line
              x1={padL}
              y1={yOf(v)}
              x2={W - padR}
              y2={yOf(v)}
              stroke={GRID}
              strokeDasharray="2 4"
            />
            <text
              x={padL - 8}
              y={yOf(v) + 4}
              textAnchor="end"
              fontSize={10.5}
              fill={INK}
            >
              {`${v.toFixed(0)}%`}
            </text>
          </g>
        ))}
        {xTicks.map((v, idx) => (
          <g key={idx}>
            <line
              x1={xOf(v)}
              y1={padT}
              x2={xOf(v)}
              y2={H - padB}
              stroke={GRID}
              strokeOpacity={0.5}
            />
            <text
              x={xOf(v)}
              y={H - padB + 15}
              textAnchor="middle"
              fontSize={10.5}
              fill={INK}
            >
              {`${v.toFixed(0)}%`}
            </text>
          </g>
        ))}
        <line
          x1={padL}
          y1={H - padB}
          x2={W - padR}
          y2={H - padB}
          stroke={GRID}
        />
        <text
          x={(padL + W - padR) / 2}
          y={H - 5}
          textAnchor="middle"
          fontSize={10.5}
          fontWeight={600}
          fill={INK}
        >
          MDD
        </text>

        {points.map((p) => {
          const cx = xOf(p.mdd);
          const cy = yOf(p.ret);
          const r = rOf(p.sharpe);
          const isHighlighted = highlightedId === p.col.id;
          const isDimmed = highlightedId !== null && !isHighlighted;
          return (
            <g
              key={p.col.id}
              className="cursor-pointer"
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") onHover(p.col.id);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") onHover(null);
              }}
              onClick={() => onTogglePin(p.col.id)}
            >
              <circle cx={cx} cy={cy} r={Math.max(r + 6, 14)} fill="transparent" />
              <circle
                cx={cx}
                cy={cy}
                r={isHighlighted ? r + 1.5 : r}
                fill={p.color}
                fillOpacity={isHighlighted ? 0.34 : isDimmed ? 0.08 : 0.22}
                stroke={p.color}
                strokeWidth={isHighlighted ? 2.8 : p.col.isAnchor ? 2.2 : 1.8}
                strokeOpacity={isDimmed ? 0.35 : 1}
              />
              <circle
                cx={cx}
                cy={cy}
                r={3}
                fill={p.color}
                fillOpacity={isDimmed ? 0.35 : 1}
              />
            </g>
          );
        })}
      </svg>

      {hoveredPoint ? (
        <div
          role="status"
          className="pointer-events-none absolute top-9 right-3 rounded-md border bg-popover/95 px-2.5 py-2 text-xs shadow-md"
        >
          <div className="mb-1 flex items-center gap-1.5 font-semibold">
            <span
              className="inline-block size-2.5 rounded-full"
              style={{ backgroundColor: hoveredPoint.color }}
            />
            <span>{columnTag(hoveredPoint.col)}</span>
          </div>
          <ul className="space-y-0.5 tabular-nums text-muted-foreground">
            <li className="flex justify-between gap-3">
              <span>수익률</span>
              <span className="font-medium text-foreground">
                {formatSignedPct(hoveredPoint.ret)}
              </span>
            </li>
            <li className="flex justify-between gap-3">
              <span>MDD</span>
              <span className="font-medium text-foreground">
                {formatSignedPct(hoveredPoint.mdd)}
              </span>
            </li>
            <li className="flex justify-between gap-3">
              <span>Sharpe</span>
              <span className="font-medium text-foreground">
                {formatNumber(hoveredPoint.sharpe)}
              </span>
            </li>
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function PerformanceShapeCharts({
  model,
  mode,
  highlightedId,
  onHover,
  onTogglePin,
}: {
  model: CompareTableModel;
  mode: CompareMode;
  highlightedId: string | null;
  onHover: (id: string | null) => void;
  onTogglePin: (id: string) => void;
}) {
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
        <NativeRadarChart
          model={model}
          mode={mode}
          highlightedId={highlightedId}
          onHighlight={onHover}
        />
        <NativeReturnMddScatter
          model={model}
          highlightedId={highlightedId}
          onHover={onHover}
          onTogglePin={onTogglePin}
        />
      </div>

      <div className="grid gap-2.5 sm:grid-cols-3">
        {bestSharpe ? (
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <p className="text-muted-foreground">최고 위험조정 성과 (Sharpe)</p>
            <p className="mt-0.5 flex items-center gap-1.5 font-semibold">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: columnColor(bestSharpe.index) }}
              />
              {columnTag(bestSharpe.col)}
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
            <p className="mt-0.5 flex items-center gap-1.5 font-semibold">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: columnColor(bestReturn.index) }}
              />
              {columnTag(bestReturn.col)}
            </p>
            <p className="mt-0.5 tabular-nums text-muted-foreground">
              수익 {formatSignedPct(bestReturn.col.metrics.totalReturnPct)} · MDD{" "}
              {formatSignedPct(bestReturn.col.metrics.maxDrawdownPct)}
            </p>
          </div>
        ) : null}
        {bestMdd ? (
          <div className="rounded-lg border bg-muted/20 px-3 py-2 text-xs">
            <p className="text-muted-foreground">최저 MDD</p>
            <p className="mt-0.5 flex items-center gap-1.5 font-semibold">
              <span
                className="inline-block size-2.5 rounded-full"
                style={{ backgroundColor: columnColor(bestMdd.index) }}
              />
              {columnTag(bestMdd.col)}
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

/** 자산 곡선 오버레이 툴팁 — 긴 실행 날짜 대신 색깔 아이콘과 수익률만 간결하게 표시한다. */
function EquitySwatchTooltip({
  active,
  label,
  payload,
  axisMode,
}: {
  active?: boolean;
  label?: string | number;
  payload?: ReadonlyArray<{
    dataKey?: unknown;
    value?: unknown;
    color?: string;
  }>;
  axisMode: "date" | "elapsed";
}) {
  if (!active || !payload || payload.length === 0) return null;
  const sorted = [...payload]
    .filter(
      (item): item is { dataKey?: unknown; value: number; color?: string } =>
        typeof item.value === "number" && Number.isFinite(item.value),
    )
    .sort((a, b) => b.value - a.value);
  if (sorted.length === 0) return null;

  return (
    <div className="rounded-md border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md">
      <p className="mb-1 font-semibold tabular-nums">
        {axisMode === "date"
          ? formatDate(Number(label))
          : `경과 ${Math.round(Number(label))}일`}
      </p>
      <ul className="space-y-1">
        {sorted.map((item) => (
          <li
            key={String(item.dataKey)}
            className="flex items-center justify-between gap-3"
          >
            <span
              className="inline-block size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: item.color ?? "var(--foreground)" }}
            />
            <span className="tabular-nums font-medium">
              {formatSignedPct(item.value)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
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
              content={({ active, label, payload }) => (
                <EquitySwatchTooltip
                  active={active}
                  label={label}
                  payload={payload}
                  axisMode={axisMode}
                />
              )}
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
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);

  const handleHover = (id: string | null) => {
    setHoveredId(id);
    onHighlight(id ?? pinnedId);
  };
  const handleTogglePin = (id: string) => {
    const nextPinned = pinnedId === id ? null : id;
    setPinnedId(nextPinned);
    // 클릭으로 고정 해제할 때는 현재 hover 상태도 함께 비워 즉시 원래 배경으로 돌아가게 한다.
    if (nextPinned === null) {
      setHoveredId(null);
      onHighlight(null);
    } else {
      onHighlight(nextPinned);
    }
  };
  const clearAll = () => {
    setHoveredId(null);
    setPinnedId(null);
    onHighlight(null);
  };
  const effectiveHighlight = hoveredId ?? pinnedId ?? highlightedId;

  return (
    <Card onMouseLeave={() => handleHover(null)}>
      <Tabs defaultValue="flow" onValueChange={clearAll}>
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
          <div
            className="flex flex-wrap gap-2"
            aria-label="비교 실행 범례"
            onMouseLeave={() => handleHover(null)}
          >
            {model.columns.map((col, index) => {
              const color = columnColor(index);
              const isHighlighted = effectiveHighlight === col.id;
              const isDimmed = effectiveHighlight !== null && !isHighlighted;
              return (
                <button
                  key={col.id}
                  type="button"
                  onPointerEnter={(event) => {
                    if (event.pointerType === "mouse") handleHover(col.id);
                  }}
                  onPointerLeave={(event) => {
                    if (event.pointerType === "mouse") handleHover(null);
                  }}
                  onClick={() => handleTogglePin(col.id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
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
              highlightedId={effectiveHighlight}
              onHover={handleHover}
              onTogglePin={handleTogglePin}
            />
          </TabsContent>
          <TabsContent value="shape" className="mt-0">
            <PerformanceShapeCharts
              model={model}
              mode={mode}
              highlightedId={effectiveHighlight}
              onHover={handleHover}
              onTogglePin={handleTogglePin}
            />
          </TabsContent>
          <TabsContent value="equity" className="mt-0">
            <EquityOverlayChart
              model={model}
              equitySeries={equitySeries}
              seriesLoading={seriesLoading}
              highlightedId={effectiveHighlight}
            />
          </TabsContent>
        </CardContent>
      </Tabs>
    </Card>
  );
}
