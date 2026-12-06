import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import type {
  CryptoPaperAccountDetail,
  CryptoPaperAccountSummary,
  CryptoRunDetail,
} from "@shared/crypto-short-term";
import { cryptoReasonLabel, getCryptoStrategy } from "@shared/crypto-strategies";
import { api, ApiError, postJson } from "@/lib/api-client";
import { Badge } from "@/components/ui/badge";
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
import { PaperNavigation } from "./paper-navigation";

const money = (value: number) =>
  `${value.toLocaleString("ko-KR", { maximumFractionDigits: 4 })}원`;
const pct = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
const dateTime = (ms: number | null) => (ms ? new Date(ms).toLocaleString("ko-KR") : "없음");
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "요청에 실패했습니다.";

const statusText: Record<CryptoPaperAccountSummary["status"], string> = {
  ACTIVE: "활성",
  INACTIVE: "꺼짐",
  ERROR: "문제",
};

export function CryptoPaperPage() {
  const [params, setParams] = useSearchParams();
  const sourceId = params.get("source");
  const selectedId = params.get("accountId");
  const client = useQueryClient();

  const [toggleTarget, setToggleTarget] = useState<"on" | "off" | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [renameValue, setRenameValue] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ["crypto", "paper", "accounts"],
    queryFn: ({ signal }) =>
      api<{ accounts: CryptoPaperAccountSummary[] }>("/crypto/paper/accounts", { signal }),
    refetchInterval: (query) =>
      query.state.data?.accounts.some((a) => a.active) ? 10_000 : false,
  });

  const activeAccountId = selectedId ?? listQuery.data?.accounts[0]?.id ?? null;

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

  const sourceQuery = useQuery({
    queryKey: ["crypto", "backtest", sourceId],
    queryFn: ({ signal }) =>
      api<CryptoRunDetail>(`/crypto/backtests/${encodeURIComponent(sourceId!)}`, { signal }),
    enabled: Boolean(sourceId),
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
      setToggleTarget(null);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        void client.invalidateQueries({ queryKey: ["crypto", "paper"] });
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
      setRenameValue(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      api<void>(`/crypto/paper/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      setDeleteOpen(false);
      setParams({}, { replace: true });
      await client.invalidateQueries({ queryKey: ["crypto", "paper"] });
    },
  });

  const accounts = listQuery.data?.accounts ?? [];
  const current = detailQuery.data?.account ?? null;

  return (
    <div className="space-y-5">
      <PaperNavigation mode="crypto" />

      <div>
        <h2 className="text-lg font-semibold">코인 단기 모의투자</h2>
        <p className="text-sm text-muted-foreground">
          업비트 확정 분봉을 기준으로 백테스트와 동일한 엔진으로 가상 체결합니다. 여러 계좌를 독립적으로
          동시 운용할 수 있으며 실제 주문은 보내지 않습니다.
        </p>
      </div>

      {sourceId && (
        <Card>
          <CardHeader>
            <CardTitle>백테스트 설정으로 새 모의계좌 만들기</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {sourceQuery.isPending && <p className="text-sm">백테스트 조회 중...</p>}
            {sourceQuery.isError && (
              <p role="alert" className="text-sm text-destructive">
                백테스트 조회 실패: {errorText(sourceQuery.error)}
              </p>
            )}
            {sourceQuery.data && sourceQuery.data.status !== "COMPLETED" && (
              <p role="alert" className="text-sm text-destructive">
                완료된 코인 단기 백테스트만 모의계좌로 가져올 수 있습니다.
              </p>
            )}
            {sourceQuery.data?.status === "COMPLETED" && (
              <CreateAccountFromRun
                source={sourceQuery.data}
                onCreated={(account) => {
                  client.setQueryData(["crypto", "paper", "account", account.id], { account });
                  void client.invalidateQueries({ queryKey: ["crypto", "paper", "accounts"] });
                  setParams({ accountId: account.id }, { replace: true });
                }}
              />
            )}
          </CardContent>
        </Card>
      )}

      {listQuery.isError && (
        <p role="alert" className="text-sm text-destructive">
          계좌 목록 조회 실패: {errorText(listQuery.error)}
        </p>
      )}

      {listQuery.isSuccess && accounts.length === 0 && !sourceId && (
        <Card>
          <CardContent className="space-y-3 pt-6">
            <p className="text-sm">
              등록된 코인 단기 모의계좌가 없습니다. 완료된 코인 단기 백테스트에서 새 계좌를 만들어
              시작하세요.
            </p>
            <Button asChild variant="outline">
              <Link to="/backtests/crypto">코인 단기 백테스트 보기</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      {accounts.length > 0 && (
        <div className="grid gap-5 lg:grid-cols-[280px_1fr]">
          <Card className="h-fit">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base">모의계좌 ({accounts.length})</CardTitle>
                <Button asChild size="sm" variant="outline">
                  <Link to="/backtests/crypto">+ 새로 만들기</Link>
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-1.5">
              {accounts.map((acc) => {
                const selected = acc.id === activeAccountId;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => setParams({ accountId: acc.id })}
                    className={`w-full rounded-md border p-2.5 text-left transition-colors ${
                      selected
                        ? "border-primary bg-accent/60"
                        : "border-transparent hover:bg-muted/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">{acc.title}</span>
                      <Badge
                        variant={
                          acc.status === "ERROR"
                            ? "destructive"
                            : acc.status === "ACTIVE"
                              ? "default"
                              : "secondary"
                        }
                      >
                        {statusText[acc.status]}
                      </Badge>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        {acc.market} · {acc.timeframe}
                      </span>
                      <span
                        className={
                          acc.totalReturnPct > 0
                            ? "text-gain"
                            : acc.totalReturnPct < 0
                              ? "text-loss"
                              : ""
                        }
                      >
                        {pct(acc.totalReturnPct)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          <div className="space-y-4">
            {detailQuery.isPending && <p className="text-sm text-muted-foreground">계좌 상세 조회 중...</p>}
            {current && (
              <>
                <Card>
                  <CardHeader>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <CardTitle>{current.title}</CardTitle>
                        <CardDescription>
                          {getCryptoStrategy(current.strategyId).name} · {current.market} (
                          {current.timeframe}) · 마지막 확정 봉: {dateTime(current.lastBarMs)}
                        </CardDescription>
                      </div>
                      <Badge
                        variant={
                          current.status === "ERROR"
                            ? "destructive"
                            : current.active
                              ? "default"
                              : "secondary"
                        }
                      >
                        {statusText[current.status]}
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {current.error && (
                      <p role="alert" className="text-sm text-destructive">
                        오류: {current.error}
                      </p>
                    )}
                    {current.warning && (
                      <p className="text-xs text-muted-foreground">최근 경고: {current.warning}</p>
                    )}
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                      <Stat label="총 평가 자산" value={money(current.equity)} />
                      <Stat
                        label="총 수익률"
                        value={pct(current.totalReturnPct)}
                        tone={
                          current.totalReturnPct > 0
                            ? "profit"
                            : current.totalReturnPct < 0
                              ? "loss"
                              : undefined
                        }
                      />
                      <Stat label="보유 현금" value={money(current.cash)} />
                      <Stat
                        label="실현 손익"
                        value={money(current.realizedPnl)}
                        tone={
                          current.realizedPnl > 0
                            ? "profit"
                            : current.realizedPnl < 0
                              ? "loss"
                              : undefined
                        }
                      />
                      <Stat
                        label="미실현 손익"
                        value={money(current.unrealizedPnl)}
                        tone={
                          current.unrealizedPnl > 0
                            ? "profit"
                            : current.unrealizedPnl < 0
                              ? "loss"
                              : undefined
                        }
                      />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        className={
                          current.active
                            ? "bg-blue-700 hover:bg-blue-800"
                            : "bg-red-600 hover:bg-red-700"
                        }
                        disabled={toggleMutation.isPending}
                        onClick={() => setToggleTarget(current.active ? "off" : "on")}
                      >
                        {current.active ? "모의투자 OFF" : "모의투자 ON"}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => setRenameValue(current.title)}
                      >
                        이름 변경
                      </Button>
                      {current.sourceRunId && (
                        <Button asChild variant="outline">
                          <Link to={`/backtests/crypto/${encodeURIComponent(current.sourceRunId)}`}>
                            원본 백테스트
                          </Link>
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        disabled={current.active || deleteMutation.isPending}
                        onClick={() => setDeleteOpen(true)}
                      >
                        계좌 삭제
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">보유 포지션</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {current.holding ? (
                      <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                        <Stat label="종목" value={current.holding.market} />
                        <Stat
                          label="보유 수량"
                          value={`${current.holding.quantity.toLocaleString("ko-KR", { maximumFractionDigits: 8 })}개`}
                        />
                        <Stat label="매수 평단가" value={money(current.holding.averagePrice)} />
                        <Stat
                          label="현재 평가단가"
                          value={`${money(current.holding.lastPrice)}${
                            current.valuedAtMs
                              ? ` (${new Date(current.valuedAtMs).toLocaleTimeString("ko-KR")})`
                              : ""
                          }`}
                        />
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">보유 중인 코인이 없습니다.</p>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">모의 체결 내역 · 최근 100건</CardTitle>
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
                          {current.trades.map((trade) => (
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
                              <td className="py-2 pr-3 text-right tabular-nums">
                                {money(trade.price)}
                              </td>
                              <td className="py-2 pr-3 text-right tabular-nums">
                                {money(trade.fee)}
                              </td>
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
                      {current.trades.length === 0 && (
                        <p className="py-3 text-sm text-muted-foreground">체결 내역이 없습니다.</p>
                      )}
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="text-base">활동 로그 · 최근 50건</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-1.5 text-xs">
                    {current.events.map((ev) => (
                      <div key={ev.id} className="flex items-start justify-between gap-3 border-b pb-1.5">
                        <span
                          className={
                            ev.severity === "ERROR"
                              ? "text-destructive"
                              : ev.severity === "WARNING"
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-foreground"
                          }
                        >
                          {ev.message}
                        </span>
                        <span className="shrink-0 text-muted-foreground">
                          {dateTime(ev.createdAtMs)}
                        </span>
                      </div>
                    ))}
                    {current.events.length === 0 && (
                      <p className="text-muted-foreground">활동 기록이 없습니다.</p>
                    )}
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
      )}

      {/* ON/OFF 확인 다이얼로그 */}
      <Dialog
        open={toggleTarget !== null}
        onOpenChange={(open) => {
          if (!open && !toggleMutation.isPending) setToggleTarget(null);
        }}
      >
        <DialogContent
          className={
            toggleTarget === "on"
              ? "bg-red-50 dark:bg-red-950"
              : "bg-blue-50 dark:bg-blue-950"
          }
        >
          <DialogHeader>
            <DialogTitle>
              코인 단기 모의투자를 {toggleTarget === "on" ? "시작" : "중지"}할까요?
            </DialogTitle>
            <DialogDescription>
              {toggleTarget === "on"
                ? "다음 확정 캔들부터 백테스트와 동일한 전략 규칙으로 가상 체결합니다. 실제 주문은 보내지 않습니다."
                : "신규 신호 처리와 대기 주문을 중지합니다. 현금과 보유 코인은 유지됩니다."}
            </DialogDescription>
          </DialogHeader>
          {toggleMutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              변경 실패: {errorText(toggleMutation.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={toggleMutation.isPending}
              onClick={() => setToggleTarget(null)}
            >
              취소
            </Button>
            <Button
              disabled={!current || toggleMutation.isPending}
              onClick={() => {
                if (current && toggleTarget) {
                  toggleMutation.mutate({
                    id: current.id,
                    active: toggleTarget === "on",
                    expectedRevision: current.revision,
                  });
                }
              }}
            >
              {toggleTarget === "on" ? "ON 확인" : "OFF 확인"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 이름 변경 다이얼로그 */}
      <Dialog
        open={renameValue !== null}
        onOpenChange={(open) => {
          if (!open && !renameMutation.isPending) setRenameValue(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>모의계좌 이름 변경</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue ?? ""}
            maxLength={80}
            onChange={(e) => setRenameValue(e.target.value)}
            aria-label="계좌 이름"
          />
          {renameMutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              변경 실패: {errorText(renameMutation.error)}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameValue(null)}>
              취소
            </Button>
            <Button
              disabled={!current || !renameValue?.trim() || renameMutation.isPending}
              onClick={() => {
                if (current && renameValue?.trim()) {
                  renameMutation.mutate({
                    id: current.id,
                    title: renameValue.trim(),
                    expectedRevision: current.revision,
                  });
                }
              }}
            >
              저장
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 계좌 삭제 확인 다이얼로그 */}
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>모의계좌를 삭제할까요?</DialogTitle>
            <DialogDescription>
              선택한 코인 모의계좌와 체결·활동 기록이 영구 삭제됩니다. 원본 백테스트는 유지됩니다.
            </DialogDescription>
          </DialogHeader>
          {deleteMutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              삭제 실패: {errorText(deleteMutation.error)}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteOpen(false)}>
              취소
            </Button>
            <Button
              variant="destructive"
              disabled={!current || deleteMutation.isPending}
              onClick={() => current && deleteMutation.mutate(current.id)}
            >
              삭제 확인
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CreateAccountFromRun({
  source,
  onCreated,
}: {
  source: CryptoRunDetail;
  onCreated: (account: CryptoPaperAccountDetail) => void;
}) {
  const defaultTitle = `${getCryptoStrategy(source.request.strategyId).name} · ${source.request.market} (${source.request.timeframe})`;
  const [title, setTitle] = useState(defaultTitle);
  const [initialCash, setInitialCash] = useState(source.request.initialCash);

  const mutation = useMutation({
    mutationFn: () =>
      postJson<{ account: CryptoPaperAccountDetail }>("/crypto/paper/accounts", {
        sourceRunId: source.id,
        title: title.trim() || undefined,
        initialCash,
      }),
    onSuccess: (data) => onCreated(data.account),
  });

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {getCryptoStrategy(source.request.strategyId).name} · {source.request.market} (
        {source.request.timeframe}) · 원본 기간 {source.request.startDate} ~ {source.request.endDate}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Label className="grid gap-1.5 text-xs">
          <span>모의계좌 이름</span>
          <Input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
        </Label>
        <Label className="grid gap-1.5 text-xs">
          <span>초기 모의자금 (원)</span>
          <Input
            type="number"
            min={10_000}
            max={1e15}
            step={100_000}
            value={Number.isFinite(initialCash) ? initialCash : ""}
            onChange={(e) => setInitialCash(e.target.value ? Number(e.target.value) : NaN)}
          />
        </Label>
      </div>
      {mutation.isError && (
        <p role="alert" className="text-sm text-destructive">
          계좌 생성 실패: {errorText(mutation.error)}
        </p>
      )}
      <Button
        disabled={
          mutation.isPending ||
          !Number.isFinite(initialCash) ||
          initialCash < 10_000 ||
          initialCash > 1e15
        }
        onClick={() => mutation.mutate()}
      >
        {mutation.isPending ? "생성 중..." : "OFF 상태로 새 계좌 만들기"}
      </Button>
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: "profit" | "loss";
}) {
  return (
    <div className="rounded-lg bg-muted/50 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={`mt-1 text-sm font-semibold tabular-nums ${
          tone === "profit" ? "text-gain" : tone === "loss" ? "text-loss" : ""
        }`}
      >
        {value}
      </p>
    </div>
  );
}
