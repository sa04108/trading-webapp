import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import type {
  CryptoBacktestRequest,
  CryptoPaperAccountDetail,
  CryptoPaperAccountSummary,
  CryptoRunDetail,
  CryptoRunSummary,
  UpbitKrwMarket,
} from "@shared/crypto-short-term";
import {
  CRYPTO_RISK_FIELDS,
  cryptoReasonLabel,
  getCryptoStrategy,
} from "@shared/crypto-strategies";
import { api, ApiError, postJson } from "@/lib/api-client";
import { timeframeLabel } from "@/lib/format";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PaperNavigation } from "./paper-navigation";

const money = (value: number | null | undefined) =>
  value == null ? "—" : `${value.toLocaleString("ko-KR", { maximumFractionDigits: 4 })}원`;
const qtyText = (value: number) =>
  value.toLocaleString("ko-KR", { maximumFractionDigits: 8 });
const date = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleString("ko-KR"));
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "요청에 실패했습니다.";

const statusText: Record<CryptoPaperAccountSummary["status"], string> = {
  ACTIVE: "활성",
  INACTIVE: "꺼짐",
  ERROR: "오류",
};

function SettingsList({ title, rows }: { title: string; rows: [string, string][] }) {
  return (
    <section className="min-w-0 space-y-3">
      <h3 className="font-semibold">{title}</h3>
      <dl className="divide-y">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4 py-2">
            <dt className="min-w-0 break-words text-muted-foreground">{label}</dt>{" "}
            <dd className="text-right font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** 주식 분봉 매매 설정(MinuteSettings)과 동일한 요약 + 2열 고정 설정 구성을 코인에 적용한다. */
function CryptoSettings({
  request,
  version,
  initialCash,
  marketName,
}: {
  request: CryptoBacktestRequest;
  version: string;
  initialCash: number;
  marketName?: string;
}) {
  const strategy = getCryptoStrategy(request.strategyId);
  const fields = [...strategy.fields, ...CRYPTO_RISK_FIELDS];
  const parameters: [string, string][] = Object.entries(request.parameters).map(([key, value]) => [
    fields.find((field) => field.key === key)?.label ?? key,
    String(value),
  ]);
  const execution = request.execution;

  return (
    <>
      <dl className="grid grid-cols-2 gap-x-5 gap-y-3 rounded-lg bg-muted/50 p-4 lg:grid-cols-4">
        {[
          ["전략 및 버전", `${strategy.name} · v${version}`],
          [
            "종목 · 분봉 주기",
            `${marketName ? `${marketName} (${request.market})` : request.market} · ${timeframeLabel(request.timeframe)}`,
          ],
          ["원본 기간", `${request.startDate} ~ ${request.endDate}`],
          ["초기 모의자금", money(initialCash)],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0 space-y-1">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="break-words font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-6 lg:grid-cols-2 lg:gap-8">
        <SettingsList title="고정 전략 파라미터" rows={parameters} />
        <SettingsList
          title="고정 체결 조건"
          rows={[
            ["보유 정책", "24시간 연속 보유"],
            ["수수료", `${execution.feeBps}bps`],
            ["슬리피지", `${execution.slippageBps}bps`],
            ["최대 참여율", `${execution.maxParticipationPct}%`],
            ["최소 주문금액", "5,000원 (업비트 KRW)"],
            ["수량·가격 규칙", "소수 8자리 내림 · 업비트 호가 단위"],
          ]}
        />
      </div>
    </>
  );
}

/** 코인 단기 모의투자 화면 — 주식 매매 화면(TradingPage)과 동일한 레이아웃·카드·버튼·다이얼로그를 따른다. */
export function CryptoPaperPage() {
  const [params, setParams] = useSearchParams();
  const urlSourceId = params.get("source");
  const selectedId = params.get("accountId");
  const client = useQueryClient();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pickedSourceId, setPickedSourceId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [initialCash, setInitialCash] = useState(10_000_000);
  const [toggleMode, setToggleMode] = useState<"on" | "off" | null>(null);
  const [dialog, setDialog] = useState<"remove" | "version" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ["crypto", "paper", "accounts"],
    queryFn: ({ signal }) =>
      api<{ accounts: CryptoPaperAccountSummary[] }>("/crypto/paper/accounts", { signal }),
    refetchInterval: (query) =>
      query.state.data?.accounts.some((account) => account.active) ? 10_000 : false,
  });

  const marketsQuery = useQuery({
    queryKey: ["crypto", "markets"],
    queryFn: ({ signal }) => api<{ markets: UpbitKrwMarket[] }>("/crypto/markets", { signal }),
    staleTime: 5 * 60_000,
  });
  const marketNameByCode = new Map(
    (marketsQuery.data?.markets ?? []).map((item) => [item.market, item.koreanName]),
  );

  const accounts = listQuery.data?.accounts ?? [];
  const activeAccountId =
    selectedId && accounts.some((account) => account.id === selectedId)
      ? selectedId
      : (accounts[0]?.id ?? null);

  useEffect(() => {
    if (!listQuery.data || listQuery.isFetching || urlSourceId) return;
    if (selectedId && !accounts.some((account) => account.id === selectedId)) {
      setParams(accounts[0] ? { accountId: accounts[0].id } : {}, { replace: true });
    }
  }, [accounts, listQuery.data, listQuery.isFetching, selectedId, setParams, urlSourceId]);

  const detailQuery = useQuery({
    queryKey: ["crypto", "paper", "account", activeAccountId],
    queryFn: ({ signal }) =>
      api<{ account: CryptoPaperAccountDetail }>(
        `/crypto/paper/accounts/${encodeURIComponent(activeAccountId!)}`,
        { signal },
      ),
    enabled: Boolean(activeAccountId),
    refetchInterval: (query) => (query.state.data?.account.active ? 5_000 : false),
  });

  const completedRunsQuery = useQuery({
    queryKey: ["crypto", "backtests", "completed-for-paper"],
    queryFn: ({ signal }) =>
      api<{ runs: CryptoRunSummary[]; total: number }>(
        "/crypto/backtests?sort=createdAt&dir=desc&limit=50&offset=0",
        { signal },
      ),
    enabled: (settingsOpen && creating) || Boolean(urlSourceId),
  });
  const completedRuns = (completedRunsQuery.data?.runs ?? []).filter(
    (run) => run.status === "COMPLETED",
  );

  const effectiveSourceId =
    urlSourceId ?? pickedSourceId ?? completedRuns[0]?.id ?? null;

  const sourceQuery = useQuery({
    queryKey: ["crypto", "backtest", effectiveSourceId],
    queryFn: ({ signal }) =>
      api<CryptoRunDetail>(`/crypto/backtests/${encodeURIComponent(effectiveSourceId!)}`, {
        signal,
      }),
    enabled: Boolean(effectiveSourceId) && (Boolean(urlSourceId) || (settingsOpen && creating)),
  });

  // 백테스트 상세에서 "?source=<runId>"로 진입하면 매매 설정 생성 모달을 바로 연다.
  const isCreateDialogOpen = Boolean(urlSourceId) || (settingsOpen && creating);
  const isDialogOpen = isCreateDialogOpen || settingsOpen;
  const activeSource =
    sourceQuery.data?.status === "COMPLETED" ? sourceQuery.data : null;

  useEffect(() => {
    if (!isCreateDialogOpen || !activeSource) return;
    const defaultTitle = `${getCryptoStrategy(activeSource.request.strategyId).name} · ${activeSource.request.market} (${activeSource.request.timeframe})`;
    setTitle(defaultTitle);
    setInitialCash(activeSource.request.initialCash);
  }, [activeSource, isCreateDialogOpen]);

  const current = detailQuery.data?.account ?? null;

  const createMutation = useMutation({
    mutationFn: (payload: { sourceRunId: string; title?: string; initialCash: number }) =>
      postJson<{ account: CryptoPaperAccountDetail }>("/crypto/paper/accounts", payload),
    onSuccess: (data) => {
      client.setQueryData(["crypto", "paper", "account", data.account.id], data);
      void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
      setError(null);
      setCreating(false);
      setSettingsOpen(false);
      setPickedSourceId(null);
      setParams({ accountId: data.account.id }, { replace: true });
    },
    onError: (err) => setError(errorText(err)),
  });

  const toggleMutation = useMutation({
    mutationFn: (payload: { id: string; active: boolean; expectedRevision: number }) =>
      postJson<{ account: CryptoPaperAccountDetail }>(
        `/crypto/paper/accounts/${encodeURIComponent(payload.id)}/active`,
        { active: payload.active, expectedRevision: payload.expectedRevision },
      ),
    onSuccess: (data) => {
      client.setQueryData(["crypto", "paper", "account", data.account.id], data);
      void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
      setError(null);
      setToggleMode(null);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        setError(`${err.message} 최신 상태를 다시 불러왔습니다. 내용을 확인한 뒤 다시 시도하세요.`);
        void client.invalidateQueries({ queryKey: ["crypto", "paper"] });
      } else {
        setError(errorText(err));
      }
    },
  });

  const renameMutation = useMutation({
    mutationFn: (payload: { id: string; title: string; expectedRevision: number }) =>
      api<{ account: CryptoPaperAccountDetail }>(
        `/crypto/paper/accounts/${encodeURIComponent(payload.id)}/title`,
        {
          method: "PATCH",
          body: JSON.stringify({ title: payload.title, expectedRevision: payload.expectedRevision }),
        },
      ),
    onSuccess: (data) => {
      client.setQueryData(["crypto", "paper", "account", data.account.id], data);
      void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
      setError(null);
      setSettingsOpen(false);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        setError(`${err.message} 최신 상태를 다시 불러왔습니다. 내용을 확인한 뒤 다시 시도하세요.`);
        void client.invalidateQueries({ queryKey: ["crypto", "paper"] });
      } else {
        setError(errorText(err));
      }
    },
  });

  const versionMutation = useMutation({
    mutationFn: (payload: { id: string; expectedRevision: number; targetVersion: string }) =>
      postJson<{ account: CryptoPaperAccountDetail }>(
        `/crypto/paper/accounts/${encodeURIComponent(payload.id)}/version`,
        { expectedRevision: payload.expectedRevision, targetVersion: payload.targetVersion },
      ),
    onSuccess: (data) => {
      client.setQueryData(["crypto", "paper", "account", data.account.id], data);
      void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
      setError(null);
      setDialog(null);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        setError(`${err.message} 최신 상태를 다시 불러왔습니다. 내용을 확인한 뒤 다시 시도하세요.`);
        void client.invalidateQueries({ queryKey: ["crypto", "paper"] });
      } else {
        setError(errorText(err));
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      api<void>(`/crypto/paper/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async (_data, deletedId) => {
      const remaining = accounts.find((account) => account.id !== deletedId);
      setError(null);
      setDialog(null);
      setParams(remaining ? { accountId: remaining.id } : {}, { replace: true });
      await client.invalidateQueries({ queryKey: ["crypto", "paper"] });
    },
    onError: (err) => setError(errorText(err)),
  });

  const busy =
    createMutation.isPending ||
    toggleMutation.isPending ||
    renameMutation.isPending ||
    versionMutation.isPending ||
    deleteMutation.isPending;

  const openSettings = () => {
    if (!current) return;
    setCreating(false);
    setTitle(current.title);
    setInitialCash(current.initialCash);
    setError(null);
    setSettingsOpen(true);
  };

  const openNew = () => {
    setCreating(true);
    setPickedSourceId(urlSourceId ?? completedRuns[0]?.id ?? null);
    setError(null);
    setSettingsOpen(true);
  };

  const closeSettingsDialog = () => {
    if (busy) return;
    setSettingsOpen(false);
    setCreating(false);
    setPickedSourceId(null);
    setError(null);
    if (urlSourceId) {
      setParams(activeAccountId ? { accountId: activeAccountId } : {}, { replace: true });
    }
  };

  const accountSelector = (
    <div className="flex flex-wrap items-center gap-2">
      <Label htmlFor="crypto-trading-preset">모의투자 선택</Label>
      <select
        id="crypto-trading-preset"
        className="max-w-full rounded-md border bg-background px-3 py-2 text-sm"
        value={activeAccountId ?? ""}
        disabled={busy || accounts.length === 0}
        onChange={(event) => setParams({ accountId: event.target.value })}
      >
        {accounts.length === 0 ? <option value="">선택할 모의투자 없음</option> : null}
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.title}
          </option>
        ))}
      </select>
      <Button variant="outline" disabled={busy} onClick={openNew}>
        새 모의투자
      </Button>
    </div>
  );

  const holdingMarketValue = current?.holding
    ? current.holding.quantity * current.holding.lastPrice
    : 0;
  const totalPnl = current ? current.equity - current.initialCash : 0;
  const valuationMs = current ? (current.valuedAtMs ?? current.lastBarMs) : null;
  const inactive = !current || !current.active;
  const hasVersionUpdate =
    current !== null &&
    current.strategyVersion !== current.latestStrategyVersion &&
    current.versionUpdateBlocker === null;

  return (
    <div className="space-y-4">
      <PaperNavigation mode="crypto" />
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">매매</h2>
        {accountSelector}

        {listQuery.isError ? (
          <Alert variant="destructive">
            <AlertDescription>
              모의투자 목록을 불러오지 못했습니다. {errorText(listQuery.error)}
            </AlertDescription>
          </Alert>
        ) : null}
        {detailQuery.isError ? (
          <Alert variant="destructive">
            <AlertDescription>
              최신 상태를 불러오지 못했습니다. {errorText(detailQuery.error)}
            </AlertDescription>
          </Alert>
        ) : null}
        {listQuery.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            불러오는 중…
          </p>
        ) : null}
        {listQuery.isSuccess && accounts.length === 0 ? (
          <p>등록된 모의투자가 없습니다. 새 모의투자를 만들어 주세요.</p>
        ) : null}

        {activeAccountId && detailQuery.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            불러오는 중…
          </p>
        ) : null}

        {current ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle>모의 투자 현황</CardTitle>
                <CardDescription>
                  모의계좌 · {current.id}
                  {valuationMs !== null
                    ? ` · 평가 기준 ${date(valuationMs)} ${current.valuedAtMs ? "시세" : "확정 봉 종가"}`
                    : ""}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p>
                  초기 모의 자금 {money(current.initialCash)} · 업비트 확정 분봉으로 모의 체결하며
                  수수료와 슬리피지가 적용됩니다.
                </p>
                <p>
                  주문 가능 {money(current.cash)} · 보유 평가액 {money(holdingMarketValue)} ·
                  평가손익 {money(current.unrealizedPnl)} · 총 손익 {money(totalPnl)} · 추정 수익률{" "}
                  {current.totalReturnPct.toFixed(2)}%
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>전략 상태</CardTitle>
                <CardDescription>
                  {getCryptoStrategy(current.strategyId).name} · v{current.strategyVersion} ·{" "}
                  {statusText[current.status]} ·{" "}
                  {marketNameByCode.get(current.market)
                    ? `${marketNameByCode.get(current.market)} (${current.market})`
                    : current.market}{" "}
                  · {timeframeLabel(current.timeframe)}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {current.error ? (
                  <p role="alert" className="break-words text-sm text-destructive">
                    {current.error}
                  </p>
                ) : null}
                {current.warning ? (
                  <p className="text-sm text-muted-foreground">최근 경고: {current.warning}</p>
                ) : null}
                {error && !isDialogOpen && !dialog && !toggleMode ? (
                  <Alert variant="destructive" role="alert">
                    <AlertDescription className="break-words">{error}</AlertDescription>
                  </Alert>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={openSettings}>
                    <LockKeyhole aria-hidden="true" />
                    매매 설정
                  </Button>
                  <Button
                    aria-pressed={current.active}
                    className={
                      current.active
                        ? "bg-emerald-100 text-emerald-900 hover:bg-emerald-200 dark:bg-emerald-950 dark:text-emerald-100 dark:hover:bg-emerald-900"
                        : "bg-amber-100 text-amber-900 hover:bg-amber-200 dark:bg-amber-950 dark:text-amber-100 dark:hover:bg-amber-900"
                    }
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setToggleMode(current.active ? "off" : "on");
                    }}
                  >
                    {current.active ? "자동 매매 ON" : "자동 매매 OFF"}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!inactive || busy || !hasVersionUpdate}
                    onClick={() => {
                      setError(null);
                      setDialog("version");
                    }}
                  >
                    전략 버전 업데이트
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!inactive || busy}
                    onClick={() => {
                      setError(null);
                      setDialog("remove");
                    }}
                  >
                    전략 제거
                  </Button>
                </div>
                <p className="text-sm text-muted-foreground">
                  {!inactive
                    ? "설정 수정, 수동 버전 업데이트 및 제거는 자동 매매를 끈 후 가능합니다."
                    : "자동 매매가 꺼져 있으면 매수, 매도 및 손절이 실행되지 않습니다."}
                </p>
                <p className="text-sm text-muted-foreground">
                  호환되는 전략 버전은 활성화할 때와 다음 실행 전에 자동 적용됩니다.
                </p>
                {current.strategyVersion !== current.latestStrategyVersion &&
                current.versionUpdateBlocker ? (
                  <p className="text-sm text-muted-foreground">
                    최신 버전(v{current.latestStrategyVersion}) 안내: {current.versionUpdateBlocker}
                  </p>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>보유 종목</CardTitle>
                <CardDescription>전략이 보유 중인 코인 포지션입니다.</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {["종목", "관리", "수량", "매수 평단가", "현재가", "평가액", "평가손익"].map(
                          (header) => (
                            <TableHead key={header}>{header}</TableHead>
                          ),
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {current.holding ? (
                        <TableRow>
                          <TableCell>
                            {marketNameByCode.get(current.holding.market)
                              ? `${marketNameByCode.get(current.holding.market)} (${current.holding.market})`
                              : current.holding.market}
                          </TableCell>
                          <TableCell>전략</TableCell>
                          <TableCell className="tabular-nums">
                            {qtyText(current.holding.quantity)}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {money(current.holding.averagePrice)}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {money(current.holding.lastPrice)}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {money(holdingMarketValue)}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {money(current.unrealizedPnl)}
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </TableBody>
                  </Table>
                </div>
                {!current.holding ? (
                  <p className="mt-2 text-sm text-muted-foreground">
                    표시할 보유 종목이 없습니다.
                  </p>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>주문 내역</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {["시간", "종목", "방향", "수량", "체결가", "수수료", "실현 손익", "사유"].map(
                          (header) => (
                            <TableHead key={header}>{header}</TableHead>
                          ),
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {current.trades.map((trade) => (
                        <TableRow key={trade.id}>
                          <TableCell className="whitespace-nowrap">
                            {date(trade.filledAtMs)}
                          </TableCell>
                          <TableCell>{trade.market}</TableCell>
                          <TableCell>{trade.side === "BUY" ? "매수" : "매도"}</TableCell>
                          <TableCell className="tabular-nums">{qtyText(trade.quantity)}</TableCell>
                          <TableCell className="tabular-nums">{money(trade.price)}</TableCell>
                          <TableCell className="tabular-nums">{money(trade.fee)}</TableCell>
                          <TableCell className="tabular-nums">{money(trade.pnl)}</TableCell>
                          <TableCell>{cryptoReasonLabel(trade.reason)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                {current.trades.length === 0 ? (
                  <p className="mt-2 text-sm text-muted-foreground">주문 내역이 없습니다.</p>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>이벤트</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {current.events.length > 0 ? (
                  current.events.map((event) => (
                    <p key={event.id}>
                      {date(event.createdAtMs)} · {event.severity} · {event.message}
                    </p>
                  ))
                ) : (
                  <p className="text-muted-foreground">이벤트가 없습니다.</p>
                )}
              </CardContent>
            </Card>
          </>
        ) : null}

        {/* 매매 설정 다이얼로그 (기존 계좌 조회·이름 변경 / 새 계좌 생성 공용) */}
        <Dialog
          open={isDialogOpen}
          onOpenChange={(open) => {
            if (!open) closeSettingsDialog();
          }}
        >
          <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl">
            <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12 lg:px-7">
              <DialogTitle className="text-lg font-semibold">매매 설정</DialogTitle>
            </DialogHeader>
            <div className="min-h-0 min-w-0 space-y-5 overflow-y-auto overscroll-contain px-5 py-5 lg:px-7">
              <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start lg:gap-8">
                <DialogDescription className="leading-relaxed break-keep">
                  백테스트의 설정을 사용합니다. 현재 코인 단기 체결 엔진은 업비트 확정 분봉으로
                  모의 체결합니다. 저장과 활성화는 별도 단계입니다.
                </DialogDescription>
                {isCreateDialogOpen ? (
                  <div className="min-w-0 space-y-3">
                    {!urlSourceId ? (
                      <div className="space-y-1.5">
                        <Label htmlFor="crypto-source-run">원본 백테스트</Label>
                        {completedRunsQuery.isPending ? (
                          <p className="text-xs text-muted-foreground">완료된 백테스트 조회 중…</p>
                        ) : completedRuns.length > 0 ? (
                          <select
                            id="crypto-source-run"
                            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                            value={effectiveSourceId ?? ""}
                            disabled={busy}
                            onChange={(event) => setPickedSourceId(event.target.value)}
                          >
                            {completedRuns.map((run) => (
                              <option key={run.id} value={run.id}>
                                {getCryptoStrategy(run.request.strategyId).name} ·{" "}
                                {run.request.market} ({run.request.timeframe}) ·{" "}
                                {run.request.startDate} ~ {run.request.endDate}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className="space-y-2 text-sm text-muted-foreground">
                            <p>완료된 코인 단기 백테스트가 없습니다.</p>
                            <Button asChild size="sm" variant="outline">
                              <Link to="/backtests/crypto/new">코인 단기 백테스트 실행</Link>
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : null}
                    {activeSource ? (
                      <>
                        <div className="space-y-1.5">
                          <Label htmlFor="crypto-preset-title">모의투자 이름 (선택)</Label>
                          <Input
                            id="crypto-preset-title"
                            maxLength={80}
                            value={title}
                            disabled={busy}
                            onChange={(event) => setTitle(event.target.value)}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="crypto-initial-cash">초기 모의자금 (원)</Label>
                          <Input
                            id="crypto-initial-cash"
                            type="number"
                            min={10_000}
                            max={1e15}
                            step={100_000}
                            disabled={busy}
                            value={Number.isFinite(initialCash) ? initialCash : ""}
                            onChange={(event) =>
                              setInitialCash(event.target.value ? Number(event.target.value) : NaN)
                            }
                          />
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : current ? (
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="crypto-preset-title">모의투자 이름 (선택)</Label>
                    <Input
                      id="crypto-preset-title"
                      maxLength={80}
                      value={title}
                      disabled={busy}
                      onChange={(event) => setTitle(event.target.value)}
                    />
                  </div>
                ) : null}
              </div>

              {isCreateDialogOpen ? (
                sourceQuery.isPending ? (
                  <p className="text-sm text-muted-foreground">백테스트 설정을 불러오는 중…</p>
                ) : sourceQuery.isError ? (
                  <Alert variant="destructive" role="alert">
                    <AlertDescription>
                      백테스트 조회 실패: {errorText(sourceQuery.error)}
                    </AlertDescription>
                  </Alert>
                ) : sourceQuery.data && sourceQuery.data.status !== "COMPLETED" ? (
                  <Alert variant="destructive" role="alert">
                    <AlertDescription>
                      완료된 코인 단기 백테스트만 모의계좌로 가져올 수 있습니다.
                    </AlertDescription>
                  </Alert>
                ) : activeSource ? (
                  <CryptoSettings
                    request={activeSource.request}
                    version={activeSource.strategyVersion}
                    initialCash={Number.isFinite(initialCash) ? initialCash : activeSource.request.initialCash}
                    marketName={marketNameByCode.get(activeSource.request.market)}
                  />
                ) : null
              ) : current ? (
                <>
                  <CryptoSettings
                    request={current.request}
                    version={current.strategyVersion}
                    initialCash={current.initialCash}
                    marketName={marketNameByCode.get(current.market)}
                  />
                  {current.sourceRunId ? (
                    <p className="break-all text-xs text-muted-foreground">
                      원본 백테스트{" "}
                      <Link
                        className="underline"
                        to={`/backtests/crypto/${encodeURIComponent(current.sourceRunId)}`}
                      >
                        {current.sourceRunId}
                      </Link>
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>

            {error ? (
              <Alert
                variant="destructive"
                role="alert"
                className="max-h-[25dvh] shrink-0 overflow-y-auto rounded-none"
              >
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {(isCreateDialogOpen && activeSource) || (!isCreateDialogOpen && current) ? (
              <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end px-5 py-3 lg:px-7">
                {isCreateDialogOpen && activeSource ? (
                  <Button
                    type="button"
                    className="flex-1 sm:flex-none"
                    disabled={
                      busy ||
                      !Number.isFinite(initialCash) ||
                      initialCash < 10_000 ||
                      initialCash > 1e15
                    }
                    onClick={() =>
                      createMutation.mutate({
                        sourceRunId: activeSource.id,
                        title: title.trim() || undefined,
                        initialCash,
                      })
                    }
                  >
                    설정 저장
                  </Button>
                ) : current ? (
                  <Button
                    type="button"
                    className="flex-1 sm:flex-none"
                    disabled={busy || !title.trim() || title.trim() === current.title}
                    onClick={() =>
                      renameMutation.mutate({
                        id: current.id,
                        title: title.trim(),
                        expectedRevision: current.revision,
                      })
                    }
                  >
                    이름 저장
                  </Button>
                ) : null}
              </DialogFooter>
            ) : null}
          </DialogContent>
        </Dialog>

        {/* 자동 매매 ON/OFF 확인 AlertDialog */}
        <AlertDialog
          open={toggleMode !== null}
          onOpenChange={(open) => {
            if (!open && !toggleMutation.isPending) setToggleMode(null);
          }}
        >
          <AlertDialogContent
            className={
              toggleMode === "on"
                ? "bg-emerald-50 dark:bg-emerald-950"
                : "bg-amber-50 dark:bg-amber-950"
            }
          >
            <AlertDialogTitle className="text-lg font-semibold">
              {toggleMode === "on" ? "자동 매매를 켤까요?" : "자동 매매를 끌까요?"}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-muted-foreground">
              {toggleMode === "on"
                ? "저장된 설정으로 모의 자동 매매를 시작합니다. 다음 확정 분봉부터 백테스트와 동일한 전략 규칙으로 가상 체결합니다."
                : current?.status === "ERROR"
                  ? "오류 상태를 정리하고 자동 매매를 완전히 끕니다. 보유 코인은 자동으로 매도하지 않습니다."
                  : "자동 매매를 중지합니다. 보유 코인은 자동으로 매도하지 않습니다."}
            </AlertDialogDescription>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <AlertDialogCancel asChild>
                <Button variant="outline" disabled={toggleMutation.isPending}>
                  취소
                </Button>
              </AlertDialogCancel>
              <Button
                disabled={!current || toggleMutation.isPending}
                onClick={() => {
                  if (current && toggleMode) {
                    toggleMutation.mutate({
                      id: current.id,
                      active: toggleMode === "on",
                      expectedRevision: current.revision,
                    });
                  }
                }}
              >
                {toggleMode === "on" ? "켜기" : "끄기"}
              </Button>
            </div>
          </AlertDialogContent>
        </AlertDialog>

        {/* 전략 제거 / 전략 버전 업데이트 다이얼로그 */}
        <Dialog
          open={dialog !== null}
          onOpenChange={(open) => {
            if (!open && !busy) setDialog(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {dialog === "remove" ? "전략 제거" : "전략 버전 업데이트"}
              </DialogTitle>
              <DialogDescription>
                {dialog === "remove"
                  ? "선택한 코인 모의계좌와 체결·이벤트 기록을 목록에서 제거합니다. 원본 백테스트는 유지됩니다."
                  : "자동 매매가 꺼진 상태에서만 변경됩니다."}
              </DialogDescription>
            </DialogHeader>
            {dialog === "version" && current ? (
              <p className="text-sm">
                v{current.strategyVersion} → v{current.latestStrategyVersion}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setDialog(null)}>
                취소
              </Button>
              {dialog === "remove" ? (
                <Button
                  variant="destructive"
                  disabled={!current || !inactive || busy}
                  onClick={() => current && deleteMutation.mutate(current.id)}
                >
                  제거
                </Button>
              ) : (
                <Button
                  disabled={!current || !inactive || !hasVersionUpdate || busy}
                  onClick={() =>
                    current &&
                    versionMutation.mutate({
                      id: current.id,
                      expectedRevision: current.revision,
                      targetVersion: current.latestStrategyVersion,
                    })
                  }
                >
                  전략 버전 업데이트
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
