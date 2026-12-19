import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { api, postJson } from "@/lib/api-client";
import { formatSignedPct } from "@/lib/format";
import {
  BENCHMARK_IDS,
  BENCHMARK_NAMES,
  type BenchmarkComparisons,
  type BenchmarkId,
} from "../../../shared/schemas/benchmark.js";
import { BenchmarkComparisonChart, EquityLineChart } from "./result-charts";
import type { SeriesPoint } from "./types";

/**
 * 자산 곡선과 벤치마크 비교를 하나의 카드로 통합한다.
 * - 비교 지수를 선택하지 않으면 전략 단일 자산 곡선(평가금액 원화 축)을 표시한다.
 * - 비교 가능한 지수가 1개 이상 선택되면 같은 차트 영역에서 수익률(%) 기준으로 함께 표시한다.
 * - 벤치마크 설정 조회·저장 실패 시에도 전략 자산 곡선 자체는 가리지 않는다.
 */
export function ResultEquityCard({
  jobId,
  mode = "daily",
  period,
  points,
  comparisonStrategy,
  strategyDownsampled = false,
  initialCash,
  summary,
  formatTimestamp,
  formatTick,
}: {
  jobId: string;
  mode?: "daily" | "crypto";
  period: { from: string; to: string };
  /** 단일 자산 곡선 표시용 포인트. 로딩 중이면 null. */
  points: SeriesPoint[] | null;
  /** 벤치마크 일자 정렬용 전략 포인트(코인은 다운샘플링 전 원본 전달). */
  comparisonStrategy?: SeriesPoint[];
  strategyDownsampled?: boolean;
  initialCash: number;
  summary: string;
  formatTimestamp?: (ts: number) => string;
  formatTick?: (ts: number) => string;
}) {
  const client = useQueryClient();
  const [pendingSelection, setPendingSelection] = useState<BenchmarkId[] | null>(
    null,
  );
  // 동일 (지수, 기간) 조합의 자동 수집은 한 번만 시도해 실패·휴장 구간에서 무한 재요청을 막는다.
  const attemptedBackfillsRef = useRef(new Set<string>());
  const backfillKey = (benchmarkId: BenchmarkId) =>
    `${benchmarkId}:${period.from}:${period.to}`;
  const encodedId = encodeURIComponent(jobId);
  const key =
    mode === "crypto"
      ? (["crypto", "backtest", jobId, "benchmarks"] as const)
      : (["backtests", jobId, "benchmarks"] as const);
  const path =
    mode === "crypto"
      ? `/crypto/backtests/${encodedId}/benchmarks`
      : `/backtests/${encodedId}/benchmarks`;

  const query = useQuery({
    queryKey: key,
    queryFn: () => api<BenchmarkComparisons>(path),
    retry: false,
    refetchInterval: (current) =>
      current.state.data?.backfill.state === "RUNNING" ? 1_000 : false,
  });

  const selection = useMutation({
    mutationFn: (benchmarkIds: BenchmarkId[]) =>
      api<{ benchmarkIds: BenchmarkId[] }>(path, {
        method: "PATCH",
        body: JSON.stringify({ benchmarkIds }),
      }),
    onMutate: async (benchmarkIds) => {
      const cancellation = client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<BenchmarkComparisons>(key);
      client.setQueryData<BenchmarkComparisons>(
        key,
        (current) =>
          current && {
            ...current,
            benchmarkIds,
            comparisons: current.comparisons.filter((item) =>
              benchmarkIds.includes(item.benchmarkId),
            ),
          },
      );
      await cancellation;
      return { previous };
    },
    onError: (_error, _benchmarkIds, context) => {
      if (context?.previous) client.setQueryData(key, context.previous);
    },
    onSuccess: ({ benchmarkIds }) => {
      client.setQueryData<BenchmarkComparisons>(
        key,
        (current) =>
          current && {
            ...current,
            benchmarkIds,
            comparisons: current.comparisons.filter((item) =>
              benchmarkIds.includes(item.benchmarkId),
            ),
          },
      );
    },
    onSettled: async () => {
      try {
        await client.invalidateQueries({ queryKey: key });
      } finally {
        setPendingSelection(null);
      }
    },
  });

  const backfill = useMutation({
    mutationFn: (benchmarkId: BenchmarkId) =>
      postJson("/benchmarks/backfill", {
        benchmarkId,
        from: period.from,
        to: period.to,
      }),
    retry: false,
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: key });
    },
  });

  const selected = pendingSelection ?? query.data?.benchmarkIds ?? [];
  const saving = pendingSelection !== null || selection.isPending;
  const running = query.data?.backfill.state === "RUNNING";
  const available =
    query.data?.comparisons.filter((item) => item.available) ?? [];
  const strategyForComparison = comparisonStrategy ?? points ?? [];
  const showComparisonChart =
    available.length > 0 &&
    strategyForComparison.length > 0 &&
    initialCash > 0;

  // 선택한 비교 지수 중 데이터가 부족한 항목이 있으면 수동 버튼 없이 자동으로 수집을 시작한다.
  useEffect(() => {
    if (!query.data || query.isFetching || saving || running || backfill.isPending) {
      return;
    }
    const nextMissing = query.data.comparisons.find(
      (item) =>
        !item.available &&
        !attemptedBackfillsRef.current.has(
          `${item.benchmarkId}:${period.from}:${period.to}`,
        ),
    );
    if (!nextMissing) return;
    attemptedBackfillsRef.current.add(
      `${nextMissing.benchmarkId}:${period.from}:${period.to}`,
    );
    backfill.reset();
    backfill.mutate(nextMissing.benchmarkId);
  }, [
    backfill,
    period.from,
    period.to,
    query.data,
    query.isFetching,
    running,
    saving,
  ]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">자산 곡선</CardTitle>
        <CardDescription>
          {summary}
          {showComparisonChart
            ? " · 벤치마크 비교 시 기간 첫 종가 0% 기준 수익률로 표시(배당·환율 미반영)"
            : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {query.isPending ? (
          <p className="text-sm text-muted-foreground">
            비교 설정을 불러오는 중…
          </p>
        ) : null}
        {query.error ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              비교 설정을 불러오지 못했습니다:{" "}
              {query.error instanceof Error
                ? query.error.message
                : "요청에 실패했습니다."}{" "}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void query.refetch()}
              >
                다시 시도
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {query.data ? (
          <>
            <fieldset
              disabled={saving}
              className="flex flex-wrap gap-x-4 gap-y-2"
            >
              <legend className="mb-2 text-sm font-medium">비교 지수</legend>
              {BENCHMARK_IDS.map((id) => (
                <label key={id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={selected.includes(id)}
                    disabled={saving}
                    onCheckedChange={(checked) => {
                      const next =
                        checked === true
                          ? [...selected, id]
                          : selected.filter((value) => value !== id);
                      // 체크 표시는 클릭과 함께 바꾸고 저장·재조회가 끝날 때까지 유지한다.
                      if (checked === true) {
                        attemptedBackfillsRef.current.delete(backfillKey(id));
                      }
                      setPendingSelection(next);
                      backfill.reset();
                      selection.mutate(next);
                    }}
                  />
                  {BENCHMARK_NAMES[id]}
                </label>
              ))}
            </fieldset>
            {selection.error ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>
                  선택을 저장하지 못했습니다:{" "}
                  {selection.error instanceof Error
                    ? selection.error.message
                    : "요청에 실패했습니다."}
                </AlertDescription>
              </Alert>
            ) : null}
            {running ? (
              <p className="text-sm text-muted-foreground" role="status">
                {query.data.backfill.benchmarkId
                  ? BENCHMARK_NAMES[query.data.backfill.benchmarkId]
                  : "벤치마크"}{" "}
                데이터를 수집하는 중입니다
                {query.data.backfill.cursorDate
                  ? ` · ${query.data.backfill.cursorDate}`
                  : ""}
                .
              </p>
            ) : null}
            {selected.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                선택한 비교 지수가 없습니다.
              </p>
            ) : null}
          </>
        ) : null}

        {points === null ? (
          <Skeleton className="h-60 w-full" />
        ) : showComparisonChart ? (
          <BenchmarkComparisonChart
            strategy={strategyForComparison}
            comparisons={available}
            initialCash={initialCash}
            mode={mode}
            strategyDownsampled={strategyDownsampled}
          />
        ) : (
          <EquityLineChart
            points={points}
            summary={summary}
            formatTimestamp={formatTimestamp}
            formatTick={formatTick}
          />
        )}

        {query.data && query.data.comparisons.length > 0 ? (
          <div className="space-y-2">
            {query.data.comparisons.map((item) => {
              const serverFailed =
                query.data.backfill.benchmarkId === item.benchmarkId &&
                query.data.backfill.from === period.from &&
                query.data.backfill.to === period.to &&
                query.data.backfill.state === "FAILED";
              const requestFailed =
                Boolean(backfill.error) &&
                backfill.variables === item.benchmarkId;
              const collectingThis =
                running && query.data.backfill.benchmarkId === item.benchmarkId;
              return (
                <section
                  key={item.benchmarkId}
                  aria-label={`${item.name} 비교`}
                  className="space-y-2 rounded border p-3 text-sm"
                >
                  <h3 className="font-medium">{item.name}</h3>
                  {item.available ? (
                    <p>
                      수익률 {formatSignedPct(item.totalReturnPct)} · 최대 낙폭{" "}
                      {formatSignedPct(item.maxDrawdownPct)} · 초과 수익률{" "}
                      {formatSignedPct(item.excessReturnPct).replace(/%$/, "%p")}
                    </p>
                  ) : (
                    <>
                      <p className="text-muted-foreground">
                        {collectingThis
                          ? "비교 데이터를 자동으로 수집하는 중입니다…"
                          : (item.unavailableReason ??
                            "비교 데이터가 부족합니다.")}
                      </p>
                      {serverFailed ? (
                        <p role="alert" className="text-destructive">
                          수집 실패:{" "}
                          {query.data.backfill.error ?? "다시 시도해 주세요."}
                        </p>
                      ) : null}
                      {requestFailed ? (
                        <p role="alert" className="text-destructive">
                          수집을 시작하지 못했습니다:{" "}
                          {backfill.error instanceof Error
                            ? backfill.error.message
                            : "요청에 실패했습니다."}
                        </p>
                      ) : null}
                      {serverFailed || requestFailed ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={running || backfill.isPending}
                          onClick={() => {
                            backfill.reset();
                            backfill.mutate(item.benchmarkId);
                          }}
                        >
                          다시 시도
                        </Button>
                      ) : null}
                    </>
                  )}
                </section>
              );
            })}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
