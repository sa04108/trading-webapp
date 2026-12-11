import {
  StrategyTrackTabs,
  TargetModeBadge,
  type StrategyTrack,
} from "@/components/strategy-track-tabs";

/** 모의투자 상단 공통 헤더 — 백테스트 헤더와 동일한 3트랙 탭과 대상 방식 배지를 제공한다. */
export function PaperNavigation({ mode }: { mode: StrategyTrack }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold whitespace-nowrap">모의투자</h2>
        <StrategyTrackTabs scope="trading" current={mode} />
      </div>
      <TargetModeBadge track={mode} />
    </div>
  );
}
