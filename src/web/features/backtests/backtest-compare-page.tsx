import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import {
  SIMILARITY_WEIGHTS,
  type SimilarBacktestsResponse,
  type SimilarityBreakdown,
} from "@shared/backtest-similarity";
import type { CryptoRunDetail, UpbitKrwMarket } from "@shared/crypto";
import { CRYPTO_STRATEGIES } from "@shared/crypto-strategies";
import { InfoHint } from "@/components/info-hint";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useStrategies, type BacktestDetail } from "./api";
import {
  BacktestCompareVisualizations,
  type CompareEquityInput,
} from "./backtest-compare-charts";
import {
  buildCryptoCompareModel,
  buildDailyCompareModel,
  compareListPath,
  parseCompareIds,
  type CompareMode,
  type CompareSettingRow,
  type CompareSimilarityMap,
  type CompareTableModel,
} from "./backtest-compare-model";
import type { SettingHelpKey } from "./help-catalog";
import { MAX_COMPARE_COUNT, MIN_COMPARE_COUNT } from "./history-editing";
import {
  CryptoParamHint,
  CryptoStrategyHint,
  ParamHint,
  SettingHint,
  StrategyHint,
} from "./param-hint";
import { extractStrategyParams } from "./param-specs";
import type { SeriesPoint } from "./types";

function shortDateTime(tsMs: number): string {
  return formatDateTime(tsMs).replace(/^\d{2}/, "");
}

function breakdownTitle(breakdown: SimilarityBreakdown): string {
  return `기간 ${Math.round(breakdown.period)}% · 파라미터 ${Math.round(breakdown.strategy)}% · 대상 ${Math.round(breakdown.target)}% · 체결 ${Math.round(breakdown.execution)}%`;
}

function SimilarityBasisHint() {
  return (
    <InfoHint label="유사도 측정 근거">
      <p className="font-medium">동일 전략 유사도 산정 기준 (유사 기간 우선)</p>
      <ul className="list-disc space-y-1 pl-4">
        <li>
          기간 겹침률(IoU): {Math.round(SIMILARITY_WEIGHTS.period * 100)}%
        </li>
        <li>
          전략 파라미터: {Math.round(SIMILARITY_WEIGHTS.strategy * 100)}%
        </li>
        <li>
          투자 대상·유니버스·봉 주기:{" "}
          {Math.round(SIMILARITY_WEIGHTS.target * 100)}%
        </li>
        <li>
          자금·리스크·체결 설정:{" "}
          {Math.round(SIMILARITY_WEIGHTS.execution * 100)}%
        </li>
      </ul>
      <p>
        기간은 두 실행이 겹치는 일수 비율로, 수치형 설정은 전략 내 관측 범위와
        기준 크기로 정규화해 계산합니다.
      </p>
    </InfoHint>
  );
}

/** 가로 스크롤 시에도 테이블 섹션 제목이 왼쪽 가장자리에 고정되도록 colSpan 셀 내부에 sticky 래퍼를 둔다. */
function CompareSectionRow({
  colSpan,
  tone = "muted",
  children,
}: {
  colSpan: number;
  tone?: "foreground" | "muted";
  children: React.ReactNode;
}) {
  return (
    <TableRow className="bg-muted/40 hover:bg-muted/40">
      <TableCell
        colSpan={colSpan}
        data-section-cell="true"
        className={cn(
          "p-0 font-semibold",
          tone === "foreground" ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <div className="sticky left-0 inline-block max-w-[100cqw] px-1 py-1.5 sm:px-2">
          {children}
        </div>
      </TableCell>
    </TableRow>
  );
}

function CompareTableView({
  model,
  highlightedId,
  onRemove,
  renderRowHint,
}: {
  model: CompareTableModel;
  highlightedId?: string | null;
  onRemove?: (id: string) => void;
  renderRowHint?: (row: CompareSettingRow) => React.ReactNode;
}) {
  const colSpan = model.columns.length + 1;
  const removable = Boolean(onRemove) && model.columns.length > 2;

  return (
    <div className="rounded-lg border bg-card [&_[data-slot=table-container]]:[container-type:inline-size]">
      <Table
        aria-label="백테스트 파라미터 비교"
        className="w-max min-w-full text-xs [&_td:not([data-section-cell])]:px-1 [&_td:not([data-section-cell])]:py-1.5 [&_th]:h-auto [&_th]:px-1 [&_th]:py-1.5 sm:[&_td:not([data-section-cell])]:px-2 sm:[&_th]:px-2"
      >
        <TableHeader>
          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableHead className="sticky left-0 z-10 border-r bg-card text-left text-muted-foreground">
              항목
            </TableHead>
            {model.columns.map((column) => {
              const isHighlighted = highlightedId === column.id;
              return (
                <TableHead
                  key={column.id}
                  className={cn(
                    "text-right align-top",
                    isHighlighted && "bg-primary/10",
                  )}
                >
                  <div className="inline-flex items-start justify-end gap-1">
                    <div className="text-right leading-tight">
                      <div className="inline-flex items-center justify-end gap-1">
                        <Link
                          to={column.href}
                          className="font-semibold text-foreground underline"
                        >
                          {shortDateTime(column.createdAtMs)}
                        </Link>
                        {column.isAnchor ? (
                          <span className="rounded-full bg-foreground px-1.5 py-0.5 text-[10px] font-semibold text-background">
                            기준
                          </span>
                        ) : column.similarityPct !== undefined ? (
                          <span
                            title={
                              column.breakdown
                                ? breakdownTitle(column.breakdown)
                                : undefined
                            }
                            className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-foreground tabular-nums"
                          >
                            유사 {Math.round(column.similarityPct)}%
                          </span>
                        ) : null}
                      </div>
                      <div className="font-normal text-muted-foreground tabular-nums">
                        {column.period}
                      </div>
                    </div>
                    {removable && !column.isAnchor ? (
                      <button
                        type="button"
                        aria-label={`${shortDateTime(column.createdAtMs)} 비교에서 제외`}
                        onClick={() => onRemove?.(column.id)}
                        className="leading-none text-muted-foreground hover:text-foreground"
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          <CompareSectionRow colSpan={colSpan} tone="foreground">
            차이 항목 ({model.diffRows.length})
          </CompareSectionRow>
          {model.diffRows.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={colSpan}
                data-section-cell="true"
                className="p-0 text-muted-foreground"
              >
                <div className="sticky left-0 w-[100cqw] px-1 py-3 text-center whitespace-normal sm:px-2">
                  선택한 실행들의 모든 설정이 동일합니다.
                </div>
              </TableCell>
            </TableRow>
          ) : (
            model.diffRows.map((row) => (
              <TableRow
                key={row.key}
                data-diff-row="true"
                className="hover:bg-amber-500/15 dark:hover:bg-amber-400/15"
              >
                <TableCell className="sticky left-0 z-10 border-r bg-card font-semibold text-foreground">
                  <span className="inline-flex items-center gap-1">
                    {row.label}
                    {renderRowHint?.(row)}
                  </span>
                </TableCell>
                {row.values.map((value, index) => {
                  const colId = model.columns[index]?.id;
                  const isColHighlighted = highlightedId === colId;
                  return (
                    <TableCell
                      key={colId ?? index}
                      className={cn(
                        "text-right font-semibold tabular-nums",
                        isColHighlighted
                          ? "bg-primary/10"
                          : "bg-amber-500/10 dark:bg-amber-400/10",
                      )}
                    >
                      {value}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))
          )}

          <CompareSectionRow colSpan={colSpan}>성과</CompareSectionRow>
          {model.metricRows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="sticky left-0 z-10 border-r bg-card font-medium text-muted-foreground">
                {row.label}
              </TableCell>
              {row.cells.map((cell, index) => {
                const colId = model.columns[index]?.id;
                return (
                  <TableCell
                    key={colId ?? index}
                    className={cn(
                      "text-right tabular-nums",
                      cell.className,
                      highlightedId === colId && "bg-primary/10",
                    )}
                  >
                    {cell.text}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}

          <CompareSectionRow colSpan={colSpan}>
            동일 항목 ({model.sameRows.length})
          </CompareSectionRow>
          {model.sameRows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="sticky left-0 z-10 border-r bg-card text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  {row.label}
                  {renderRowHint?.(row)}
                </span>
              </TableCell>
              {row.values.map((value, index) => {
                const colId = model.columns[index]?.id;
                return (
                  <TableCell
                    key={colId ?? index}
                    className={cn(
                      "text-right text-muted-foreground tabular-nums",
                      highlightedId === colId && "bg-primary/10",
                    )}
                  >
                    {value}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function DailyCompareContent({
  ids,
  anchorId,
  similarity,
  onRemove,
}: {
  ids: readonly string[];
  anchorId?: string;
  similarity?: CompareSimilarityMap;
  onRemove: (id: string, currentIds: readonly string[]) => void;
}) {
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const strategies = useStrategies();
  const detailQueries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["backtests", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<BacktestDetail>(`/backtests/${encodeURIComponent(id)}`, { signal }),
    })),
  });

  const isLoading = detailQueries.some((q) => q.isLoading);
  const failed = detailQueries.find((q) => q.isError);
  const details = detailQueries
    .map((q) => q.data)
    .filter((item): item is BacktestDetail => item !== undefined);

  const seriesQueries = useQueries({
    queries: details.map((detail) => ({
      queryKey: ["backtests", detail.job.id, "series"],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<{ equity: SeriesPoint[] }>(
          `/backtests/${encodeURIComponent(detail.job.id)}/series`,
          { signal },
        ),
      enabled: detail.job.status === "COMPLETED",
      staleTime: 60_000,
    })),
  });

  const strategyIds = new Set(details.map((item) => item.job.strategyId));
  const strategyId = strategyIds.size === 1 ? ([...strategyIds][0] ?? "") : "";
  const strategy = strategies.data?.strategies.find((s) => s.id === strategyId);
  const schemaQuery = useQuery({
    queryKey: ["strategies", strategyId, "schema"],
    queryFn: ({ signal }) =>
      api<{ schema: Record<string, unknown> }>(
        `/strategies/${encodeURIComponent(strategyId)}/schema`,
        { signal },
      ),
    enabled: Boolean(strategyId),
    staleTime: 5 * 60_000,
  });

  const equitySeries = useMemo<CompareEquityInput[]>(
    () =>
      details.map((detail, idx) => ({
        id: detail.job.id,
        initialCash: detail.metrics?.initialCash ?? detail.job.request.capital.initialCash,
        points: seriesQueries[idx]?.data?.equity ?? [],
      })),
    [details, seriesQueries],
  );
  const seriesLoading = seriesQueries.some((q) => q.isLoading);

  if (failed) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          비교할 백테스트 결과를 불러오지 못했습니다.
        </AlertDescription>
      </Alert>
    );
  }
  if (isLoading || details.length < ids.length) {
    return <Skeleton className="h-48 w-full" />;
  }
  if (strategyIds.size > 1) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          동일한 전략의 백테스트 결과만 비교할 수 있습니다.
        </AlertDescription>
      </Alert>
    );
  }

  const specByKey = new Map(
    extractStrategyParams(schemaQuery.data?.schema).map((spec) => [spec.key, spec]),
  );
  const dailySettingKeys: Readonly<Record<string, SettingHelpKey>> = {
    initialCash: "initialCash",
    maxPositions: "maxPositions",
    maxPositionWeightPercent: "maxPositionWeightPercent",
    commissionProfile: "commissionProfile",
    slippageProfile: "slippageProfile",
    randomSeed: "randomSeed",
  };
  const renderDailyHint = (row: CompareSettingRow): React.ReactNode => {
    if (row.key.startsWith("param:")) {
      const spec = specByKey.get(row.key.slice("param:".length));
      return spec ? <ParamHint spec={spec} /> : null;
    }
    const settingKey = dailySettingKeys[row.key];
    return settingKey ? <SettingHint settingKey={settingKey} label={row.label} /> : null;
  };

  const model = buildDailyCompareModel(details, {
    schema: schemaQuery.data?.schema,
    supportsRandomSeed: strategy?.supportsRandomSeed,
    similarity,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center gap-1.5">
          <h2 className="text-base font-semibold sm:text-lg">
            {strategy?.name ?? strategyId} 파라미터 비교
          </h2>
          {strategy ? (
            <StrategyHint name={strategy.name} description={strategy.description} />
          ) : null}
        </div>
        {anchorId ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            기준 1 + 유사 {Math.max(0, model.columns.length - 1)}
            <SimilarityBasisHint />
          </span>
        ) : null}
      </div>
      {anchorId && model.columns.length === 1 ? (
        <Alert>
          <AlertDescription>
            같은 전략의 다른 완료된 백테스트 결과가 없어 기준 결과만 표시합니다.
          </AlertDescription>
        </Alert>
      ) : null}
      {model.columns.length >= 2 ? (
        <BacktestCompareVisualizations
          model={model}
          mode="daily"
          equitySeries={equitySeries}
          seriesLoading={seriesLoading}
          highlightedId={highlightedId}
          onHighlight={setHighlightedId}
        />
      ) : null}
      <CompareTableView
        model={model}
        highlightedId={highlightedId}
        onRemove={(targetId) => onRemove(targetId, ids)}
        renderRowHint={renderDailyHint}
      />
    </div>
  );
}

function CryptoCompareContent({
  ids,
  anchorId,
  similarity,
  onRemove,
}: {
  ids: readonly string[];
  anchorId?: string;
  similarity?: CompareSimilarityMap;
  onRemove: (id: string, currentIds: readonly string[]) => void;
}) {
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const marketsQuery = useQuery({
    queryKey: ["crypto", "markets"],
    queryFn: ({ signal }) =>
      api<{ markets: UpbitKrwMarket[] }>("/crypto/markets", { signal }),
    staleTime: 5 * 60_000,
  });
  const marketByCode = useMemo(
    () => new Map((marketsQuery.data?.markets ?? []).map((m) => [m.market, m])),
    [marketsQuery.data?.markets],
  );

  const runQueries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["crypto", "backtests", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<CryptoRunDetail>(`/crypto/backtests/${encodeURIComponent(id)}`, {
          signal,
        }),
    })),
  });

  const isLoading = runQueries.some((q) => q.isLoading);
  const failed = runQueries.find((q) => q.isError);
  const runs = runQueries
    .map((q) => q.data)
    .filter((item): item is CryptoRunDetail => item !== undefined);

  const equitySeries = useMemo<CompareEquityInput[]>(
    () =>
      runs.map((run) => ({
        id: run.id,
        initialCash: run.request.initialCash,
        points:
          run.result?.equityCurve.map((p) => ({
            tsMs: p.tsMs,
            value: p.equity,
          })) ?? [],
      })),
    [runs],
  );

  if (failed) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          비교할 코인 백테스트 결과를 불러오지 못했습니다.
        </AlertDescription>
      </Alert>
    );
  }
  if (isLoading || runs.length < ids.length) {
    return <Skeleton className="h-48 w-full" />;
  }

  const strategyIds = new Set(runs.map((run) => run.request.strategyId));
  if (strategyIds.size > 1) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          동일한 전략의 백테스트 결과만 비교할 수 있습니다.
        </AlertDescription>
      </Alert>
    );
  }

  const strategyId = runs[0]!.request.strategyId;
  const strategy = CRYPTO_STRATEGIES.find((s) => s.id === strategyId);
  const cryptoSettingKeys: Readonly<Record<string, SettingHelpKey>> = {
    mode: "cryptoMode",
    maxPositions: "cryptoMaxPositions",
    maxPositionWeightPct: "cryptoMaxPositionWeightPct",
    initialCash: "cryptoInitialCash",
    feeBps: "cryptoFeeBps",
    slippageBps: "cryptoSlippageBps",
    maxParticipationPct: "cryptoMaxParticipationPct",
  };
  const renderCryptoHint = (row: CompareSettingRow): React.ReactNode => {
    if (row.key.startsWith("param:")) {
      return (
        <CryptoParamHint
          strategyId={strategyId}
          paramKey={row.key.slice("param:".length)}
          label={row.label}
        />
      );
    }
    const settingKey = cryptoSettingKeys[row.key];
    return settingKey ? <SettingHint settingKey={settingKey} label={row.label} /> : null;
  };
  const model = buildCryptoCompareModel(runs, {
    marketNameOf: (market) => marketByCode.get(market)?.koreanName ?? null,
    similarity,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center gap-1.5">
          <h2 className="text-base font-semibold sm:text-lg">
            {strategy?.name ?? strategyId} 파라미터 비교
          </h2>
          <CryptoStrategyHint strategyId={strategyId} />
        </div>
        {anchorId ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
            기준 1 + 유사 {Math.max(0, model.columns.length - 1)}
            <SimilarityBasisHint />
          </span>
        ) : null}
      </div>
      {anchorId && model.columns.length === 1 ? (
        <Alert>
          <AlertDescription>
            같은 전략의 다른 완료된 코인 백테스트 결과가 없어 기준 결과만 표시합니다.
          </AlertDescription>
        </Alert>
      ) : null}
      {model.columns.length >= 2 ? (
        <BacktestCompareVisualizations
          model={model}
          mode="crypto"
          equitySeries={equitySeries}
          highlightedId={highlightedId}
          onHighlight={setHighlightedId}
        />
      ) : null}
      <CompareTableView
        model={model}
        highlightedId={highlightedId}
        onRemove={(targetId) => onRemove(targetId, ids)}
        renderRowHint={renderCryptoHint}
      />
    </div>
  );
}

/** 동일 전략 백테스트 결과(1~5건)의 설정·성과를 시각화 차트와 표로 비교하는 화면. */
export function BacktestComparePage({ mode = "daily" }: { mode?: CompareMode }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawAnchor = searchParams.get("anchor")?.trim() ?? "";
  const parsedIds = useMemo(
    () => parseCompareIds(searchParams.get("ids")),
    [searchParams],
  );
  // 1건만 ids로 넘어온 경우에도 기준 결과 기반 유사 자동 비교로 연결한다.
  const anchorId = rawAnchor || (parsedIds.length === 1 ? parsedIds[0]! : "");
  const listHref = compareListPath(mode);

  const similarQuery = useQuery({
    queryKey: [mode === "crypto" ? "crypto" : "backtests", anchorId, "similar"],
    queryFn: ({ signal }) =>
      api<SimilarBacktestsResponse>(
        mode === "crypto"
          ? `/crypto/backtests/${encodeURIComponent(anchorId)}/similar?limit=${MAX_COMPARE_COUNT - 1}`
          : `/backtests/${encodeURIComponent(anchorId)}/similar?limit=${MAX_COMPARE_COUNT - 1}`,
        { signal },
      ),
    enabled: Boolean(anchorId),
  });

  const similarity = useMemo<CompareSimilarityMap | undefined>(() => {
    if (!anchorId || !similarQuery.data) return undefined;
    return {
      anchorId,
      byId: new Map(
        similarQuery.data.items.map((item) => [
          item.id,
          { similarityPct: item.similarityPct, breakdown: item.breakdown },
        ]),
      ),
    };
  }, [anchorId, similarQuery.data]);

  const effectiveIds = useMemo(() => {
    if (anchorId) {
      return [
        anchorId,
        ...(similarQuery.data?.items.map((item) => item.id) ?? []),
      ];
    }
    return parsedIds;
  }, [anchorId, parsedIds, similarQuery.data]);

  const handleRemove = (targetId: string, currentIds: readonly string[]) => {
    const next = currentIds.filter((id) => id !== targetId);
    if (next.length < 2) return;
    setSearchParams({ ids: next.join(",") }, { replace: true });
  };

  const invalidCount =
    !anchorId &&
    (parsedIds.length < MIN_COMPARE_COUNT || parsedIds.length > MAX_COMPARE_COUNT);

  return (
    <div className="space-y-3">
      <div>
        <Button variant="ghost" size="sm" className="-ml-2 h-8 px-2" asChild>
          <Link to={listHref}>← 목록으로</Link>
        </Button>
      </div>

      {invalidCount ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            비교할 백테스트를 {MIN_COMPARE_COUNT}~{MAX_COMPARE_COUNT}개 선택해
            주세요.
          </AlertDescription>
        </Alert>
      ) : anchorId && similarQuery.isError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            유사한 백테스트 결과를 불러오지 못했습니다.
          </AlertDescription>
        </Alert>
      ) : anchorId && similarQuery.isLoading ? (
        <Skeleton className="h-48 w-full" />
      ) : mode === "crypto" ? (
        <CryptoCompareContent
          ids={effectiveIds}
          anchorId={anchorId || undefined}
          similarity={similarity}
          onRemove={handleRemove}
        />
      ) : (
        <DailyCompareContent
          ids={effectiveIds}
          anchorId={anchorId || undefined}
          similarity={similarity}
          onRemove={handleRemove}
        />
      )}
    </div>
  );
}
