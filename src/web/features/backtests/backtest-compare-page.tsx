import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import type { CryptoRunDetail, UpbitKrwMarket } from "@shared/crypto";
import { CRYPTO_STRATEGIES } from "@shared/crypto-strategies";
import type { IntradayRun } from "@shared/schemas/intraday";
import { INTRADAY_STRATEGIES } from "@shared/schemas/intraday-strategies";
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
import { useStockNames } from "@/lib/use-stock-names";
import { cn } from "@/lib/utils";
import { useStrategies, type BacktestDetail } from "./api";
import {
  buildCryptoCompareModel,
  buildDailyCompareModel,
  buildIntradayCompareModel,
  compareListPath,
  parseCompareIds,
  type CompareMode,
  type CompareTableModel,
} from "./backtest-compare-model";
import { MAX_COMPARE_COUNT, MIN_COMPARE_COUNT } from "./history-editing";

function shortDateTime(tsMs: number): string {
  return formatDateTime(tsMs).replace(/^\d{2}/, "");
}

function CompareTableView({
  model,
  onRemove,
}: {
  model: CompareTableModel;
  onRemove?: (id: string) => void;
}) {
  const colSpan = model.columns.length + 1;
  const removable = Boolean(onRemove) && model.columns.length > MIN_COMPARE_COUNT;

  return (
    <div className="rounded-lg border bg-card">
      <Table
        aria-label="백테스트 파라미터 비교"
        className="w-max min-w-full text-xs [&_td]:px-1 [&_td]:py-1.5 [&_th]:h-auto [&_th]:px-1 [&_th]:py-1.5 sm:[&_td]:px-2 sm:[&_th]:px-2"
      >
        <TableHeader>
          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableHead className="sticky left-0 z-10 border-r bg-card text-left text-muted-foreground">
              항목
            </TableHead>
            {model.columns.map((column) => (
              <TableHead key={column.id} className="text-right align-top">
                <div className="inline-flex items-start justify-end gap-1">
                  <div className="text-right leading-tight">
                    <Link
                      to={column.href}
                      className="font-semibold text-foreground underline"
                    >
                      {shortDateTime(column.createdAtMs)}
                    </Link>
                    <div className="font-normal text-muted-foreground tabular-nums">
                      {column.period}
                    </div>
                  </div>
                  {removable ? (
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
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableCell
              colSpan={colSpan}
              className="font-semibold text-foreground"
            >
              차이 항목 ({model.diffRows.length})
            </TableCell>
          </TableRow>
          {model.diffRows.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={colSpan}
                className="py-3 text-center text-muted-foreground"
              >
                선택한 실행들의 모든 설정이 동일합니다.
              </TableCell>
            </TableRow>
          ) : (
            model.diffRows.map((row) => (
              <TableRow
                key={row.key}
                data-diff-row="true"
                className="bg-amber-500/10 hover:bg-amber-500/15 dark:bg-amber-400/10 dark:hover:bg-amber-400/15"
              >
                <TableCell className="sticky left-0 z-10 border-r bg-card font-semibold text-foreground">
                  {row.label}
                </TableCell>
                {row.values.map((value, index) => (
                  <TableCell
                    key={model.columns[index]?.id ?? index}
                    className="text-right font-semibold tabular-nums"
                  >
                    {value}
                  </TableCell>
                ))}
              </TableRow>
            ))
          )}

          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableCell
              colSpan={colSpan}
              className="font-semibold text-muted-foreground"
            >
              성과
            </TableCell>
          </TableRow>
          {model.metricRows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="sticky left-0 z-10 border-r bg-card font-medium text-muted-foreground">
                {row.label}
              </TableCell>
              {row.cells.map((cell, index) => (
                <TableCell
                  key={model.columns[index]?.id ?? index}
                  className={cn("text-right tabular-nums", cell.className)}
                >
                  {cell.text}
                </TableCell>
              ))}
            </TableRow>
          ))}

          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableCell
              colSpan={colSpan}
              className="font-semibold text-muted-foreground"
            >
              동일 항목 ({model.sameRows.length})
            </TableCell>
          </TableRow>
          {model.sameRows.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="sticky left-0 z-10 border-r bg-card text-muted-foreground">
                {row.label}
              </TableCell>
              {row.values.map((value, index) => (
                <TableCell
                  key={model.columns[index]?.id ?? index}
                  className="text-right text-muted-foreground tabular-nums"
                >
                  {value}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function DailyCompareContent({
  ids,
  onRemove,
}: {
  ids: readonly string[];
  onRemove: (id: string) => void;
}) {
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

  const model = buildDailyCompareModel(details, {
    schema: schemaQuery.data?.schema,
    supportsRandomSeed: strategy?.supportsRandomSeed,
  });

  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold sm:text-lg">
        {strategy?.name ?? strategyId} 파라미터 비교
      </h2>
      <CompareTableView model={model} onRemove={onRemove} />
    </div>
  );
}

function IntradayCompareContent({
  ids,
  onRemove,
}: {
  ids: readonly string[];
  onRemove: (id: string) => void;
}) {
  const runQueries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["intraday-run", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<IntradayRun>(`/intraday/runs/${encodeURIComponent(id)}`, { signal }),
    })),
  });

  const isLoading = runQueries.some((q) => q.isLoading);
  const failed = runQueries.find((q) => q.isError);
  const runs = runQueries
    .map((q) => q.data)
    .filter((item): item is IntradayRun => item !== undefined);

  const symbols = useMemo(
    () => [...new Set(runs.map((run) => run.request.symbol))].sort(),
    [runs],
  );
  const stockNames = useStockNames(symbols);

  if (failed) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>
          비교할 분봉 백테스트 결과를 불러오지 못했습니다.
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
  const strategy = INTRADAY_STRATEGIES.find((s) => s.id === strategyId);
  const model = buildIntradayCompareModel(runs, {
    stockNameOf: (symbol) => stockNames.get(symbol)?.name ?? null,
  });

  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold sm:text-lg">
        {strategy?.name ?? strategyId} 파라미터 비교
      </h2>
      <CompareTableView model={model} onRemove={onRemove} />
    </div>
  );
}

function CryptoCompareContent({
  ids,
  onRemove,
}: {
  ids: readonly string[];
  onRemove: (id: string) => void;
}) {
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
  const model = buildCryptoCompareModel(runs, {
    marketNameOf: (market) => marketByCode.get(market)?.koreanName ?? null,
  });

  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold sm:text-lg">
        {strategy?.name ?? strategyId} 파라미터 비교
      </h2>
      <CompareTableView model={model} onRemove={onRemove} />
    </div>
  );
}

/** 동일 전략 백테스트 결과(2~5건)의 파라미터 차이를 단일 표로 비교하는 화면. */
export function BacktestComparePage({ mode = "daily" }: { mode?: CompareMode }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const ids = useMemo(
    () => parseCompareIds(searchParams.get("ids")),
    [searchParams],
  );
  const listHref = compareListPath(mode);

  const handleRemove = (targetId: string) => {
    const next = ids.filter((id) => id !== targetId);
    if (next.length < MIN_COMPARE_COUNT) return;
    setSearchParams({ ids: next.join(",") }, { replace: true });
  };

  return (
    <div className="space-y-3">
      <div>
        <Button variant="ghost" size="sm" className="-ml-2 h-8 px-2" asChild>
          <Link to={listHref}>← 목록으로</Link>
        </Button>
      </div>

      {ids.length < MIN_COMPARE_COUNT || ids.length > MAX_COMPARE_COUNT ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            비교할 백테스트를 {MIN_COMPARE_COUNT}~{MAX_COMPARE_COUNT}개 선택해
            주세요.
          </AlertDescription>
        </Alert>
      ) : mode === "intraday" ? (
        <IntradayCompareContent ids={ids} onRemove={handleRemove} />
      ) : mode === "crypto" ? (
        <CryptoCompareContent ids={ids} onRemove={handleRemove} />
      ) : (
        <DailyCompareContent ids={ids} onRemove={handleRemove} />
      )}
    </div>
  );
}
