import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import {
  cryptoBacktestRequestSchema,
  cryptoMaxBacktestDays,
  cryptoRequestMarkets,
  cryptoRequestTargetLabel,
  type CryptoBacktestRequest,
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
import { BacktestEditorShell } from "../backtests/backtest-editor-shell";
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
import { comparePath, similarComparePath } from "../backtests/backtest-compare-model";
import { HistoryResultCard, HistoryResultDetails } from "../backtests/history-result-card";
import { HistoryLayout, HistoryMetricCells, HistoryTable } from "../backtests/history-table";
import { useHistoryTablePreferences } from "../backtests/history-table-preferences";
import { ResultActions } from "../backtests/result-actions";
import { ResultEquityCard } from "../backtests/result-equity-card";
import { ResultHeader } from "../backtests/result-header";
import { ResultMetricCards } from "../backtests/result-metric-cards";
import { useHistoryQueries } from "../backtests/use-history-queries";
import { CryptoParamHint, CryptoStrategyHint, SettingHint } from "../backtests/param-hint";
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

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1 text-sm">
      <div className="flex items-center gap-1">
        <span>{label}</span>
        {hint}
      </div>
      {children}
    </div>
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
                <HistoryTable
                  columns={columns}
                  busy={query?.isPlaceholderData}
                  editing={editing}
                  pageChecked={groupSelection.pageChecked}
                  pageSelectionDisabled={
                    deletion !== null ||
                    Boolean(query?.isPlaceholderData) ||
                    deletableIds.length === 0
                  }
                  onTogglePage={(checked) =>
                    historyEditing.togglePage(group.strategyId, deletableIds, checked)
                  }
                >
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
  const [marketSearch, setMarketSearch] = useState("");
  const [validation, setValidation] = useState("");
  const { query: marketsQuery, byMarket } = useCryptoMarketMap();

  const strategy = getCryptoStrategy(request.strategyId);
  const selectedMarketInfo = byMarket.get(request.market);
  const maxBacktestDays = cryptoMaxBacktestDays(request.timeframe);

  const submit = useMutation({
    mutationFn: (body: CryptoBacktestRequest) =>
      postJson<{ id: string }>("/crypto/backtests", body),
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void navigate(`/backtests/crypto/${encodeURIComponent(id)}`);
    },
  });

  const numberField = (
    label: string,
    value: number,
    update: (n: number) => void,
    step = "1",
    bounds?: { min: number; max?: number },
    hint?: React.ReactNode,
  ) => (
    <Field label={label} hint={hint}>
      <Input
        aria-label={label}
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
    <BacktestEditorShell
      mode="crypto"
      subtitle="업비트 KRW 현물 24시간 확정 분봉을 기준으로 시뮬레이션합니다. 필요한 캔들은 실행 시 자동으로 수집·캐시합니다."
      alerts={
        <ErrorAlert
          error={cloneError || submit.error || (validation ? new Error(validation) : null)}
        />
      }
      strategySection={
        <>
          <Field label="코인 전략" hint={<CryptoStrategyHint strategyId={request.strategyId} />}>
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
            전략 변경 시 지표·손절·익절 파라미터에 해당 전략의 기본값을 적용합니다.{" "}
            {timeframeLabel(request.timeframe)} 기준 최대 기간은{" "}
            {maxBacktestDays.toLocaleString("ko-KR")}일입니다.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            {strategy.fields.map((field) => (
              <div key={field.key}>
                {numberField(
                  field.label,
                  (request.parameters as Record<string, number>)[field.key] ??
                    strategy.defaults[field.key] ??
                    0,
                  (n) => setParam(field.key, n),
                  String(field.step ?? 1),
                  { min: field.min, max: field.max },
                  <CryptoParamHint
                    strategyId={request.strategyId}
                    paramKey={field.key}
                    label={field.label}
                  />,
                )}
              </div>
            ))}
          </div>
        </>
      }
      targetSection={
        <>
          <div className="space-y-3">
            <Field label="실행 모드" hint={<SettingHint settingKey="cryptoMode" label="실행 모드" />}>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={request.mode === "SINGLE" ? "default" : "outline"}
                  onClick={() =>
                    setRequest((prev) => ({
                      ...prev,
                      mode: "SINGLE",
                      markets: undefined,
                      maxPositions: undefined,
                      maxPositionWeightPct: undefined,
                    }))
                  }
                >
                  단일 종목
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={request.mode === "PORTFOLIO" ? "default" : "outline"}
                  onClick={() =>
                    setRequest((prev) => {
                      const defaults =
                        prev.strategyId === "crypto-btc-rs-breakout"
                          ? CRYPTO_MAJOR_MARKETS.filter((m) => m !== "KRW-BTC")
                          : [...CRYPTO_MAJOR_MARKETS];
                      const nextMarkets = prev.markets?.length ? prev.markets : defaults;
                      return {
                        ...prev,
                        mode: "PORTFOLIO",
                        market: nextMarkets[0] ?? prev.market,
                        markets: nextMarkets,
                        maxPositions: prev.maxPositions ?? 5,
                        maxPositionWeightPct: prev.maxPositionWeightPct ?? 20,
                      };
                    })
                  }
                >
                  다종목 포트폴리오
                </Button>
              </div>
            </Field>
            {request.mode === "PORTFOLIO" ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {numberField(
                  "최대 동시 보유 종목 수",
                  request.maxPositions ?? 5,
                  (n) => setRequest((prev) => ({ ...prev, maxPositions: n })),
                  "1",
                  { min: 1, max: 20 },
                  <SettingHint settingKey="cryptoMaxPositions" label="최대 동시 보유 종목 수" />,
                )}
                {numberField(
                  "종목당 최대 비중 (%)",
                  request.maxPositionWeightPct ?? 20,
                  (n) => setRequest((prev) => ({ ...prev, maxPositionWeightPct: n })),
                  "1",
                  { min: 5, max: 100 },
                  <SettingHint settingKey="cryptoMaxPositionWeightPct" label="종목당 최대 비중" />,
                )}
              </div>
            ) : null}
            <Field label={request.mode === "PORTFOLIO" ? "포트폴리오 종목 선택 (2~30개)" : "종목 선택 (업비트 KRW 마켓)"}>
              <div className="flex flex-wrap items-center gap-2">
                {CRYPTO_MAJOR_MARKETS.map((market) => {
                  const selected =
                    request.mode === "PORTFOLIO"
                      ? (request.markets ?? []).includes(market)
                      : request.market === market;
                  return (
                    <Button
                      key={market}
                      type="button"
                      size="sm"
                      variant={selected ? "default" : "outline"}
                      onClick={() => {
                        if (request.mode === "PORTFOLIO") {
                          setRequest((prev) => {
                            const cur = prev.markets ?? [];
                            const next = cur.includes(market)
                              ? cur.filter((m) => m !== market)
                              : [...cur, market];
                            return { ...prev, market: next[0] ?? prev.market, markets: next };
                          });
                        } else {
                          setRequest((prev) => ({ ...prev, market }));
                        }
                      }}
                    >
                      {market}
                    </Button>
                  );
                })}
                {request.mode === "SINGLE" ? (
                  <Input
                    className="w-40"
                    aria-label="마켓 직접 입력"
                    value={request.market}
                    onChange={(e) =>
                      setRequest((prev) => ({ ...prev, market: e.target.value.trim().toUpperCase() }))
                    }
                    placeholder="KRW-BTC"
                  />
                ) : null}
              </div>
            </Field>
            <p className="text-sm text-muted-foreground">
              {request.mode === "PORTFOLIO" ? (
                <>선택 종목 ({cryptoRequestMarkets(request).length}개): {cryptoRequestMarkets(request).join(", ")}</>
              ) : (
                <>
                  선택 종목:{" "}
                  {selectedMarketInfo
                    ? `${selectedMarketInfo.koreanName} (${request.market})`
                    : request.market || "없음"}
                  {selectedMarketInfo?.warning ? (
                    <Badge variant="destructive" className="ml-2">
                      투자유의
                    </Badge>
                  ) : null}
                </>
              )}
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
                    .map((item) => {
                      const activeItem =
                        request.mode === "PORTFOLIO"
                          ? (request.markets ?? []).includes(item.market)
                          : request.market === item.market;
                      return (
                        <button
                          key={item.market}
                          type="button"
                          onClick={() => {
                            if (request.mode === "PORTFOLIO") {
                              setRequest((prev) => {
                                const cur = prev.markets ?? [];
                                const next = cur.includes(item.market)
                                  ? cur.filter((m) => m !== item.market)
                                  : [...cur, item.market];
                                return { ...prev, market: next[0] ?? prev.market, markets: next };
                              });
                            } else {
                              setRequest((prev) => ({ ...prev, market: item.market }));
                            }
                          }}
                          className={cn(
                            "flex items-center justify-between rounded border px-2 py-1 text-left text-xs",
                            activeItem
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
                      );
                    })}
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
        </>
      }
      executionSection={
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {numberField(
              "초기 자금 (원)",
              request.initialCash,
              (n) => setRequest((prev) => ({ ...prev, initialCash: n })),
              "100000",
              { min: 10_000, max: 1e15 },
              <SettingHint settingKey="cryptoInitialCash" label="초기 자금" />,
            )}
            {CRYPTO_RISK_FIELDS.map((field) => (
              <div key={field.key}>
                {numberField(
                  field.label,
                  (request.parameters as Record<string, number>)[field.key] ??
                    strategy.defaults[field.key] ??
                    0,
                  (n) => setParam(field.key, n),
                  String(field.step ?? 1),
                  { min: field.min, max: field.max },
                  <CryptoParamHint
                    strategyId={request.strategyId}
                    paramKey={field.key}
                    label={field.label}
                  />,
                )}
              </div>
            ))}
          </div>
          <div className="space-y-3 border-t pt-4">
            <div>
              <h4 className="text-sm font-semibold">체결 및 비용 가정</h4>
              <p className="text-xs text-muted-foreground">
                수수료와 슬리피지는 수정 가능한 모의 가정이며, 업비트 최소 주문금액 5,000원·호가
                단위·수량 소수 8자리를 적용합니다.
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {numberField(
                "수수료 (bps)",
                request.execution.feeBps,
                (n) => setExecution("feeBps", n),
                "0.5",
                { min: 0, max: 500 },
                <SettingHint settingKey="cryptoFeeBps" label="수수료" />,
              )}
              {numberField(
                "슬리피지 (bps)",
                request.execution.slippageBps,
                (n) => setExecution("slippageBps", n),
                "0.5",
                { min: 0, max: 500 },
                <SettingHint settingKey="cryptoSlippageBps" label="슬리피지" />,
              )}
              {numberField(
                "최대 거래대금 참여율 (%)",
                request.execution.maxParticipationPct,
                (n) => setExecution("maxParticipationPct", n),
                "1",
                { min: 0.5, max: 100 },
                <SettingHint settingKey="cryptoMaxParticipationPct" label="최대 거래대금 참여율" />,
              )}
            </div>
          </div>
        </>
      }
      reviewSection={
        <>
          <dl className="divide-y text-sm">
            {[
              ["전략", strategy.name],
              [
                "대상 마켓",
                request.mode === "PORTFOLIO"
                  ? cryptoRequestTargetLabel(request)
                  : selectedMarketInfo
                    ? `${selectedMarketInfo.koreanName} (${request.market})`
                    : request.market || "미선택",
              ],
              ["봉 주기", timeframeLabel(request.timeframe)],
              ["기간 (UTC)", `${request.startDate} ~ ${request.endDate}`],
              ["초기 자금", formatKrw(request.initialCash)],
              [
                "손절 / 익절",
                `${request.parameters.stopLossPct}% / ${request.parameters.takeProfitPct}%`,
              ],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3 py-2">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-right font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <Button
            className="w-full"
            disabled={submit.isPending}
            onClick={() => {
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
            {submit.isPending ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : null}
            {submit.isPending ? "실행 요청 중…" : "백테스트 실행"}
          </Button>
        </>
      }
    />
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
  const rawEquityPoints = useMemo(
    () =>
      result
        ? result.equityCurve.map((point) => ({ tsMs: point.tsMs, value: point.equity }))
        : [],
    [result],
  );
  const points = useMemo(() => downsampleLttb(rawEquityPoints, 1000), [rawEquityPoints]);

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
          <ResultHeader
            title={getCryptoStrategy(run.request.strategyId).name}
            titleHint={<CryptoStrategyHint strategyId={run.request.strategyId} />}
            status={
              run.status !== "COMPLETED" ? (
                <span className="text-sm text-muted-foreground">
                  {statusLabel[run.status] ?? run.status}
                </span>
              ) : null
            }
            running={isActiveRun(run.status)}
            tradingAction={
              completed && result ? (
                <>
                  <Button
                    variant="outline"
                    onClick={() =>
                      void navigate(`/trading/crypto?source=${encodeURIComponent(run.id)}`)
                    }
                  >
                    이 설정으로 매매 준비
                  </Button>
                  <Button variant="outline" asChild>
                    <Link to={similarComparePath("crypto", run.id)}>유사 결과 비교</Link>
                  </Button>
                </>
              ) : null
            }
            actions={
              isActiveRun(run.status) ? (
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
              )
            }
            metaClassName="max-w-full overflow-x-auto whitespace-nowrap pb-1"
            meta={
              <>
                {marketName ? `${marketName} (${run.request.market})` : run.request.market} ·{" "}
                {timeframeLabel(run.request.timeframe)} · {run.request.startDate} ~{" "}
                {run.request.endDate} · 생성 {formatKstTime(run.createdAtMs)}
              </>
            }
          />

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
          <ResultMetricCards
            items={[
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
              },
              {
                label: "매도 체결 수",
                value: `${result.completedTrades}건`,
              },
            ]}
            footer={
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
            }
          />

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

          <ResultEquityCard
            key={id}
            jobId={id}
            mode="crypto"
            period={{ from: run.request.startDate, to: run.request.endDate }}
            points={points}
            comparisonStrategy={rawEquityPoints}
            initialCash={run.request.initialCash}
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
