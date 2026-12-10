import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { addStage } from '@/features/backtests/universe-pipeline';
import { UniverseStageEditor } from '@/features/backtests/universe-stage-editor';
import { UniverseRuleStep } from '@/features/backtests/universe-rule-step';
import {
  DEFAULT_UNIVERSE_RULE,
  shouldRejectSourceReuse,
} from '@/features/backtests/new-backtest-wizard';
import { rebalanceIntervalFitsPeriod } from '@shared/schemas/rebalance-interval';
import type { UniverseRule, UniverseStage } from '@shared/schemas/universe-rule';

function renderEditor(stages: readonly UniverseStage[]): string {
  return renderToStaticMarkup(
    <UniverseStageEditor stages={stages} onChange={() => undefined} />,
  );
}

function renderRuleStep(
  period: { from: string; to: string },
  value: UniverseRule = DEFAULT_UNIVERSE_RULE,
): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <UniverseRuleStep
        value={value}
        onChange={() => undefined}
        period={period}
        strategyId="dummy-strategy"
        parameters={{}}
        previewRetryToken={0}
        consumePreviewRetry={() => false}
        onPreviewResolved={() => undefined}
      />
    </QueryClientProvider>,
  );
}

describe('복제 source preview 무효화', () => {
  it('source 재사용 제출의 두 준비 409는 모두 stale source를 끊는다', () => {
    expect(shouldRejectSourceReuse(true, 'PREPARATION_REQUIRED')).toBe(true);
    expect(shouldRejectSourceReuse(true, 'PREVIEW_REQUIRED')).toBe(true);
  });

  it('일반 신규 제출의 PREPARATION_REQUIRED는 source 상태를 만들지 않는다', () => {
    expect(shouldRejectSourceReuse(false, 'PREPARATION_REQUIRED')).toBe(false);
    expect(shouldRejectSourceReuse(false, 'PREVIEW_REQUIRED')).toBe(true);
  });
});

describe('단계 편집기 마크업 제약', () => {
  it('추가된 단계 입력의 max 속성이 상위 단계 limit 을 따른다', () => {
    const update = addStage(DEFAULT_UNIVERSE_RULE.stages, 'PER');
    const html = renderEditor(update.stages);
    expect(html).toContain('id="stage-limit-1"');
    expect(html).toContain('max="200"');
  });

  it('가격 변동을 추가하면 lookbackTradingDays 기본값 20 입력이 렌더링된다', () => {
    const update = addStage(DEFAULT_UNIVERSE_RULE.stages, 'DECLINE');
    const html = renderEditor(update.stages);
    expect(html).toContain('name="lookbackTradingDays"');
    expect(html).toContain('value="20"');
  });

  it('서로 다른 여섯 기준을 모두 쓰면 여섯 행을 그리고 추가 버튼을 숨긴다', () => {
    const html = renderEditor([
      { criterion: 'MARKET_CAP', direction: 'HIGH', limit: 100 },
      { criterion: 'VOLUME', direction: 'HIGH', limit: 90 },
      { criterion: 'TRADING_VALUE', direction: 'HIGH', limit: 80 },
      { criterion: 'PER', direction: 'LOW', limit: 70 },
      { criterion: 'ROE', direction: 'HIGH', limit: 60 },
      { criterion: 'DECLINE', direction: 'LOW', limit: 50, lookbackTradingDays: 20 },
    ]);
    expect(html.match(/name="criterion"/g)).toHaveLength(6);
    expect(html).not.toContain('단계 추가');
  });
});

describe('리밸런스 주기와 기간 정합성', () => {
  it('리밸런싱 안 함이면 주기 입력을 비활성화한다', () => {
    const html = renderRuleStep(
      { from: '2026-01-01', to: '2026-12-31' },
      { ...DEFAULT_UNIVERSE_RULE, rebalanceInterval: { unit: 'NONE', value: 1 } },
    );
    expect(html).toMatch(/<input\b(?=[^>]*\sname="rebalanceIntervalValue"(?=\s|\/?>))(?=[^>]*\smax="1"(?=\s|\/?>))(?=[^>]*\sdisabled(?:="[^"]*")?(?=\s|>))[^>]*>/);
  });

  it('10일짜리 기간에 1개월 주기를 넣으면 rebalanceIntervalFitsPeriod 가 false 다', () => {
    expect(
      rebalanceIntervalFitsPeriod(
        { from: '2026-08-01', to: '2026-08-10' },
        { value: 1, unit: 'MONTH' },
      ),
    ).toBe(false);
  });

  it('주기가 기간보다 길면 미리보기 버튼이 비활성화되고 alert 가 표시된다', () => {
    const html = renderRuleStep({ from: '2026-08-01', to: '2026-08-10' });
    expect(html).toMatch(/<button\b(?=[^>]*\sdisabled(?:="[^"]*")?(?=\s|>))[^>]*>미리보기<\/button>/);
    expect(html).toContain('role="alert"');
  });

  it('주기가 기간에 맞으면 미리보기 버튼이 활성화된다', () => {
    const html = renderRuleStep({ from: '2026-01-01', to: '2026-12-31' });
    expect(html).toMatch(/<button\b(?![^>]*\sdisabled(?:="[^"]*")?(?=\s|>))[^>]*>미리보기<\/button>/);
  });
});
