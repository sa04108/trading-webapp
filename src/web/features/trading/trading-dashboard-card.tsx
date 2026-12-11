import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { CryptoPaperAccountSummary } from "@shared/crypto";
import { api } from "@/lib/api-client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { TrackBadge, type StrategyTrack } from "@/components/strategy-track-tabs";
import { useTradingPresets } from "./api";

type Status = "ACTIVE" | "INACTIVE" | "ERROR";
const labels: Record<Status, string> = { ACTIVE: "활성", INACTIVE: "꺼짐", ERROR: "문제" };

function StatusMarker({ status }: { status: Status }) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-3 shrink-0 items-center justify-center rounded-full ${status === "ACTIVE" ? "bg-emerald-500" : status === "INACTIVE" ? "border-2 border-gray-400" : "bg-red-600 text-[9px] font-bold leading-none text-white"}`}
    >
      {status === "ERROR" ? "!" : null}
    </span>
  );
}

export function TradingDashboardCard() {
  const { data, isLoading, error } = useTradingPresets();
  const crypto = useQuery({
    queryKey: ["crypto", "paper", "accounts"],
    queryFn: ({ signal }) =>
      api<{ accounts: CryptoPaperAccountSummary[] }>("/crypto/paper/accounts", { signal }),
    refetchInterval: 15_000,
  });
  const stockPresets = data?.presets ?? [];
  const cryptoAccounts = crypto.data?.accounts ?? [];
  const hasAny = stockPresets.length > 0 || cryptoAccounts.length > 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">모의투자</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {isLoading ? (
          <p>불러오는 중…</p>
        ) : error ? (
          <p role="alert">모의투자 목록을 불러오지 못했습니다.</p>
        ) : hasAny ? (
          <ul className="divide-y">
            {stockPresets.map((preset) => {
              const track: StrategyTrack = preset.kind === "intraday" ? "intraday" : "daily";
              const to =
                track === "intraday"
                  ? `/trading/intraday?presetId=${encodeURIComponent(preset.id)}`
                  : `/trading?presetId=${encodeURIComponent(preset.id)}`;
              return (
                <li key={`stock:${preset.id}`}>
                  <Link
                    className="flex min-h-11 min-w-0 items-center gap-2.5 rounded hover:underline focus-visible:outline"
                    to={to}
                  >
                    <StatusMarker status={preset.status} />
                    <TrackBadge track={track} />
                    <span className="truncate">{preset.title}</span>
                    <span className="sr-only"> · {labels[preset.status]}</span>
                  </Link>
                </li>
              );
            })}
            {cryptoAccounts.map((acc) => (
              <li key={`crypto:${acc.id}`}>
                <Link
                  className="flex min-h-11 min-w-0 items-center gap-2.5 rounded hover:underline focus-visible:outline"
                  to={`/trading/crypto?accountId=${encodeURIComponent(acc.id)}`}
                >
                  <StatusMarker status={acc.status} />
                  <TrackBadge track="crypto" />
                  <span className="truncate">{acc.title}</span>
                  <span className="sr-only"> · {labels[acc.status]}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>등록된 모의투자가 없습니다.</p>
        )}
        <div
          className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground"
          aria-label="모의투자 상태 표시"
        >
          {(["ACTIVE", "INACTIVE", "ERROR"] as const).map((status) => (
            <span className="flex items-center gap-1.5" key={status}>
              <StatusMarker status={status} />
              {labels[status]}
            </span>
          ))}
        </div>
        <div className="flex flex-wrap gap-4">
          <Link className="underline underline-offset-4" to="/trading">
            주식 일봉 모의투자
          </Link>
          <Link className="underline underline-offset-4" to="/trading/intraday">
            주식 분봉 모의투자
          </Link>
          <Link className="underline underline-offset-4" to="/trading/crypto">
            코인 모의투자
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
