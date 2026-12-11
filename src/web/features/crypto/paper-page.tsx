import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import {
  cryptoBacktestRequestSchema,
  type CryptoBacktestRequest,
  type CryptoPaperAccountDetail,
  type CryptoPaperAccountSummary,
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
  cryptoReasonLabel,
  getCryptoStrategy,
} from "@shared/crypto-strategies";
import { api, ApiError, postJson } from "@/lib/api-client";
import { timeframeLabel } from "@/lib/format";
import { TargetModeBadge } from "@/components/strategy-track-tabs";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
const qtyText = (value: number) => value.toLocaleString("ko-KR", { maximumFractionDigits: 8 });
const date = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleString("ko-KR"));
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "요청에 실패했습니다.";
const todayUtc = () => new Date().toISOString().slice(0, 10);

const statusText: Record<CryptoPaperAccountSummary["status"], string> = {
  ACTIVE: "활성",
  INACTIVE: "꺼짐",
  ERROR: "오류",
};

function defaultCryptoPaperRequest(
  strategyId: CryptoStrategyId = "crypto-donchian-breakout",
): CryptoBacktestRequest {
  const def = getCryptoStrategy(strategyId);
  const today = todayUtc();
  return cryptoBacktestRequestSchema.parse({
    mode: "SINGLE",
    strategyId,
    market: strategyId === "crypto-btc-rs-breakout" ? "KRW-ETH" : "KRW-BTC",
    timeframe: def.defaultTimeframe,
    startDate: today,
    endDate: today,
    initialCash: 10_000_000,
    parameters: { ...def.defaults },
    execution: {
      feeBps: 5,
      slippageBps: 5,
      maxParticipationPct: 10,
    },
  });
}

/** 코인 모의투자 화면 — 주식 일봉·주식 분봉 모의투자 화면과 동일한 3트랙 틀·직접 생성·OFF 수정을 제공한다. */
export function CryptoPaperPage() {
  const [params, setParams] = useSearchParams();
  const urlSourceId = params.get("source");
  const selectedId = params.get("accountId");
  const client = useQueryClient();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pickedBacktestId, setPickedBacktestId] = useState<string>("");
  const [importedSourceRunId, setImportedSourceRunId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CryptoBacktestRequest>(() => defaultCryptoPaperRequest());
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

  // 선택적 백테스트 불러오기용 목록 (생성 모달이 열렸을 때만 조회)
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

  const urlSourceQuery = useQuery({
    queryKey: ["crypto", "backtest", urlSourceId],
    queryFn: ({ signal }) =>
      api<CryptoRunDetail>(`/crypto/backtests/${encodeURIComponent(urlSourceId!)}`, { signal }),
    enabled: Boolean(urlSourceId),
  });

  // 백테스트 상세에서 ?source=<runId>로 넘어오면 해당 설정을 프리필한 편집 가능한 생성 모달을 연다.
  const [appliedUrlSource, setAppliedUrlSource] = useState<string | null>(null);
  useEffect(() => {
    if (!urlSourceId || appliedUrlSource === urlSourceId) return;
    const run = urlSourceQuery.data;
    if (!run || run.status !== "COMPLETED") return;
    setAppliedUrlSource(urlSourceId);
    setCreating(true);
    setDraft(run.request);
    setImportedSourceRunId(run.id);
    setPickedBacktestId(run.id);
    setTitle(
      `${getCryptoStrategy(run.request.strategyId).name} · ${run.request.market} (${run.request.timeframe})`,
    );
    setInitialCash(run.request.initialCash);
    setError(null);
    setSettingsOpen(true);
  }, [urlSourceId, appliedUrlSource, urlSourceQuery.data]);

  const current = detailQuery.data?.account ?? null;

  const createMutation = useMutation({
    mutationFn: (payload: {
      request: CryptoBacktestRequest;
      title?: string;
      initialCash: number;
      sourceRunId?: string | null;
    }) => postJson<{ account: CryptoPaperAccountDetail }>("/crypto/paper/accounts", payload),
    onSuccess: (data) => {
      client.setQueryData(["crypto", "paper", "account", data.account.id], data);
      void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
      setError(null);
      setCreating(false);
      setSettingsOpen(false);
      setImportedSourceRunId(null);
      setPickedBacktestId("");
      setParams({ accountId: data.account.id }, { replace: true });
    },
    onError: (err) => setError(errorText(err)),
  });

  const updateMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      expectedRevision: number;
      request: CryptoBacktestRequest;
      title?: string;
      initialCash?: number;
    }) =>
      api<{ account: CryptoPaperAccountDetail }>(
        `/crypto/paper/accounts/${encodeURIComponent(payload.id)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            expectedRevision: payload.expectedRevision,
            request: payload.request,
            title: payload.title,
            initialCash: payload.initialCash,
          }),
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
    updateMutation.isPending ||
    toggleMutation.isPending ||
    renameMutation.isPending ||
    versionMutation.isPending ||
    deleteMutation.isPending;

  const openSettings = () => {
    if (!current) return;
    setCreating(false);
    setDraft(current.request);
    setImportedSourceRunId(current.sourceRunId);
    setTitle(current.title);
    setInitialCash(current.initialCash);
    setError(null);
    setSettingsOpen(true);
  };

  const openNew = () => {
    const base = defaultCryptoPaperRequest();
    setCreating(true);
    setDraft(base);
    setImportedSourceRunId(null);
    setPickedBacktestId("");
    setTitle("");
    setInitialCash(base.initialCash);
    setError(null);
    setSettingsOpen(true);
  };

  const closeSettingsDialog = () => {
    if (busy) return;
    setSettingsOpen(false);
    setCreating(false);
    setPickedBacktestId("");
    setError(null);
    if (urlSourceId) {
      setParams(activeAccountId ? { accountId: activeAccountId } : {}, { replace: true });
    }
  };

  const setParam = (key: string, value: number) =>
    setDraft(
      (prev) =>
        ({
          ...prev,
          parameters: { ...prev.parameters, [key]: value },
        }) as CryptoBacktestRequest,
    );

  const setExecution = <K extends keyof CryptoBacktestRequest["execution"]>(
    key: K,
    value: number,
  ) =>
    setDraft((prev) => ({
      ...prev,
      execution: { ...prev.execution, [key]: value },
    }));

  const saveSettings = () => {
    if (!Number.isFinite(initialCash) || initialCash < 10_000 || initialCash > 1e15) {
      setError("초기 모의자금은 10,000원 이상으로 입력하세요.");
      return;
    }
    const parsed = cryptoBacktestRequestSchema.safeParse({
      ...draft,
      initialCash,
    });
    if (!parsed.success) {
      setError(parsed.error.issues.map((i) => i.message).join(" · "));
      return;
    }
    if (creating) {
      createMutation.mutate({
        request: parsed.data,
        title: title.trim() || undefined,
        initialCash,
        sourceRunId: importedSourceRunId,
      });
      return;
    }
    if (!current) return;
    updateMutation.mutate({
      id: current.id,
      expectedRevision: current.revision,
      request: parsed.data,
      title: title.trim() || undefined,
      ...(current.canEditInitialCash ? { initialCash } : {}),
    });
  };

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
  const fieldsDisabled = busy || (!creating && !inactive);
  const canChangeTarget = creating || Boolean(current?.canChangeTarget);
  const canEditInitialCash = creating || Boolean(current?.canEditInitialCash);
  const draftStrategy = getCryptoStrategy(draft.strategyId);

  return (
    <div className="space-y-4">
      <PaperNavigation mode="crypto" />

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
        <p className="text-sm text-muted-foreground">
          등록된 코인 모의투자가 없습니다. 새 모의투자를 만들어 주세요.
        </p>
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
              <CardTitle>모의투자 현황</CardTitle>
              <CardDescription>
                모의계좌 · {current.id}
                {valuationMs !== null
                  ? ` · 평가 기준 ${date(valuationMs)} ${current.valuedAtMs ? "시세" : "확정 봉 종가"}`
                  : ""}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p>
                초기 모의자금 {money(current.initialCash)} · 업비트 확정 분봉으로 모의 체결하며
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
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle>모의투자 운용</CardTitle>
                <TargetModeBadge track="crypto" />
              </div>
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
              {error && !settingsOpen && !dialog && !toggleMode ? (
                <Alert variant="destructive" role="alert">
                  <AlertDescription className="break-words">{error}</AlertDescription>
                </Alert>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={openSettings}>
                  {!inactive ? <LockKeyhole aria-hidden="true" /> : null}
                  모의투자 설정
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
                  모의투자 삭제
                </Button>
              </div>
              <p className="text-sm text-muted-foreground">
                {!inactive
                  ? "설정 수정, 수동 버전 업데이트 및 삭제는 자동 매매를 끈 후 가능합니다."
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
                        <TableCell className="tabular-nums">{money(holdingMarketValue)}</TableCell>
                        <TableCell className="tabular-nums">
                          {money(current.unrealizedPnl)}
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </TableBody>
                </Table>
              </div>
              {!current.holding ? (
                <p className="mt-2 text-sm text-muted-foreground">표시할 보유 종목이 없습니다.</p>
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

      {/* 모의투자 설정 다이얼로그 (직접 생성 + 선택적 백테스트 불러오기 + OFF 수정) */}
      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          if (!open) closeSettingsDialog();
        }}
      >
        <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl">
          <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12 lg:px-7">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="text-lg font-semibold">
                {creating ? "새 모의투자 설정" : "모의투자 설정"}
              </DialogTitle>
              <TargetModeBadge track="crypto" />
            </div>
          </DialogHeader>
          <div className="min-h-0 min-w-0 space-y-5 overflow-y-auto overscroll-contain px-5 py-5 lg:px-7">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start lg:gap-8">
              <DialogDescription className="leading-relaxed break-keep">
                코인 모의투자는 업비트 확정 캔들로 24시간 모의 체결합니다. 저장과 자동 매매
                활성화는 별도 단계이며, OFF 상태에서 설정을 수정할 수 있습니다.
              </DialogDescription>
              <div className="min-w-0 space-y-2">
                <Label htmlFor="crypto-preset-title">모의투자 이름 (선택)</Label>
                <Input
                  id="crypto-preset-title"
                  maxLength={80}
                  value={title}
                  placeholder={`${draftStrategy.name} · ${draft.market} (${draft.timeframe})`}
                  disabled={busy}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
            </div>

            {creating ? (
              <div className="rounded-lg border bg-muted/30 p-3.5">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[14rem] flex-1 space-y-1.5">
                    <Label htmlFor="crypto-import-backtest" className="text-xs">
                      완료된 코인 백테스트에서 설정 불러오기 (선택)
                    </Label>
                    <select
                      id="crypto-import-backtest"
                      className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                      value={pickedBacktestId}
                      disabled={busy || completedRunsQuery.isPending}
                      onChange={(e) => setPickedBacktestId(e.target.value)}
                    >
                      <option value="">직접 설정하거나 기존 백테스트를 선택하세요</option>
                      {completedRuns.map((run) => (
                        <option key={run.id} value={run.id}>
                          {getCryptoStrategy(run.request.strategyId).name} · {run.request.market} (
                          {run.request.timeframe}) · {run.request.startDate} ~ {run.request.endDate}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!pickedBacktestId}
                    onClick={() => {
                      const matched = completedRuns.find((run) => run.id === pickedBacktestId);
                      if (!matched) return;
                      setDraft(matched.request);
                      setInitialCash(matched.request.initialCash);
                      setImportedSourceRunId(matched.id);
                      if (!title.trim()) {
                        setTitle(
                          `${getCryptoStrategy(matched.request.strategyId).name} · ${matched.request.market} (${matched.request.timeframe})`,
                        );
                      }
                      setError(null);
                    }}
                  >
                    설정 불러오기
                  </Button>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  불러온 뒤에도 아래의 모든 파라미터와 자금·리스크 값을 자유롭게 수정할 수 있습니다.
                </p>
              </div>
            ) : null}

            <fieldset
              disabled={fieldsDisabled}
              className="grid min-w-0 gap-6 border-t pt-5 lg:grid-cols-2 lg:gap-8"
            >
              <section className="min-w-0 space-y-4">
                <div className="space-y-3">
                  <h3 className="font-semibold">1. 전략 및 파라미터</h3>
                  <div className="space-y-1.5">
                    <Label htmlFor="crypto-paper-strategy">코인 전략</Label>
                    <Select
                      disabled={fieldsDisabled || !canChangeTarget}
                      value={draft.strategyId}
                      onValueChange={(value) => {
                        const next = CRYPTO_STRATEGIES.find((item) => item.id === value);
                        if (!next) return;
                        setDraft(
                          (prev) =>
                            ({
                              ...prev,
                              strategyId: next.id,
                              market:
                                next.id === "crypto-btc-rs-breakout" && prev.market === "KRW-BTC"
                                  ? "KRW-ETH"
                                  : prev.market,
                              timeframe: next.timeframes.includes(prev.timeframe)
                                ? prev.timeframe
                                : next.defaultTimeframe,
                              parameters: { ...next.defaults },
                            }) as CryptoBacktestRequest,
                        );
                      }}
                    >
                      <SelectTrigger id="crypto-paper-strategy">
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
                    {!creating && !canChangeTarget ? (
                      <p className="text-xs text-muted-foreground">
                        보유 포지션이 없을 때만 전략·종목·봉 주기를 변경할 수 있습니다.
                      </p>
                    ) : null}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {draftStrategy.fields.map((field) => (
                      <div key={field.key} className="space-y-1">
                        <Label htmlFor={`crypto-param-${field.key}`}>{field.label}</Label>
                        <Input
                          id={`crypto-param-${field.key}`}
                          type="number"
                          step={field.step ?? 1}
                          min={field.min}
                          max={field.max}
                          value={
                            (draft.parameters as Record<string, number>)[field.key] ??
                            draftStrategy.defaults[field.key] ??
                            0
                          }
                          onChange={(e) => setParam(field.key, Number(e.target.value))}
                        />
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-3 border-t pt-4">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold">2. 투자 대상</h3>
                    <TargetModeBadge track="crypto" />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="crypto-paper-market">종목 (업비트 KRW 마켓)</Label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {CRYPTO_MAJOR_MARKETS.map((market) => (
                        <Button
                          key={market}
                          type="button"
                          size="sm"
                          disabled={fieldsDisabled || !canChangeTarget}
                          variant={draft.market === market ? "default" : "outline"}
                          onClick={() => setDraft((prev) => ({ ...prev, market }))}
                        >
                          {market}
                        </Button>
                      ))}
                      <Input
                        id="crypto-paper-market"
                        className="w-36"
                        disabled={fieldsDisabled || !canChangeTarget}
                        value={draft.market}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            market: e.target.value.trim().toUpperCase(),
                          }))
                        }
                        placeholder="KRW-BTC"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="crypto-paper-tf">봉 주기</Label>
                    <Select
                      disabled={fieldsDisabled || !canChangeTarget}
                      value={draft.timeframe}
                      onValueChange={(tf) =>
                        setDraft((prev) => ({ ...prev, timeframe: tf as CryptoTimeframe }))
                      }
                    >
                      <SelectTrigger id="crypto-paper-tf">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {draftStrategy.timeframes.map((tf) => (
                          <SelectItem key={tf} value={tf}>
                            {timeframeLabel(tf)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </section>

              <section className="min-w-0 space-y-4 border-t pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
                <h3 className="font-semibold">3. 자금 · 체결 및 리스크</h3>
                <div className="space-y-1.5">
                  <Label htmlFor="crypto-initial-cash">초기 모의자금 (원)</Label>
                  <Input
                    id="crypto-initial-cash"
                    type="number"
                    min={10_000}
                    max={1e15}
                    step={100_000}
                    disabled={fieldsDisabled || !canEditInitialCash}
                    value={Number.isFinite(initialCash) ? initialCash : ""}
                    onChange={(event) =>
                      setInitialCash(event.target.value ? Number(event.target.value) : NaN)
                    }
                  />
                  {!creating && !canEditInitialCash ? (
                    <p className="text-xs text-muted-foreground">
                      첫 체결 이후에는 초기 모의자금을 변경할 수 없습니다.
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  {CRYPTO_RISK_FIELDS.map((field) => (
                    <div key={field.key} className="space-y-1">
                      <Label htmlFor={`crypto-risk-${field.key}`}>{field.label}</Label>
                      <Input
                        id={`crypto-risk-${field.key}`}
                        type="number"
                        step={field.step ?? 1}
                        min={field.min}
                        max={field.max}
                        value={
                          (draft.parameters as Record<string, number>)[field.key] ??
                          draftStrategy.defaults[field.key] ??
                          0
                        }
                        onChange={(e) => setParam(field.key, Number(e.target.value))}
                      />
                    </div>
                  ))}
                </div>
                <div className="grid gap-3 border-t pt-4 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="crypto-exec-fee">수수료 (bps)</Label>
                    <Input
                      id="crypto-exec-fee"
                      type="number"
                      step="0.5"
                      min={0}
                      max={500}
                      value={draft.execution.feeBps}
                      onChange={(e) => setExecution("feeBps", Number(e.target.value))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="crypto-exec-slip">슬리피지 (bps)</Label>
                    <Input
                      id="crypto-exec-slip"
                      type="number"
                      step="0.5"
                      min={0}
                      max={500}
                      value={draft.execution.slippageBps}
                      onChange={(e) => setExecution("slippageBps", Number(e.target.value))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="crypto-exec-part">최대 참여율 (%)</Label>
                    <Input
                      id="crypto-exec-part"
                      type="number"
                      step="1"
                      min={0.5}
                      max={100}
                      value={draft.execution.maxParticipationPct}
                      onChange={(e) => setExecution("maxParticipationPct", Number(e.target.value))}
                    />
                  </div>
                </div>
                {!creating && current?.sourceRunId ? (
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
              </section>
            </fieldset>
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

          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end gap-2 border-t px-5 py-3 lg:px-7">
            {!creating && current && !inactive ? (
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
            ) : (
              <Button
                type="button"
                className="flex-1 sm:flex-none"
                disabled={busy}
                onClick={saveSettings}
              >
                설정 저장
              </Button>
            )}
          </DialogFooter>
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

      {/* 모의투자 삭제 / 전략 버전 업데이트 다이얼로그 */}
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDialog(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog === "remove" ? "모의투자 삭제" : "전략 버전 업데이트"}
            </DialogTitle>
            <DialogDescription>
              {dialog === "remove"
                ? "이 모의투자 계좌와 주문 기록만 목록에서 삭제합니다. 전략과 기존 백테스트 이력은 삭제되지 않습니다."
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
                모의투자 삭제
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
  );
}
