import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import {
  cryptoBacktestRequestSchema,
  CRYPTO_MAX_BACKTEST_DAYS,
  CRYPTO_TIMEFRAMES,
  type CryptoBacktestRequest,
  type CryptoRunDetail,
  type CryptoRunSummary,
  type CryptoStrategyId,
  type CryptoTimeframe,
  type UpbitKrwMarket,
} from "@shared/crypto-short-term";
import {
  CRYPTO_MAJOR_MARKETS,
  CRYPTO_RISK_FIELDS,
  CRYPTO_STRATEGIES,
  cryptoReasonLabel,
  getCryptoStrategy,
} from "@shared/crypto-strategies";
import { api, postJson } from "@/lib/api-client";
import { Pagination } from "@/components/pagination";
import { BacktestHeader } from "@/features/backtests/backtest-header";
import { EquityChart } from "@/features/backtests/result-charts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const DAY_MS = 86_400_000;
const todayUtc = () => new Date().toISOString().slice(0, 10);
const daysAgoUtc = (days: number) =>
  new Date(Date.parse(`${todayUtc()}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
const isActiveRun = (status: string) => ["COLLECTING", "QUEUED", "RUNNING"].includes(status);

const statusLabel: Record<string, string> = {
  COLLECTING: "분봉 수집 중",
  QUEUED: "대기 중",
  RUNNING: "계산 중",
  COMPLETED: "완료",
  FAILED: "실패",
  CANCELLED: "취소됨",
};

const money = (value: number) =>
  `${value.toLocaleString("ko-KR", { maximumFractionDigits: 4 })}원`;
const pct = (ratio: number) => `${ratio >= 0 ? "+" : ""}${(ratio * 100).toFixed(2)}%`;
const dateTime = (ms: number) => new Date(ms).toLocaleString("ko-KR");
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "요청에 실패했습니다.";

function createInitialForm(strategyId: CryptoStrategyId = "crypto-donchian-breakout"): CryptoBacktestRequest {
  const def = getCryptoStrategy(strategyId);
  return cryptoBacktestRequestSchema.parse({
    mode: "SINGLE",
    strategyId,
    market: "KRW-BTC",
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

export function CryptoBacktestsPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState<CryptoBacktestRequest>(() => createInitialForm());
  const [marketSearch, setMarketSearch] = useState("");
  const [offset, setOffset] = useState(0);

  const strategy = getCryptoStrategy(form.strategyId);

  const marketsQuery = useQuery({
    queryKey: ["crypto", "markets"],
    queryFn: ({ signal }) => api<{ markets: UpbitKrwMarket[] }>("/crypto/markets", { signal }),
    staleTime: 5 * 60_000,
  });

  const runsQuery = useQuery({
    queryKey: ["crypto", "backtests", offset],
    queryFn: ({ signal }) =>
      api<{ runs: CryptoRunSummary[]; total: number }>(`/crypto/backtests?limit=30&offset=${offset}`, {
        signal,
      }),
    refetchInterval: (query) =>
      query.state.data?.runs.some((run) => isActiveRun(run.status)) ? 3_000 : false,
  });

  const submit = useMutation({
    mutationFn: (body: CryptoBacktestRequest) => postJson<{ id: string }>("/crypto/backtests", body),
    onSuccess: ({ id }) => void navigate(`/backtests/crypto/${encodeURIComponent(id)}`),
  });

  const parsed = cryptoBacktestRequestSchema.safeParse(form);
  const selectedMarketInfo = marketsQuery.data?.markets.find((m) => m.market === form.market);

  const switchStrategy = (nextId: CryptoStrategyId) => {
    const def = getCryptoStrategy(nextId);
    setForm(
      cryptoBacktestRequestSchema.parse({
        ...form,
        strategyId: nextId,
        timeframe: def.timeframes.includes(form.timeframe) ? form.timeframe : def.defaultTimeframe,
        parameters: { ...def.defaults },
      }),
    );
  };

  const setParam = (key: string, value: number) => {
    setForm((prev) => ({
      ...prev,
      parameters: { ...prev.parameters, [key]: value },
    }) as CryptoBacktestRequest);
  };

  return (
    <div className="space-y-6">
      <BacktestHeader mode="crypto" />

      <Card>
        <CardHeader>
          <CardTitle>코인 단기 백테스트</CardTitle>
          <CardDescription>
            업비트 KRW 현물 24시간 확정 분봉(5분·15분·1시간)으로 단기 전략을 검증하고, 완료된 설정으로
            독립 모의투자 계좌를 만들 수 있습니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-3 md:grid-cols-3">
            {CRYPTO_STRATEGIES.map((item) => {
              const selected = item.id === form.strategyId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => switchStrategy(item.id)}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    selected
                      ? "border-primary bg-accent/60"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-sm">{item.name}</span>
                    <Badge variant={selected ? "default" : "secondary"}>{item.regime}</Badge>
                  </div>
                  <p className="mt-1.5 text-xs text-muted-foreground">{item.description}</p>
                </button>
              );
            })}
          </div>

          <div className="rounded-lg bg-muted/40 p-3 text-xs space-y-1 text-muted-foreground">
            <p>
              <strong className="text-foreground">진입:</strong> {strategy.entry}
            </p>
            <p>
              <strong className="text-foreground">청산:</strong> {strategy.exit}
            </p>
            <p>
              <strong className="text-foreground">유의:</strong> {strategy.caution}
            </p>
          </div>

          <div className="space-y-2">
            <Label>종목 선택 (업비트 KRW 마켓)</Label>
            <div className="flex flex-wrap items-center gap-2">
              {CRYPTO_MAJOR_MARKETS.map((market) => (
                <Button
                  key={market}
                  type="button"
                  size="sm"
                  variant={form.market === market ? "default" : "outline"}
                  onClick={() => setForm((prev) => ({ ...prev, market }))}
                >
                  {market}
                </Button>
              ))}
              <Input
                className="w-40"
                aria-label="마켓 직접 입력"
                value={form.market}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, market: e.target.value.trim().toUpperCase() }))
                }
                placeholder="KRW-BTC"
              />
              {selectedMarketInfo && (
                <span className="text-sm text-muted-foreground">
                  {selectedMarketInfo.koreanName}
                  {selectedMarketInfo.warning && (
                    <Badge variant="destructive" className="ml-2">
                      투자유의
                    </Badge>
                  )}
                </span>
              )}
            </div>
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
              {marketsQuery.isError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  마켓 조회 실패: {errorText(marketsQuery.error)}
                </p>
              )}
              {marketsQuery.data && (
                <div className="mt-2 grid max-h-48 grid-cols-2 gap-1.5 overflow-auto sm:grid-cols-3 lg:grid-cols-4">
                  {marketsQuery.data.markets
                    .filter((m) =>
                      `${m.market} ${m.koreanName} ${m.englishName}`
                        .toLowerCase()
                        .includes(marketSearch.trim().toLowerCase()),
                    )
                    .map((m) => (
                      <button
                        key={m.market}
                        type="button"
                        onClick={() => setForm((prev) => ({ ...prev, market: m.market }))}
                        className={`flex items-center justify-between rounded border px-2 py-1 text-xs text-left ${
                          form.market === m.market
                            ? "border-primary bg-accent"
                            : "border-border hover:bg-muted"
                        }`}
                      >
                        <span className="truncate">
                          {m.koreanName} ({m.market})
                        </span>
                        {m.warning && (
                          <Badge variant="destructive" className="ml-1 shrink-0 text-[10px]">
                            유의
                          </Badge>
                        )}
                      </button>
                    ))}
                </div>
              )}
            </details>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="캔들 주기">
              <Select
                value={form.timeframe}
                onValueChange={(value) =>
                  setForm((prev) => ({ ...prev, timeframe: value as CryptoTimeframe }))
                }
              >
                <SelectTrigger aria-label="캔들 주기">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CRYPTO_TIMEFRAMES.map((tf) => (
                    <SelectItem key={tf} value={tf}>
                      {tf}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="시작일 (UTC)">
              <Input
                type="date"
                value={form.startDate}
                max={todayUtc()}
                onChange={(e) => setForm((prev) => ({ ...prev, startDate: e.target.value }))}
              />
            </Field>
            <Field label="종료일 (UTC)">
              <Input
                type="date"
                value={form.endDate}
                max={todayUtc()}
                onChange={(e) => setForm((prev) => ({ ...prev, endDate: e.target.value }))}
              />
            </Field>
            <NumberField
              label="초기 자금 (원)"
              value={form.initialCash}
              min={10_000}
              step={100_000}
              onChange={(value) => setForm((prev) => ({ ...prev, initialCash: value }))}
            />
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-medium">전략 파라미터</h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {strategy.fields.map((field) => (
                <NumberField
                  key={field.key}
                  label={field.label}
                  value={(form.parameters as Record<string, number>)[field.key] ?? 0}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  onChange={(value) => setParam(field.key, value)}
                />
              ))}
            </div>
          </div>

          <details>
            <summary className="cursor-pointer text-sm font-medium">리스크 및 체결 설정</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {CRYPTO_RISK_FIELDS.map((field) => (
                <NumberField
                  key={field.key}
                  label={field.label}
                  value={(form.parameters as Record<string, number>)[field.key] ?? 0}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  onChange={(value) => setParam(field.key, value)}
                />
              ))}
              <NumberField
                label="수수료 (bps)"
                value={form.execution.feeBps}
                min={0}
                max={500}
                step={0.5}
                onChange={(value) =>
                  setForm((prev) => ({ ...prev, execution: { ...prev.execution, feeBps: value } }))
                }
              />
              <NumberField
                label="슬리피지 (bps)"
                value={form.execution.slippageBps}
                min={0}
                max={500}
                step={0.5}
                onChange={(value) =>
                  setForm((prev) => ({
                    ...prev,
                    execution: { ...prev.execution, slippageBps: value },
                  }))
                }
              />
              <NumberField
                label="최대 거래대금 참여율 (%)"
                value={form.execution.maxParticipationPct}
                min={0.5}
                max={100}
                step={1}
                onChange={(value) =>
                  setForm((prev) => ({
                    ...prev,
                    execution: { ...prev.execution, maxParticipationPct: value },
                  }))
                }
              />
            </div>
          </details>

          <p className="text-xs text-muted-foreground">
            최대 기간은 {CRYPTO_MAX_BACKTEST_DAYS}일이며 업비트 최소 주문금액 5,000원·호가 단위·수량 소수
            8자리를 적용합니다.
          </p>

          {!parsed.success && (
            <p role="alert" className="text-sm text-destructive">
              {parsed.error.issues[0]?.message}
            </p>
          )}
          {submit.isError && (
            <p role="alert" className="text-sm text-destructive">
              실행 요청 실패: {errorText(submit.error)}
            </p>
          )}

          <Button
            disabled={!parsed.success || submit.isPending}
            onClick={() => {
              if (parsed.success) submit.mutate(parsed.data);
            }}
          >
            {submit.isPending ? "요청 중..." : "백테스트 실행"}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>실행 기록</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {runsQuery.isError && (
            <p role="alert" className="text-destructive">
              실행 기록 조회 실패: {errorText(runsQuery.error)}
            </p>
          )}
          {runsQuery.isPending && <p className="text-sm text-muted-foreground">조회 중...</p>}
          {runsQuery.data?.runs.length === 0 && (
            <p className="text-sm text-muted-foreground">실행 기록이 없습니다.</p>
          )}
          {runsQuery.data?.runs.map((run) => {
            const stratName = getCryptoStrategy(run.request.strategyId).name;
            return (
              <Link
                key={run.id}
                to={`/backtests/crypto/${encodeURIComponent(run.id)}`}
                className="block rounded-md border p-3 hover:bg-muted/60"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-sm">
                    {stratName} · {run.request.market} ({run.request.timeframe})
                  </span>
                  <div className="flex items-center gap-2 text-xs">
                    {run.metrics && (
                      <span
                        className={
                          run.metrics.totalReturn > 0
                            ? "font-medium text-gain"
                            : run.metrics.totalReturn < 0
                              ? "font-medium text-loss"
                              : "text-muted-foreground"
                        }
                      >
                        {pct(run.metrics.totalReturn)} · MDD {(-run.metrics.maxDrawdown * 100 || 0).toFixed(2)}%
                      </span>
                    )}
                    <Badge variant={run.status === "FAILED" ? "destructive" : "secondary"}>
                      {statusLabel[run.status] ?? run.status}
                    </Badge>
                  </div>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {run.request.startDate} ~ {run.request.endDate} · {dateTime(run.createdAtMs)}
                </p>
                {run.error && <p className="mt-1 text-xs text-destructive">{run.error}</p>}
              </Link>
            );
          })}
          {runsQuery.data && runsQuery.data.total > 30 && (
            <Pagination
              ariaLabel="코인 단기 실행 기록 페이지"
              currentPage={Math.floor(offset / 30)}
              pageCount={Math.ceil(runsQuery.data.total / 30)}
              pending={runsQuery.isFetching}
              onPageChange={(page) => setOffset(page * 30)}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function CryptoBacktestDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const path = `/crypto/backtests/${encodeURIComponent(id)}`;

  const detail = useQuery({
    queryKey: ["crypto", "backtest", id],
    queryFn: ({ signal }) => api<CryptoRunDetail>(path, { signal }),
    refetchInterval: (query) =>
      !query.state.data || isActiveRun(query.state.data.status) ? 3_000 : false,
  });

  const cancel = useMutation({
    mutationFn: () => api<void>(path, { method: "DELETE" }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["crypto", "backtest", id] });
    },
  });

  const remove = useMutation({
    mutationFn: () => api<void>(`/crypto/history/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["crypto", "backtests"] });
      void navigate("/backtests/crypto", { replace: true });
    },
  });

  const run = detail.data;
  const result = run?.result;

  return (
    <div className="space-y-6">
      <BacktestHeader mode="crypto" />
      <Link className="text-sm underline" to="/backtests/crypto">
        ← 코인 단기 백테스트 목록
      </Link>

      {detail.isError && (
        <p role="alert" className="text-destructive">
          실행 조회 실패: {errorText(detail.error)}
        </p>
      )}
      {detail.isPending && <p className="text-sm text-muted-foreground">조회 중...</p>}

      {run && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>
                {getCryptoStrategy(run.request.strategyId).name} · {run.request.market} (
                {run.request.timeframe})
              </CardTitle>
              <Badge variant={run.status === "FAILED" ? "destructive" : "secondary"}>
                {statusLabel[run.status] ?? run.status}
              </Badge>
            </div>
            <CardDescription>
              {run.request.startDate} ~ {run.request.endDate} · 초기 자금{" "}
              {money(run.request.initialCash)}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">재현 정보 및 파라미터</summary>
              <div className="mt-2 space-y-1 break-all">
                <p>
                  실행 ID: {run.id} · 전략 버전: {run.strategyVersion}
                  {run.datasetHash ? ` · 캔들 해시: ${run.datasetHash.slice(0, 16)}…` : ""}
                </p>
                <p>
                  수수료 {run.request.execution.feeBps}bps · 슬리피지{" "}
                  {run.request.execution.slippageBps}bps · 최대 참여율{" "}
                  {run.request.execution.maxParticipationPct}%
                </p>
                <p>파라미터: {JSON.stringify(run.request.parameters)}</p>
              </div>
            </details>

            {run.error && (
              <p role="alert" className="text-sm text-destructive">
                {run.error}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              {run.status === "COMPLETED" && result && (
                <Button
                  onClick={() =>
                    void navigate(`/trading/crypto?source=${encodeURIComponent(run.id)}`)
                  }
                >
                  이 설정으로 모의투자 만들기
                </Button>
              )}
              {isActiveRun(run.status) ? (
                <Button
                  variant="outline"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate()}
                >
                  실행 취소
                </Button>
              ) : (
                <Button
                  variant="outline"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  기록 삭제
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {result && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <Metric
              label="총 수익률"
              value={pct(result.totalReturn)}
              tone={
                result.totalReturn > 0
                  ? "profit"
                  : result.totalReturn < 0
                    ? "loss"
                    : undefined
              }
            />
            <Metric
              label="MDD"
              value={`${(-result.maxDrawdown * 100 || 0).toFixed(2)}%`}
              tone={result.maxDrawdown > 0 ? "loss" : undefined}
            />
            <Metric label="최종 자산" value={money(result.finalEquity)} />
            <Metric label="완료 거래" value={`${result.completedTrades}회`} />
            <Metric label="승률" value={`${(result.winRate * 100).toFixed(1)}%`} />
            <Metric label="누적 수수료" value={money(result.totalFees)} />
          </div>

          {result.warnings.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">실행 경고 ({result.warnings.length}건)</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1 text-xs text-muted-foreground">
                {result.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </CardContent>
            </Card>
          )}

          <EquityChart
            points={result.equityCurve.map((p) => ({ tsMs: p.tsMs, value: p.equity }))}
            summary={`확정 캔들 평가 · ${result.processedBars.toLocaleString("ko-KR")}봉`}
          />

          <Card>
            <CardHeader>
              <CardTitle>거래 내역 ({result.trades.length}건)</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-3">체결 시각</th>
                      <th className="py-2 pr-3">구분</th>
                      <th className="py-2 pr-3">사유</th>
                      <th className="py-2 pr-3 text-right">수량</th>
                      <th className="py-2 pr-3 text-right">체결가</th>
                      <th className="py-2 pr-3 text-right">수수료</th>
                      <th className="py-2 text-right">실현 손익</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.trades.map((trade) => (
                      <tr key={trade.id} className="border-b">
                        <td className="py-2 pr-3 whitespace-nowrap text-xs">
                          {dateTime(trade.filledAtMs)}
                        </td>
                        <td className="py-2 pr-3">
                          <Badge variant={trade.side === "BUY" ? "default" : "secondary"}>
                            {trade.side === "BUY" ? "매수" : "매도"}
                          </Badge>
                        </td>
                        <td className="py-2 pr-3 text-xs">{cryptoReasonLabel(trade.reason)}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">
                          {trade.quantity.toLocaleString("ko-KR", { maximumFractionDigits: 8 })}
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums">{money(trade.price)}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{money(trade.fee)}</td>
                        <td
                          className={`py-2 text-right tabular-nums ${
                            trade.pnl !== null && trade.pnl > 0
                              ? "text-gain"
                              : trade.pnl !== null && trade.pnl < 0
                                ? "text-loss"
                                : "text-muted-foreground"
                          }`}
                        >
                          {trade.pnl === null ? "—" : money(trade.pnl)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {result.trades.length === 0 && (
                  <p className="py-4 text-sm text-muted-foreground">거래 내역이 없습니다.</p>
                )}
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Label className="grid gap-1.5 text-xs">
      <span>{label}</span>
      {children}
    </Label>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field label={label}>
      <Input
        type="number"
        min={min}
        max={max}
        step={step ?? "any"}
        value={Number.isNaN(value) ? "" : value}
        onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
      />
    </Field>
  );
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: "profit" | "loss";
}) {
  return (
    <Card>
      <CardContent className="pt-5">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p
          className={`mt-1 text-lg font-semibold tabular-nums ${
            tone === "profit" ? "text-gain" : tone === "loss" ? "text-loss" : ""
          }`}
        >
          {value}
        </p>
      </CardContent>
    </Card>
  );
}
