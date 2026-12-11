import type { ReactNode } from "react";
import { Link } from "react-router";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  StrategyTrackTabs,
  getStrategyTrackMeta,
  type StrategyTrack,
} from "@/components/strategy-track-tabs";

export function NewBacktestButton({ mode }: { mode: StrategyTrack }) {
  const { newBacktestPath } = getStrategyTrackMeta(mode);
  return (
    <Button asChild size="icon" className="size-11 sm:w-auto sm:gap-1.5 sm:px-4">
      <Link to={newBacktestPath} aria-label="새 백테스트">
        <Plus aria-hidden />
        <span className="hidden sm:inline">새 백테스트</span>
      </Link>
    </Button>
  );
}

export function BacktestHeader({
  title = "백테스트",
  mode,
  tabTarget = "list",
  actions,
}: {
  title?: string;
  mode: StrategyTrack;
  tabTarget?: "list" | "new";
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold whitespace-nowrap">{title}</h2>
        <StrategyTrackTabs scope="backtests" current={mode} target={tabTarget} />
      </div>
      {actions ? (
        <div className="flex shrink-0 items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}
