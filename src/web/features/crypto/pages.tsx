import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import {
  cryptoBacktestRequestSchema,
  cryptoBlockEvaluationRequestSchema,
  CRYPTO_MAX_BACKTEST_DAYS,
  CRYPTO_MAX_BLOCK_EVALUATION_DAYS,
  splitCryptoDateBlocks,
  type CryptoBacktestRequest,
  type CryptoBlockEvaluationDetail,
  type CryptoBlockEvaluationRequest,
  type CryptoBlockEvaluationSummary,
  type CryptoRunDetail,
  type CryptoRunSummary,
  type CryptoStrategyId,
  type CryptoTimeframe,
  type UpbitKrwMarket,
} from "@shared/crypto";
import {
  CRYPTO_MAJOR_MARKETS,
  CRYPTO_RISK_FIELDS,
  CRYPTO_STRATEGIES,
  getCryptoStrategy,
} from "@shared/crypto-strategies";
import { summarizeCryptoTrades } from "@shared/crypto-trades";
import { downsampleLttb } from "@shared/downsample";
import type { HistoryGroup } from "@shared/schemas/backtest-history";
import { api, isUnavailableApiError, postJson } from "@/lib/api-client";
import {
  formatDuration,
  formatKrw,
  formatNumber,
  formatSignedKrw,
  formatSignedPct,
  pnlClass,
  sharpeClass,
  timeframeLabel,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BacktestBreadcrumbs } from "../backtests/backtest-breadcrumbs";
import { BacktestHeader, NewBacktestButton } from "../backtests/backtest-header";
import { BacktestProgressCard } from "../backtests/backtest-progress-card";
import { useBacktestHistoryExtras } from "../backtests/experiment-api";
import { ExperimentSummary } from "../backtests/experiment-summary";
import {
  HistoryEditActions,
  HistoryPager,
  HistoryStrategyGroup,
  HistoryToolbar,
  historyPeriod,
  useHistoryControls,
} from "../backtests/history-controls";
import { useHistoryEditing, type StrategySelectionRequest } from "../backtests/history-editing";
import { comparePath } from "../backtests/backtest-compare-model";
import { HistoryResultCard, HistoryResultDetails } from "../backtests/history-result-card";
import { HistoryLayout, HistoryMetricCells, HistoryTable } from "../backtests/history-table";
import { useHistoryTablePreferences } from "../backtests/history-table-preferences";
import { ResultActions } from "../backtests/result-actions";
import { EquityChart } from "../backtests/result-charts";
import { ResultBenchmarkComparison } from "../backtests/result-benchmark-comparison";
import { useHistoryQueries } from "../backtests/use-history-queries";
import { CryptoDeleteDialog } from "./crypto-delete-dialog";
import { CryptoReproductionInfo } from "./crypto-reproduction-info";
import { CryptoTradesSection } from "./crypto-trades-section";

const DAY_MS = 86_400_000;
const todayUtc = () => new Date().toISOString().slice(0, 10);
const daysAgoUtc = (days: number) =>
  new Date(Date.parse(`${todayUtc()}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
const isActiveRun = (status: string) => ["COLLECTING", "QUEUED", "RUNNING"].includes(status);

const statusLabel: Record<string, string> = {
  COLLECTING: "분봉 수집 중",
  QUEUED: "대기",
  RUNNING: "실행 중",
  COMPLETED: "",
  FAILED: "실패",
  CANCELLED: "취소됨",
};

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "요청에 실패했습니다.";

function formatKstTime(ms: number): string {
  return new Date(ms + 9 * 3_600_000)
    .toISOString()
    .slice(0, 16)
    .replaceAll("-", ".")
    .replace("T", " ");
}

function CryptoStatusBadge({ status }: { status: string }) {
  if (status === "COMPLETED") return null;
  return (
    <Badge variant={status === "FAILED" ? "destructive" : isActiveRun(status) ? "secondary" : "outline"}>
      {statusLabel[status] ?? status}
    </Badge>
  );
}

function ErrorAlert({ error }: { error: unknown }) {
  return error ? (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{errorText(error)}</AlertDescription>
    </Alert>
  ) : null;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1 text-sm">
      {label}
      {children}
    </label>
  );
}

function useCryptoMarketMap() {
  const query = useQuery({
    queryKey: ["crypto", "markets"],
    queryFn: ({ signal }) => api<{ markets: UpbitKrwMarket[] }>("/crypto/markets", { signal }),
    staleTime: 5 * 60_000,
  });
  const byMarket = useMemo(
    () => new Map((query.data?.markets ?? []).map((item) => [item.market, item])),
    [query.data?.markets],
  );
  return { query, byMarket };
}

function createInitialForm(
  strategyId: CryptoStrategyId = "crypto-donchian-breakout",
): CryptoBacktestRequest {
  const def = getCryptoStrategy(strategyId);
  return cryptoBacktestRequestSchema.parse({
    mode: "SINGLE",
    strategyId,
    market: strategyId === "crypto-btc-rs-breakout" ? "KRW-ETH" : "KRW-BTC",
    timeframe: def.defaultTimeframe,
    startDate: daysAgoUtc(30),
    endDate: todayUtc(),
    initialCash: 10_000_000,
    parameters: { ...def.defaults },
    execution: {
      feeBps: 5,
      slippageBps: 5,
      maxParticipationPct: 10,
    },
  });
}

function toMetricsPct(metrics: CryptoRunSummary["metrics"]) {
  if (!metrics) return undefined;
  return {
    returnPct: metrics.totalReturn * 100,
    cagrPct: null,
    mddPct: metrics.maxDrawdown > 0 ? -metrics.maxDrawdown * 100 : 0,
    trades: metrics.completedTrades,
  };
}

/** 코인 백테스트 이력 목록 화면 — 주식 일봉/분봉 백테스트 목록과 동일한 구조를 따른다. */
export function CryptoBacktestsPage() {
  const navigate = useNavigate();
  const controls = useHistoryControls(true);
  const tablePreferences = useHistoryTablePreferences();
  const columns = tablePreferences.visibleColumns.map((column) => column.id);
  const historyEditing = useHistoryEditing();
  const [deletion, setDeletion] = useState<{ strategyId: string; selection: StrategySelectionRequest; count: number } | null>(null);
  const { byMarket } = useCryptoMarketMap();

  const groups = useQuery({
    queryKey: ["crypto", "backtests", "groups"],
    queryFn: ({ signal }) => api<{ groups: HistoryGroup[] }>("/crypto/backtests/groups", { signal }),
    refetchInterval: 5_000,
  });

  const limit = controls.view === "cards" ? 6 : 10;
  const pages = useHistoryQueries({
    queries: (groups.data?.groups ?? []).map((group) => {
      const offset = (controls.page(group.strategyId) - 1) * limit;
      const excludeIds = historyEditing.excludeIds(group.strategyId);
      const params = new URLSearchParams({
        strategyId: group.strategyId,
        sort: controls.sort,
        dir: controls.dir,
        limit: String(limit),
        offset: String(offset),
      });
      const scope = new URLSearchParams(params);
      scope.delete("offset");
      return {
        placeholderKey: group.strategyId,
        placeholderScope: scope.toString(),
        queryKey: excludeIds.length
          ? ["crypto", "backtests", "history", params.toString(), excludeIds]
          : ["crypto", "backtests", "history", params.toString()],
        queryFn: ({ signal }) =>
          excludeIds.length
            ? api<{ runs: CryptoRunSummary[]; total: number; deletableCount?: number; selectionCount?: number }>(
                "/crypto/backtests/list",
                {
                  method: "POST",
                  body: JSON.stringify({
                    strategyId: group.strategyId,
                    sort: controls.sort,
                    dir: controls.dir,
                    limit,
                    offset,
                    excludeIds,
                  }),
                  signal,
                },
              )
            : api<{ runs: CryptoRunSummary[]; total: number; deletableCount?: number; selectionCount?: number }>(
                `/crypto/backtests?${params}`,
                { signal },
              ),
        enabled: !controls.collapsed(group.strategyId),
        refetchInterval: 5_000,
      };
    }),
  });

  const visibleRuns = pages.flatMap((query, index) =>
    controls.collapsed(groups.data?.groups[index]?.strategyId ?? "")
      ? []
      : (query.data?.runs ?? []),
  );
  const extras = useBacktestHistoryExtras(
    visibleRuns.map((run) => run.id),
    5_000,
    "crypto",
  );
  const extrasById = new Map(extras.data?.summaries.map((item) => [item.jobId, item]) ?? []);

  const corrections = (groups.data?.groups ?? []).flatMap((group, index) => {
    const query = pages[index];
    if (
      !query?.data ||
      query.isPlaceholderData ||
      query.isFetching ||
      controls.collapsed(group.strategyId)
    ) {
      return [];
    }
    const last = Math.max(1, Math.ceil(query.data.total / limit));
    return controls.page(group.strategyId) > last ? [{ id: group.strategyId, page: last }] : [];
  });
  const correctionKey = JSON.stringify(corrections);
  const { correctPages } = controls;
  useEffect(() => {
    const pending = JSON.parse(correctionKey) as Array<{ id: string; page: number }>;
    if (!pending.length) return;
    correctPages(pending);
  }, [correctionKey, correctPages]);

  return (
    <div className="space-y-4">
      <BacktestHeader mode="crypto" actions={<NewBacktestButton mode="crypto" />} />
      <HistoryToolbar controls={controls} intraday onChange={() => historyEditing.clear()} />
      <ErrorAlert error={groups.error} />
      {groups.isLoading ? (
        <p className="text-sm text-muted-foreground">이력을 불러오는 중입니다.</p>
      ) : null}
      {groups.data?.groups.length === 0 ? (
        <p>백테스트가 없습니다. 새 백테스트를 실행해 보세요.</p>
      ) : null}
      {deletion ? (
        <CryptoDeleteDialog
          selection={deletion.selection}
          count={deletion.count}
          onClose={() => setDeletion(null)}
          onDeleted={() => {
            historyEditing.setEditing(deletion.strategyId, false);
            setDeletion(null);
          }}
        />
      ) : null}
      <HistoryLayout columns={columns} view={controls.view}>
        {(groups.data?.groups ?? []).map((group, index) => {
          const query = pages[index];
          const runs =
            controls.collapsed(group.strategyId) || query?.isPlaceholderData
              ? []
              : (query?.data?.runs ?? []);
          const deletableIds = runs
            .filter((run) => !isActiveRun(run.status))
            .map((run) => run.id);
          const excludeIds = historyEditing.excludeIds(group.strategyId);
          const deletableTotal = query?.data?.deletableCount ?? deletableIds.length;
          const selectionCount = query?.data?.selectionCount ?? Math.max(0, deletableTotal - excludeIds.length);
          const groupSelection = historyEditing.forGroup(group.strategyId, deletableIds, deletableTotal, selectionCount);
          const { editing } = groupSelection;
          const strategy = CRYPTO_STRATEGIES.find((item) => item.id === group.strategyId);
          const name = strategy?.name ?? group.strategyId;

          return (
            <HistoryStrategyGroup
              key={group.strategyId}
              name={name}
              description={strategy?.description}
              total={group.total}
              collapsed={controls.collapsed(group.strategyId)}
              actions={
                <HistoryEditActions
                  editing={editing}
                  onEditingChange={(value) => {
                    if (value && controls.collapsed(group.strategyId)) {
                      controls.toggle(group.strategyId);
                    }
                    historyEditing.setEditing(group.strategyId, value);
                  }}
                  total={deletableTotal}
                  selected={groupSelection.count}
                  checked={groupSelection.checked}
                  canCompare={groupSelection.canCompare}
                  pending={deletion !== null}
                  selectionDisabled={query?.isPlaceholderData}
                  onToggleAll={(checked) => historyEditing.toggleAll(group.strategyId, checked)}
                  onCompare={() => {
                    if (groupSelection.compareIds) {
                      void navigate(comparePath("crypto", groupSelection.compareIds));
                    }
                  }}
                  onRemoveSelected={() =>
                    setDeletion({
                      strategyId: group.strategyId,
                      selection: groupSelection.request(),
                      count: groupSelection.count,
                    })
                  }
                />
              }
              onToggle={() => {
                controls.toggle(group.strategyId);
                historyEditing.setEditing(group.strategyId, false);
              }}
            >
              <ErrorAlert error={query?.error} />
              {controls.view === "cards" ? (
                <div
                  data-pagination-content
                  aria-busy={query?.isPlaceholderData}
                  className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr))]"
                >
                  {query?.data?.runs.map((run) => {
                    const marketInfo = byMarket.get(run.request.market);
                    const marketLabel = marketInfo
                      ? `${marketInfo.koreanName} (${run.request.market})`
                      : run.request.market;
                    const runDeletable = !isActiveRun(run.status);
                    return (
                      <div key={run.id} className="min-w-0 max-w-[360px]">
                        <HistoryResultCard
                          id={run.id}
                          mode="crypto"
                          href={`/backtests/crypto/${encodeURIComponent(run.id)}`}
                          period={historyPeriod(run.request.startDate, run.request.endDate)}
                          date={run.createdAtMs}
                          description={`${marketLabel} · ${timeframeLabel(run.request.timeframe)}`}
                          status={
                            run.status === "COMPLETED" ? null : (
                              <CryptoStatusBadge status={run.status} />
                            )
                          }
                          summary={extrasById.get(run.id)}
                          editing={editing}
                          selected={runDeletable && groupSelection.isSelected(run.id)}
                          deletable={runDeletable}
                          selectionDisabled={deletion !== null || query?.isPlaceholderData}
                          onToggle={() => historyEditing.toggleOne(group.strategyId, run.id)}
                          error={run.error}
                          metrics={
                            run.status === "COMPLETED" ? toMetricsPct(run.metrics) : undefined
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <HistoryTable columns={columns} busy={query?.isPlaceholderData}>
                  {query?.data?.runs.map((run) => {
                    const marketInfo = byMarket.get(run.request.market);
                    const pctMetrics =
                      run.status === "COMPLETED" ? toMetricsPct(run.metrics) : undefined;
                    const runDeletable = !isActiveRun(run.status);
                    return (
                      <TableRow key={run.id}>
                        <TableCell className="sticky left-0 z-10 bg-background py-3 align-top whitespace-normal">
                          <div className="flex items-center gap-1 whitespace-nowrap">
                            {editing ? (
                              <>
                                <Checkbox
                                  checked={runDeletable && groupSelection.isSelected(run.id)}
                                  disabled={
                                    !runDeletable ||
                                    deletion !== null ||
                                    query?.isPlaceholderData
                                  }
                                  onCheckedChange={(checked) =>
                                    historyEditing.toggleOne(group.strategyId, run.id, checked)
                                  }
                                  aria-label={`${formatKstTime(run.createdAtMs)} 백테스트 선택`}
                                />
                                <span className="whitespace-nowrap">
                                  {historyPeriod(run.request.startDate, run.request.endDate)}
                                </span>
                              </>
                            ) : (
                              <Link
                                className="whitespace-nowrap underline"
                                to={`/backtests/crypto/${encodeURIComponent(run.id)}`}
                              >
                                {historyPeriod(run.request.startDate, run.request.endDate)}
                              </Link>
                            )}
                          </div>
                          <p
                            className="mt-1 w-max whitespace-nowrap text-muted-foreground"
                            title={run.request.market}
                          >
                            {marketInfo
                              ? `${marketInfo.koreanName} (${run.request.market})`
                              : run.request.market}{" "}
                            · {timeframeLabel(run.request.timeframe)}
                          </p>
                          <HistoryResultDetails
                            id={run.id}
                            mode="crypto"
                            status={
                              run.status === "COMPLETED" ? null : (
                                <CryptoStatusBadge status={run.status} />
                              )
                            }
                            summary={extrasById.get(run.id)}
                            editing={editing}
                          />
                          {run.error ? <p className="text-destructive">{run.error}</p> : null}
                        </TableCell>
                        <HistoryMetricCells
                          columns={columns}
                          values={{
                            return: pctMetrics?.returnPct,
                            mdd: pctMetrics?.mddPct,
                            date: run.createdAtMs,
                            sharpe: run.metrics?.sharpe,
                            validation: extrasById.has(run.id)
                              ? {
                                  count: extrasById.get(run.id)!.validation.experimentCount,
                                  stddev: extrasById.get(run.id)!.validation.returns.sampleStdDev,
                                }
                              : undefined,
                          }}
                        />
                      </TableRow>
                    );
                  })}
                </HistoryTable>
              )}
              {query?.data ? (
                <HistoryPager
                  strategyName={name}
                  page={controls.page(group.strategyId)}
                  total={query.data.total}
                  limit={limit}
                  pending={query.isPlaceholderData}
                  onPage={(page) => {
                    controls.setPage(group.strategyId, page);
                    historyEditing.changePage(group.strategyId);
                  }}
                />
              ) : null}
            </HistoryStrategyGroup>
          );
        })}
      </HistoryLayout>
      <CryptoRecentBlockEvaluations />
      <details className="space-y-3">
        <summary className="cursor-pointer font-semibold">코인 전략 소개</summary>
        <section aria-label="코인 전략" className="space-y-3">
          <div>
            <h3 className="font-semibold">코인 전략</h3>
            <p className="text-sm text-muted-foreground">
              24시간 업비트 KRW 현물 시장의 서로 다른 국면을 검증할 수 있는 기본 전략입니다.
            </p>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {CRYPTO_STRATEGIES.map((strategy) => (
              <Card key={strategy.id}>
                <CardContent className="flex h-full flex-col items-start gap-2 py-4">
                  <p className="text-xs text-muted-foreground">{strategy.regime}</p>
                  <h4 className="font-semibold">{strategy.name}</h4>
                  <p className="text-sm">{strategy.description}</p>
                  <p className="text-sm text-muted-foreground">{strategy.caution}</p>
                  <Button asChild size="sm" variant="outline" className="mt-auto">
                    <Link
                      to={`/backtests/crypto/new?strategy=${encodeURIComponent(strategy.id)}`}
                      aria-label={`${strategy.name} 백테스트`}
                    >
                      이 전략으로 설정
                    </Link>
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>
      </details>
    </div>
  );
}

/** 코인 새 백테스트 설정 화면 — 분봉 새 백테스트 화면과 동일한 입력 흐름을 따른다. */
export function CryptoNewPage() {
  const [search] = useSearchParams();
  const cloneId = search.get("clone");
  const clone = useQuery({
    queryKey: ["crypto", "backtest", cloneId],
    queryFn: ({ signal }) =>
      api<CryptoRunDetail>(`/crypto/backtests/${encodeURIComponent(cloneId ?? "")}`, { signal }),
    enabled: Boolean(cloneId),
  });

  if (cloneId && (!clone.data || isUnavailableApiError(clone.error))) {
    return (
      <div className="space-y-4">
        <BacktestHeader mode="crypto" title="새 백테스트" />
        {clone.error ? (
          <ErrorAlert error={clone.error} />
        ) : (
          <p className="text-sm text-muted-foreground">복제 설정을 불러오는 중입니다.</p>
        )}
      </div>
    );
  }

  const initialRequest = (() => {
    const selected = CRYPTO_STRATEGIES.find((item) => item.id === search.get("strategy"));
    const base = createInitialForm(selected?.id);
    return {
      ...base,
      market: search.get("market")?.trim().toUpperCase() || base.market,
      startDate: search.get("from") || base.startDate,
      endDate: search.get("to") || base.endDate,
    };
  })();

  return (
    <CryptoNewEditor
      key={cloneId ?? `new:${search.toString()}`}
      initialRequest={clone.data?.request ?? initialRequest}
      cloneError={clone.error}
    />
  );
}

function CryptoNewEditor({
  initialRequest,
  cloneError,
}: {
  initialRequest: CryptoBacktestRequest;
  cloneError: unknown;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [request, setRequest] = useState<CryptoBacktestRequest>(initialRequest);
  const [evaluationMode, setEvaluationMode] = useState<"single" | "blocks">("single");
  const [blockDays, setBlockDays] = useState<number>(CRYPTO_MAX_BACKTEST_DAYS);
  const [marketSearch, setMarketSearch] = useState("");
  const [validation, setValidation] = useState("");
  const { query: marketsQuery, byMarket } = useCryptoMarketMap();

  const strategy = getCryptoStrategy(request.strategyId);
  const selectedMarketInfo = byMarket.get(request.market);
  const plannedBlocks = useMemo(
    () =>
      evaluationMode === "blocks"
        ? splitCryptoDateBlocks(request.startDate, request.endDate, Math.max(30, blockDays || 180))
        : [],
    [evaluationMode, request.startDate, request.endDate, blockDays],
  );

  const submit = useMutation({
    mutationFn: (body: CryptoBacktestRequest) =>
      postJson<{ id: string }>("/crypto/backtests", body),
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void navigate(`/backtests/crypto/${encodeURIComponent(id)}`);
    },
  });

  const submitBlocks = useMutation({
    mutationFn: (body: CryptoBlockEvaluationRequest) =>
      postJson<{ id: string }>("/crypto/block-evaluations", body),
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: ["crypto", "block-evaluations"] });
      void navigate(`/backtests/crypto/blocks/${encodeURIComponent(id)}`);
    },
  });

  const numberField = (
    label: string,
    value: number,
    update: (n: number) => void,
    step = "1",
    bounds?: { min: number; max?: number },
  ) => (
    <Field label={label}>
      <Input
        type="number"
        step={step}
        min={bounds?.min}
        max={bounds?.max}
        value={Number.isNaN(value) ? "" : value}
        onChange={(e) => update(e.target.value === "" ? NaN : Number(e.target.value))}
      />
    </Field>
  );

  const setParam = (key: string, value: number) => {
    setRequest(
      (prev) =>
        ({
          ...prev,
          parameters: { ...prev.parameters, [key]: value },
        }) as CryptoBacktestRequest,
    );
  };

  const setExecution = <K extends keyof CryptoBacktestRequest["execution"]>(
    key: K,
    value: number,
  ) => {
    setRequest((prev) => ({
      ...prev,
      execution: { ...prev.execution, [key]: value },
    }));
  };

  return (
    <div className="space-y-4">
      <BacktestHeader mode="crypto" title="새 백테스트" />
      <p className="text-sm text-muted-foreground">
        업비트 KRW 현물 24시간 확정 분봉을 기준으로 시뮬레이션합니다. 필요한 캔들은 실행 시
        자동으로 수집·캐시합니다.
      </p>
      <ErrorAlert
        error={cloneError || submit.error || (validation ? new Error(validation) : null)}
      />

      <div className="space-y-2">
        <Field label="종목 선택 (업비트 KRW 마켓)">
          <div className="flex flex-wrap items-center gap-2">
            {CRYPTO_MAJOR_MARKETS.map((market) => (
              <Button
                key={market}
                type="button"
                size="sm"
                variant={request.market === market ? "default" : "outline"}
                onClick={() => setRequest((prev) => ({ ...prev, market }))}
              >
                {market}
              </Button>
            ))}
            <Input
              className="w-40"
              aria-label="마켓 직접 입력"
              value={request.market}
              onChange={(e) =>
                setRequest((prev) => ({ ...prev, market: e.target.value.trim().toUpperCase() }))
              }
              placeholder="KRW-BTC"
            />
          </div>
        </Field>
        <p className="text-sm text-muted-foreground">
          선택 종목:{" "}
          {selectedMarketInfo
            ? `${selectedMarketInfo.koreanName} (${request.market})`
            : request.market || "없음"}
          {selectedMarketInfo?.warning ? (
            <Badge variant="destructive" className="ml-2">
              투자유의
            </Badge>
          ) : null}
        </p>
        <details className="pt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground">
            업비트 전체 원화 마켓에서 검색
          </summary>
          <Input
            className="mt-2"
            aria-label="업비트 마켓 검색"
            placeholder="한글명 또는 마켓 코드 검색 (예: 비트코인, SOL)"
            value={marketSearch}
            onChange={(e) => setMarketSearch(e.target.value)}
          />
          {marketsQuery.isError ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              마켓 조회 실패: {errorText(marketsQuery.error)}
            </p>
          ) : null}
          {marketsQuery.data ? (
            <div className="mt-2 grid max-h-48 grid-cols-2 gap-1.5 overflow-auto sm:grid-cols-3 lg:grid-cols-4">
              {marketsQuery.data.markets
                .filter((item) =>
                  `${item.market} ${item.koreanName} ${item.englishName}`
                    .toLowerCase()
                    .includes(marketSearch.trim().toLowerCase()),
                )
                .map((item) => (
                  <button
                    key={item.market}
                    type="button"
                    onClick={() => setRequest((prev) => ({ ...prev, market: item.market }))}
                    className={cn(
                      "flex items-center justify-between rounded border px-2 py-1 text-left text-xs",
                      request.market === item.market
                        ? "border-primary bg-accent"
                        : "border-border hover:bg-muted",
                    )}
                  >
                    <span className="truncate">
                      {item.koreanName} ({item.market})
                    </span>
                    {item.warning ? (
                      <Badge variant="destructive" className="ml-1 shrink-0 text-[10px]">
                        유의
                      </Badge>
                    ) : null}
                  </button>
                ))}
            </div>
          ) : null}
        </details>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="시작일 (UTC)">
          <Input
            type="date"
            max={todayUtc()}
            value={request.startDate}
            onChange={(e) => setRequest((prev) => ({ ...prev, startDate: e.target.value }))}
          />
        </Field>
        <Field label="종료일 (UTC)">
          <Input
            type="date"
            max={todayUtc()}
            value={request.endDate}
            onChange={(e) => setRequest((prev) => ({ ...prev, endDate: e.target.value }))}
          />
        </Field>
        <Field label="봉 주기">
          <Select
            value={request.timeframe}
            onValueChange={(value) =>
              setRequest((prev) => ({ ...prev, timeframe: value as CryptoTimeframe }))
            }
          >
            <SelectTrigger className="h-9 w-full rounded-md bg-background px-3" aria-label="봉 주기">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {strategy.timeframes.map((tf) => (
                <SelectItem key={tf} value={tf}>
                  {timeframeLabel(tf)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      {request.timeframe === "5m" || request.timeframe === "15m" ? (
        <Alert role="status">
          <AlertDescription>
            {timeframeLabel(request.timeframe)} 주기는 거래 빈도가 높아 수수료·슬리피지 부담이 크게
            누적됩니다. 1시간봉(1h) 이상 사용을 권장합니다.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardContent className="space-y-3 py-4">
          <Field label="코인 전략">
            <Select
              value={request.strategyId}
              onValueChange={(value) => {
                const next = CRYPTO_STRATEGIES.find((item) => item.id === value);
                if (!next) return;
                setRequest(
                  (prev) =>
                    ({
                      ...prev,
                      strategyId: next.id,
                      market:
                        next.id === "crypto-btc-rs-breakout" && prev.market === "KRW-BTC"
                          ? "KRW-ETH"
                          : prev.market,
                      timeframe: next.defaultTimeframe,
                      parameters: { ...next.defaults },
                    }) as CryptoBacktestRequest,
                );
                setValidation("");
              }}
            >
              <SelectTrigger className="w-full" aria-label="코인 전략">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CRYPTO_STRATEGIES.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name} ({item.regime})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <p className="text-sm">
            {strategy.entry} {strategy.exit}
          </p>
          <p className="text-sm text-muted-foreground">{strategy.caution}</p>
          <p className="text-xs text-muted-foreground">
            전략 변경 시 지표·손절·익절 파라미터에 해당 전략의 기본값을 적용합니다. 최대 기간은{" "}
            {CRYPTO_MAX_BACKTEST_DAYS}일입니다.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            {[...strategy.fields, ...CRYPTO_RISK_FIELDS].map((field) => (
              <div key={field.key}>
                {numberField(
                  field.label,
                  (request.parameters as Record<string, number>)[field.key] ??
                    strategy.defaults[field.key] ??
                    0,
                  (n) => setParam(field.key, n),
                  String(field.step ?? 1),
                  { min: field.min, max: field.max },
                )}
              </div>
            ))}
            {numberField(
              "초기 자금 (원)",
              request.initialCash,
              (n) => setRequest((prev) => ({ ...prev, initialCash: n })),
              "100000",
              { min: 10_000, max: 1e15 },
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 py-4">
          <h3 className="font-semibold">체결 및 비용 가정</h3>
          <p className="text-sm text-muted-foreground">
            수수료와 슬리피지는 수정 가능한 모의 가정이며, 업비트 최소 주문금액 5,000원·호가
            단위·수량 소수 8자리를 적용합니다.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            {numberField(
              "수수료 (bps)",
              request.execution.feeBps,
              (n) => setExecution("feeBps", n),
              "0.5",
              { min: 0, max: 500 },
            )}
            {numberField(
              "슬리피지 (bps)",
              request.execution.slippageBps,
              (n) => setExecution("slippageBps", n),
              "0.5",
              { min: 0, max: 500 },
            )}
            {numberField(
              "최대 거래대금 참여율 (%)",
              request.execution.maxParticipationPct,
              (n) => setExecution("maxParticipationPct", n),
              "1",
              { min: 0.5, max: 100 },
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3 py-4">
          <h3 className="font-semibold">실행 방식</h3>
          <div
            role="radiogroup"
            aria-label="실행 방식"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {(
              [
                {
                  mode: "single" as const,
                  title: "단일 백테스트",
                  meta: `최대 ${CRYPTO_MAX_BACKTEST_DAYS}일`,
                  summary: "자산 곡선·체결 내역과 비용 민감도(Gross · Net · 슬리피지 2배)를 확인합니다.",
                },
                {
                  mode: "blocks" as const,
                  title: "다중 블록 평가",
                  meta: `최대 ${CRYPTO_MAX_BLOCK_EVALUATION_DAYS.toLocaleString("ko-KR")}일`,
                  summary: "장기간을 N일 블록으로 분할해 평균 수익률·기간 편차(SD)·플러스 블록 수를 집계합니다.",
                },
              ] as const
            ).map((option) => {
              const selected = evaluationMode === option.mode;
              return (
                <button
                  key={option.mode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setEvaluationMode(option.mode);
                    setValidation("");
                  }}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors",
                    selected
                      ? "border-primary bg-accent ring-1 ring-primary"
                      : "border-border hover:bg-muted",
                  )}
                >
                  <div className="flex w-full flex-wrap items-center justify-between gap-1">
                    <span className="text-sm font-semibold">{option.title}</span>
                    <Badge variant={selected ? "default" : "secondary"} className="text-[11px]">
                      {option.meta}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{option.summary}</p>
                </button>
              );
            })}
          </div>
          {evaluationMode === "blocks" ? (
            <div className="grid gap-3 pt-1 sm:grid-cols-3">
              {numberField(
                "블록 길이 (일)",
                blockDays,
                (n) => setBlockDays(n),
                "30",
                { min: 30, max: CRYPTO_MAX_BACKTEST_DAYS },
              )}
              <div className="flex items-end text-sm text-muted-foreground sm:col-span-2">
                {plannedBlocks.length > 0
                  ? `${request.startDate} ~ ${request.endDate} 구간을 ${plannedBlocks.length}개 블록으로 분할 실행합니다.`
                  : "유효한 시작일과 종료일을 입력하세요."}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Button
        disabled={submit.isPending || submitBlocks.isPending}
        onClick={() => {
          if (evaluationMode === "blocks") {
            const parsed = cryptoBlockEvaluationRequestSchema.safeParse({
              ...request,
              blockDays,
            });
            if (!parsed.success) {
              setValidation(parsed.error.issues.map((issue) => issue.message).join(" · "));
              return;
            }
            if (parsed.data.endDate > todayUtc()) {
              setValidation("종료일은 오늘(UTC)을 초과할 수 없습니다.");
              return;
            }
            setValidation("");
            submitBlocks.mutate(parsed.data);
            return;
          }
          const parsed = cryptoBacktestRequestSchema.safeParse(request);
          if (!parsed.success) {
            setValidation(parsed.error.issues.map((issue) => issue.message).join(" · "));
            return;
          }
          if (parsed.data.endDate > todayUtc()) {
            setValidation("종료일은 오늘(UTC)을 초과할 수 없습니다.");
            return;
          }
          setValidation("");
          submit.mutate(parsed.data);
        }}
      >
        {submit.isPending || submitBlocks.isPending ? (
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
        ) : null}
        {submit.isPending || submitBlocks.isPending
          ? "실행 요청 중…"
          : evaluationMode === "blocks"
            ? "다중 블록 평가 실행"
            : "백테스트 실행"}
      </Button>
    </div>
  );
}

/** 코인 백테스트 상세 화면 — 주식 분봉 상세 화면과 동일한 헤더·KPI·차트·거래표·재현 정보를 사용한다. */
export function CryptoBacktestDetailPage() {
  const { id = "" } = useParams();
  return <CryptoBacktestDetail key={id} id={id} />;
}

function CryptoBacktestDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const { byMarket } = useCryptoMarketMap();
  const path = `/crypto/backtests/${encodeURIComponent(id)}`;

  const detail = useQuery({
    queryKey: ["crypto", "backtest", id],
    queryFn: ({ signal }) => api<CryptoRunDetail>(path, { signal }),
    refetchInterval: (query) =>
      !query.state.data || isActiveRun(query.state.data.status) ? 2_000 : false,
    refetchIntervalInBackground: false,
  });

  const cancel = useMutation({
    mutationFn: () => api<void>(path, { method: "DELETE" }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["crypto", "backtest", id] });
      await client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
    },
  });

  const clone = useMutation({
    mutationFn: () => postJson<{ id: string }>(`${path}/clone`, {}),
    onSuccess: ({ id: nextId }) => {
      void client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void navigate(`/backtests/crypto/${encodeURIComponent(nextId)}`);
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const run = detail.data;
  const result = run?.result;
  const marketInfo = run ? byMarket.get(run.request.market) : undefined;
  const marketName = marketInfo?.koreanName;
  const completed = run?.status === "COMPLETED";

  const tradeSummary = useMemo(
    () => (run && result ? summarizeCryptoTrades(result, run.request) : null),
    [result, run],
  );
  const points = useMemo(
    () =>
      result
        ? downsampleLttb(
            result.equityCurve.map((point) => ({ tsMs: point.tsMs, value: point.equity })),
            1000,
          )
        : [],
    [result],
  );

  const returnPct = result ? result.totalReturn * 100 : null;
  const mddPct = result ? (result.maxDrawdown > 0 ? -result.maxDrawdown * 100 : 0) : null;
  const pnl = run && result ? result.finalEquity - run.request.initialCash : null;

  return (
    <div className="min-w-0 space-y-4">
      <BacktestBreadcrumbs jobId={id} mode="crypto" />
      {detail.isLoading ? (
        <div role="status" aria-label="백테스트 불러오는 중" className="space-y-3">
          <Skeleton className="h-10 w-1/2" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : null}
      <ErrorAlert
        error={
          detail.error || cancel.error || clone.error || (run?.error ? new Error(run.error) : null)
        }
      />

      {run ? (
        <>
          <header className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">
                {getCryptoStrategy(run.request.strategyId).name}
              </h2>
              {run.status !== "COMPLETED" ? (
                <span className="text-sm text-muted-foreground">
                  {statusLabel[run.status] ?? run.status}
                </span>
              ) : null}
              {completed && result ? (
                <Button
                  variant="outline"
                  onClick={() =>
                    void navigate(`/trading/crypto?source=${encodeURIComponent(run.id)}`)
                  }
                >
                  이 설정으로 매매 준비
                </Button>
              ) : null}
              <div
                className={cn(
                  "flex flex-wrap items-center gap-2",
                  isActiveRun(run.status) ? "ml-auto" : "w-full justify-end sm:ml-auto sm:w-auto",
                )}
              >
                {isActiveRun(run.status) ? (
                  <Button
                    variant="outline"
                    className="h-11"
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate()}
                  >
                    실행 취소
                  </Button>
                ) : (
                  <ResultActions
                    onClone={() => clone.mutate()}
                    clonePending={clone.isPending}
                    reconfigureHref={`/backtests/crypto/new?clone=${encodeURIComponent(run.id)}`}
                    exportHref={
                      completed && result
                        ? `/api/v1/crypto/backtests/${encodeURIComponent(run.id)}/export`
                        : undefined
                    }
                    onDelete={() => setDeleteOpen(true)}
                  />
                )}
              </div>
            </div>
            <p
              className="max-w-full overflow-x-auto whitespace-nowrap pb-1 text-sm text-muted-foreground"
              aria-label="백테스트 실행 정보"
            >
              {marketName ? `${marketName} (${run.request.market})` : run.request.market} ·{" "}
              {timeframeLabel(run.request.timeframe)} · {run.request.startDate} ~{" "}
              {run.request.endDate} · 생성 {formatKstTime(run.createdAtMs)}
            </p>
          </header>

          {isActiveRun(run.status) && !detail.isError ? (
            <BacktestProgressCard
              label={cancel.isPending ? "취소 요청 중" : (statusLabel[run.status] ?? run.status)}
            >
              <p className="text-xs text-muted-foreground">
                {run.status === "COLLECTING"
                  ? "업비트 확정 분봉을 확인하고 필요한 데이터를 수집하고 있습니다."
                  : run.status === "QUEUED"
                    ? "실행 순서를 기다리고 있습니다."
                    : "확정 분봉으로 전략을 계산하고 있습니다."}
              </p>
            </BacktestProgressCard>
          ) : null}
        </>
      ) : null}

      {completed && run && result && tradeSummary ? (
        <>
          <section
            aria-label="성과 요약"
            className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
          >
            {[
              {
                label: "누적 수익률",
                value: formatSignedPct(returnPct),
                className: pnlClass(returnPct),
              },
              { label: "손익", value: formatSignedKrw(pnl), className: pnlClass(pnl) },
              { label: "MDD", value: formatSignedPct(mddPct), className: pnlClass(mddPct) },
              {
                label: "Sharpe",
                value: formatNumber(result.sharpe),
                className: sharpeClass(result.sharpe),
              },
              {
                label: "승률 (매도 체결 기준)",
                value:
                  result.completedTrades === 0
                    ? "—"
                    : `${(result.winRate * 100).toFixed(1)}%`,
                className: "",
              },
              {
                label: "매도 체결 수",
                value: `${result.completedTrades}건`,
                className: "",
              },
            ].map((card) => (
              <Card key={card.label}>
                <CardContent className="px-4 py-3">
                  <p className="text-xs text-muted-foreground">{card.label}</p>
                  <p className={cn("break-words text-lg font-semibold tabular-nums", card.className)}>
                    {card.value}
                  </p>
                </CardContent>
              </Card>
            ))}
            <Card className="col-span-full">
              <CardContent className="grid grid-cols-2 gap-4 px-4 py-3" aria-label="비용 및 보유기간">
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">누적 수수료</p>
                  <p className="break-words text-lg font-semibold tabular-nums">
                    {formatKrw(result.totalFees)}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    수수료 {run.request.execution.feeBps}bp · 슬리피지{" "}
                    {run.request.execution.slippageBps}bp (체결가 반영)
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">평균 보유</p>
                  <p className="text-lg font-semibold tabular-nums">
                    {tradeSummary.averageHoldingMs === null
                      ? "—"
                      : formatDuration(tradeSummary.averageHoldingMs)}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">매도 체결 기준</p>
                </div>
              </CardContent>
            </Card>
          </section>

          {result.costSensitivity ? (
            <Card aria-label="비용 민감도 비교">
              <CardHeader>
                <CardTitle className="text-base">비용 민감도 비교 (Gross · Net · 슬리피지 2배)</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>시나리오</TableHead>
                      <TableHead className="text-right">수수료 / 슬리피지</TableHead>
                      <TableHead className="text-right">수익률</TableHead>
                      <TableHead className="text-right">MDD</TableHead>
                      <TableHead className="text-right">Sharpe</TableHead>
                      <TableHead className="text-right">매도 체결</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(
                      [
                        { label: "비용 전 (Gross)", data: result.costSensitivity.gross },
                        { label: "기본 가정 (Net)", data: result.costSensitivity.net },
                        { label: "슬리피지 2배", data: result.costSensitivity.doubleSlippage },
                      ] as const
                    ).map(({ label, data }) => {
                      const retPct = data.totalReturn * 100;
                      const mddVal = -data.maxDrawdown * 100;
                      return (
                        <TableRow key={label}>
                          <TableCell className="font-medium">{label}</TableCell>
                          <TableCell className="text-right tabular-nums text-muted-foreground">
                            {data.feeBps}bp / {data.slippageBps}bp
                          </TableCell>
                          <TableCell className={cn("text-right font-semibold tabular-nums", pnlClass(retPct))}>
                            {formatSignedPct(retPct)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", pnlClass(mddVal))}>
                            {formatSignedPct(mddVal)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", sharpeClass(data.sharpe))}>
                            {formatNumber(data.sharpe)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {data.completedTrades}건
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : null}

          <ExperimentSummary jobId={id} mode="crypto" />

          <EquityChart
            points={points}
            formatTimestamp={formatKstTime}
            formatTick={(ts) =>
              formatKstTime(ts).slice(
                run.request.startDate === run.request.endDate ? 11 : 5,
                run.request.startDate === run.request.endDate ? 16 : 10,
              )
            }
            summary={`초기 ${formatKrw(run.request.initialCash)} → 최종 ${formatKrw(result.finalEquity)} (${formatSignedPct(returnPct)})${
              result.equityCurve.length > points.length
                ? ` · ${result.equityCurve.length.toLocaleString("ko-KR")}포인트를 ${points.length}포인트로 축약 표시`
                : ""
            }`}
          />

          <ResultBenchmarkComparison
            key={id}
            jobId={id}
            mode="crypto"
            period={{ from: run.request.startDate, to: run.request.endDate }}
            strategy={points}
            initialCash={run.request.initialCash}
          />

          <CryptoTradesSection result={result} request={run.request} marketName={marketName} />

          <CryptoReproductionInfo run={run} />

          <Card aria-label="시세 및 체결 참고">
            <CardHeader>
              <CardTitle className="text-base">시세 및 체결 참고</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-muted-foreground">
              {tradeSummary.openPosition ? (
                <p role="alert" className="text-destructive">
                  미청산 수량{" "}
                  {tradeSummary.openPosition.quantity.toLocaleString("ko-KR", {
                    maximumFractionDigits: 8,
                  })}
                  개 · 미청산 손익은 최종 자산에 포함되며 승률과 매도 체결 수에서는 제외됩니다.
                </p>
              ) : null}
              <ul className="list-disc space-y-2 pl-4">
                {result.warnings.map((warning) => (
                  <li role="alert" key={warning}>
                    {warning}
                  </li>
                ))}
                <li>
                  업비트 KRW 현물 24시간 확정 분봉 종가로 신호를 만들고 다음 확정 봉 시가 기준으로
                  체결을 모사합니다.
                </li>
                <li>
                  거래 표의 비용은 매수·매도 수수료 합계이며, 슬리피지는 체결가에 이미 반영되어
                  있습니다.
                </li>
                <li>
                  백테스트 기간은 UTC 일자 기준이며 화면 시각은 한국 표준시(KST)로 표시합니다.
                </li>
              </ul>
              <p>
                전략 버전 v{run.strategyVersion} ·{" "}
                {result.processedBars.toLocaleString("ko-KR")}개 분봉 처리
              </p>
            </CardContent>
          </Card>
        </>
      ) : null}

      {deleteOpen ? (
        <CryptoDeleteDialog
          ids={[id]}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => {
            client.removeQueries({ queryKey: ["crypto", "backtest", id], exact: true });
            setDeleteOpen(false);
            void navigate("/backtests/crypto");
          }}
        />
      ) : null}
    </div>
  );
}

function CryptoRecentBlockEvaluations() {
  const query = useQuery({
    queryKey: ["crypto", "block-evaluations"],
    queryFn: ({ signal }) =>
      api<{ evaluations: CryptoBlockEvaluationSummary[] }>("/crypto/block-evaluations", { signal }),
  });
  const items = query.data?.evaluations ?? [];
  if (items.length === 0) return null;

  return (
    <Card aria-label="최근 다중 블록 평가">
      <CardHeader>
        <CardTitle className="text-base">최근 다중 블록 평가</CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>전략 · 종목 · 주기</TableHead>
              <TableHead>구간 (블록)</TableHead>
              <TableHead className="text-right">평균 수익률</TableHead>
              <TableHead className="text-right">기간 SD</TableHead>
              <TableHead className="text-right">플러스 블록</TableHead>
              <TableHead className="text-right">상태</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.slice(0, 10).map((item) => (
              <TableRow key={item.id}>
                <TableCell>
                  <Link
                    to={`/backtests/crypto/blocks/${encodeURIComponent(item.id)}`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    {getCryptoStrategy(item.request.strategyId).name} · {item.request.market} ·{" "}
                    {timeframeLabel(item.request.timeframe)}
                  </Link>
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {item.request.startDate} ~ {item.request.endDate} ({item.totalBlocks}×
                  {item.request.blockDays}일)
                </TableCell>
                <TableCell
                  className={cn(
                    "text-right tabular-nums",
                    item.summary ? pnlClass(item.summary.avgReturn * 100) : "",
                  )}
                >
                  {item.summary ? formatSignedPct(item.summary.avgReturn * 100) : "—"}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {item.summary ? `${(item.summary.stdDevReturn * 100).toFixed(2)}%p` : "—"}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {item.summary
                    ? `${item.summary.positiveBlocks}/${item.summary.blockCount}`
                    : `${item.completedBlocks}/${item.totalBlocks}`}
                </TableCell>
                <TableCell className="text-right text-xs text-muted-foreground">
                  {statusLabel[item.status] ?? item.status}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/** 코인 다중 블록 분할 평가(180일×N블록) 상세 화면. */
export function CryptoBlockEvaluationPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const path = `/crypto/block-evaluations/${encodeURIComponent(id)}`;

  const detail = useQuery({
    queryKey: ["crypto", "block-evaluation", id],
    queryFn: ({ signal }) => api<CryptoBlockEvaluationDetail>(path, { signal }),
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      return st === "QUEUED" || st === "RUNNING" ? 2000 : false;
    },
  });

  const cancel = useMutation({
    mutationFn: () => postJson<CryptoBlockEvaluationDetail>(`${path}/cancel`, {}),
    onSuccess: (next) => {
      client.setQueryData(["crypto", "block-evaluation", id], next);
      void client.invalidateQueries({ queryKey: ["crypto", "block-evaluations"] });
    },
  });

  const remove = useMutation({
    mutationFn: () => api(path, { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["crypto", "block-evaluations"] });
      toast.success("다중 블록 평가를 삭제했습니다.");
      void navigate("/backtests/crypto");
    },
  });

  const evaluation = detail.data;
  const active = evaluation?.status === "QUEUED" || evaluation?.status === "RUNNING";
  const result = evaluation?.result ?? null;

  return (
    <div className="space-y-4">
      <BacktestHeader mode="crypto" title="다중 블록 평가" />
      <ErrorAlert error={detail.error || cancel.error || remove.error} />
      {!evaluation && detail.isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : evaluation ? (
        <>
          <header className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xl font-semibold">
                {getCryptoStrategy(evaluation.request.strategyId).name} · 다중 블록 평가
              </h2>
              <p className="text-sm text-muted-foreground">
                {evaluation.request.market} · {timeframeLabel(evaluation.request.timeframe)} ·{" "}
                {evaluation.request.startDate} ~ {evaluation.request.endDate} (
                {evaluation.totalBlocks}블록 × {evaluation.request.blockDays}일)
                {evaluation.request.parameters.btcRegimeEmaDays > 0
                  ? ` · BTC 일봉 EMA ${evaluation.request.parameters.btcRegimeEmaDays}일 게이트`
                  : ""}
              </p>
            </div>
            <div className="flex gap-2">
              {active ? (
                <Button variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
                  평가 취소
                </Button>
              ) : (
                <Button variant="outline" disabled={remove.isPending} onClick={() => remove.mutate()}>
                  삭제
                </Button>
              )}
            </div>
          </header>

          {active ? (
            <BacktestProgressCard
              label={`블록 평가 진행 중 (${evaluation.completedBlocks}/${evaluation.totalBlocks})`}
            >
              <p className="text-xs text-muted-foreground">
                각 블록의 확정 캔들과 비용 스트레스(Gross·Net·슬리피지 2배)를 계산하고 있습니다.
              </p>
            </BacktestProgressCard>
          ) : null}

          {evaluation.error ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{evaluation.error}</AlertDescription>
            </Alert>
          ) : null}

          {result ? (
            <>
              <section
                aria-label="다중 블록 요약"
                className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
              >
                {[
                  {
                    label: "블록 평균 수익률 (Net)",
                    value: formatSignedPct(result.avgReturn * 100),
                    className: pnlClass(result.avgReturn * 100),
                  },
                  {
                    label: "기간 편차 (SD)",
                    value: `${(result.stdDevReturn * 100).toFixed(2)}%p`,
                    className: "",
                  },
                  {
                    label: "플러스 블록",
                    value: `${result.positiveBlocks}/${result.blockCount}`,
                    className: "",
                  },
                  {
                    label: "최악 MDD",
                    value: formatSignedPct(-result.worstDrawdown * 100),
                    className: pnlClass(-result.worstDrawdown * 100),
                  },
                  {
                    label: "평균 Gross",
                    value: formatSignedPct(result.avgGrossReturn * 100),
                    className: pnlClass(result.avgGrossReturn * 100),
                  },
                  {
                    label: `평균 슬리피지 ${result.doubleSlippageBps}bp`,
                    value: formatSignedPct(result.avgDoubleSlippageReturn * 100),
                    className: pnlClass(result.avgDoubleSlippageReturn * 100),
                  },
                ].map((card) => (
                  <Card key={card.label}>
                    <CardContent className="px-4 py-3">
                      <p className="text-xs text-muted-foreground">{card.label}</p>
                      <p className={cn("text-lg font-semibold tabular-nums", card.className)}>
                        {card.value}
                      </p>
                    </CardContent>
                  </Card>
                ))}
              </section>

              <Card aria-label="블록별 상세 성과">
                <CardHeader>
                  <CardTitle className="text-base">
                    블록별 성과 ({result.blockCount}개 블록 · 평균 거래 {result.avgTrades.toFixed(1)}건)
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>블록</TableHead>
                        <TableHead>기간 (UTC)</TableHead>
                        <TableHead className="text-right">Net</TableHead>
                        <TableHead className="text-right">Gross</TableHead>
                        <TableHead className="text-right">슬리피지 {result.doubleSlippageBps}bp</TableHead>
                        <TableHead className="text-right">MDD</TableHead>
                        <TableHead className="text-right">Sharpe</TableHead>
                        <TableHead className="text-right">거래</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.blocks.map((b) => (
                        <TableRow key={b.index}>
                          <TableCell className="font-medium">B{String(b.index).padStart(2, "0")}</TableCell>
                          <TableCell className="text-muted-foreground">
                            {b.startDate} ~ {b.endDate} ({b.days}일)
                          </TableCell>
                          <TableCell className={cn("text-right font-semibold tabular-nums", pnlClass(b.totalReturn * 100))}>
                            {formatSignedPct(b.totalReturn * 100)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", pnlClass(b.grossReturn * 100))}>
                            {formatSignedPct(b.grossReturn * 100)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", pnlClass(b.doubleSlippageReturn * 100))}>
                            {formatSignedPct(b.doubleSlippageReturn * 100)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", pnlClass(-b.maxDrawdown * 100))}>
                            {formatSignedPct(-b.maxDrawdown * 100)}
                          </TableCell>
                          <TableCell className={cn("text-right tabular-nums", sharpeClass(b.sharpe))}>
                            {formatNumber(b.sharpe)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{b.completedTrades}건</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
