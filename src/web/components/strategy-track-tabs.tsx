import { Crosshair, Layers } from "lucide-react";
import { Link } from "react-router";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** 전략이 닿는 모든 화면(백테스트·모의투자·대시보드)의 공통 3트랙 구분. */
export type StrategyTrack = "daily" | "intraday" | "crypto";

export interface StrategyTrackMeta {
  id: StrategyTrack;
  label: string;
  targetKind: "universe" | "symbol";
  targetLabel: string;
  targetHint: string;
  backtestsPath: string;
  newBacktestPath: string;
  tradingPath: string;
}

export const STRATEGY_TRACKS: readonly StrategyTrackMeta[] = [
  {
    id: "daily",
    label: "주식 일봉",
    targetKind: "universe",
    targetLabel: "유니버스 · 리밸런싱",
    targetHint: "시장과 선별 조건으로 유니버스를 구성해 정기 리밸런싱합니다.",
    backtestsPath: "/backtests",
    newBacktestPath: "/backtests/new",
    tradingPath: "/trading",
  },
  {
    id: "intraday",
    label: "주식 분봉",
    targetKind: "symbol",
    targetLabel: "단일 종목 · 분봉",
    targetHint: "KOSPI·KOSDAQ 개별 종목과 분봉 주기를 선택해 장중 매매합니다.",
    backtestsPath: "/backtests/intraday",
    newBacktestPath: "/backtests/intraday/new",
    tradingPath: "/trading/intraday",
  },
  {
    id: "crypto",
    label: "코인",
    targetKind: "symbol",
    targetLabel: "단일 종목 · 24시간",
    targetHint: "업비트 KRW 개별 마켓과 캔들 주기를 선택해 24시간 매매합니다.",
    backtestsPath: "/backtests/crypto",
    newBacktestPath: "/backtests/crypto/new",
    tradingPath: "/trading/crypto",
  },
] as const;

export function getStrategyTrackMeta(track: StrategyTrack): StrategyTrackMeta {
  return STRATEGY_TRACKS.find((item) => item.id === track) ?? STRATEGY_TRACKS[0]!;
}

/** 백테스트와 모의투자 상단에서 동일한 3트랙 전환 바를 제공한다. */
export function StrategyTrackTabs({
  scope,
  current,
  target = "list",
}: {
  scope: "backtests" | "trading";
  current: StrategyTrack;
  target?: "list" | "new";
}) {
  const ariaLabel = scope === "backtests" ? "백테스트 전략 구분" : "모의투자 전략 구분";
  return (
    <nav
      aria-label={ariaLabel}
      className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-muted p-1"
    >
      {STRATEGY_TRACKS.map((track) => {
        const to =
          scope === "trading"
            ? track.tradingPath
            : target === "new"
              ? track.newBacktestPath
              : track.backtestsPath;
        const active = track.id === current;
        return (
          <Link
            key={track.id}
            to={to}
            aria-current={active ? "page" : undefined}
            className={cn(
              "inline-flex h-8 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors",
              active
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {track.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** 유니버스 리밸런싱 방식과 단일 종목 선택 방식을 시각적으로 구분하는 배지. */
export function TargetModeBadge({
  track,
  className,
}: {
  track: StrategyTrack;
  className?: string;
}) {
  const meta = getStrategyTrackMeta(track);
  const Icon = meta.targetKind === "universe" ? Layers : Crosshair;
  return (
    <Badge
      variant="outline"
      className={cn(
        "gap-1 font-normal",
        meta.targetKind === "universe"
          ? "border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300"
          : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-3" />
      {meta.targetLabel}
    </Badge>
  );
}

/** 대시보드·카드 등에서 전략 트랙을 짧게 표기하는 배지. */
export function TrackBadge({
  track,
  className,
}: {
  track: StrategyTrack;
  className?: string;
}) {
  const meta = getStrategyTrackMeta(track);
  return (
    <Badge variant="secondary" className={cn("shrink-0 font-normal", className)}>
      {meta.label}
    </Badge>
  );
}
