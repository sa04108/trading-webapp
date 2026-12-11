import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TargetModeBadge, getStrategyTrackMeta, type StrategyTrack } from "@/components/strategy-track-tabs";
import { BacktestHeader } from "./backtest-header";

/** 4섹션 백테스트 생성 화면의 개별 섹션 카드. */
export function EditorSection({
  step,
  title,
  description,
  badge,
  id,
  children,
}: {
  step: number;
  title: string;
  description?: string;
  badge?: ReactNode;
  id?: string;
  children: ReactNode;
}) {
  return (
    <Card id={id}>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary tabular-nums">
            {step}
          </span>
          <CardTitle className="text-base">{title}</CardTitle>
          {badge}
        </div>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

/**
 * 주식 일봉·주식 분봉·코인 새 백테스트가 공유하는 단일 페이지 4섹션 레이아웃.
 *
 * 1. 전략 및 파라미터
 * 2. 투자 대상 및 기간 (일봉은 유니버스·리밸런싱, 분봉·코인은 단일 종목·봉 주기)
 * 3. 자금 · 체결 및 리스크
 * 4. 검토 및 실행 (데스크톱 우측 고정 요약 패널)
 */
export function BacktestEditorShell({
  mode,
  subtitle,
  alerts,
  strategySection,
  targetSection,
  executionSection,
  reviewSection,
}: {
  mode: StrategyTrack;
  subtitle?: string;
  alerts?: ReactNode;
  strategySection: ReactNode;
  targetSection: ReactNode;
  executionSection: ReactNode;
  reviewSection: ReactNode;
}) {
  const meta = getStrategyTrackMeta(mode);
  return (
    <div className="space-y-4">
      <BacktestHeader mode={mode} title="새 백테스트" tabTarget="new" />
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <TargetModeBadge track={mode} />
        <span>{subtitle ?? meta.targetHint}</span>
      </div>
      {alerts}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <EditorSection
            step={1}
            id="section-strategy"
            title="전략 및 파라미터"
            description="실행할 전략과 세부 파라미터를 설정합니다."
          >
            {strategySection}
          </EditorSection>
          <EditorSection
            step={2}
            id="section-target"
            title="투자 대상 및 기간"
            badge={<TargetModeBadge track={mode} />}
            description={meta.targetHint}
          >
            {targetSection}
          </EditorSection>
          <EditorSection
            step={3}
            id="section-execution"
            title="자금 · 체결 및 리스크"
            description="초기 자금과 체결·비용·리스크 조건을 설정합니다."
          >
            {executionSection}
          </EditorSection>
        </div>
        <div className="min-w-0 lg:sticky lg:top-20">
          <EditorSection
            step={4}
            id="section-review"
            title="검토 및 실행"
            description="설정을 확인한 뒤 백테스트를 실행합니다."
          >
            {reviewSection}
          </EditorSection>
        </div>
      </div>
    </div>
  );
}
