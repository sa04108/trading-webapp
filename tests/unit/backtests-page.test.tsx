import { HistoryResultCard } from '../../src/web/features/backtests/history-result-card.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import * as tablePreferences from '../../src/web/features/backtests/history-table-preferences.js';
import { newerBacktestJob } from '../../src/web/features/backtests/api.js';
import { TooltipProvider } from '../../src/web/components/ui/tooltip.js';
import {
  BacktestsPage,
  BacktestJobCard,
  deletableBacktestIds,
} from '../../src/web/features/backtests/backtests-page.js';
import { resolveHistoryGroupSelection } from '../../src/web/features/backtests/history-editing.js';
import type {
  BacktestMetrics,
  JobSummary,
} from '../../src/web/features/backtests/types.js';

const metrics: BacktestMetrics = {
  initialCash: 10_000_000,
  finalEquity: 12_000_000,
  totalReturnPct: 20,
  cagrPct: 12.34,
  maxDrawdownPct: -5,
  maxDrawdownDurationMs: 0,
  volatilityPct: null,
  sharpe: null,
  sortino: null,
  calmar: null,
  winRate: null,
  profitFactor: null,
  avgWin: null,
  avgLoss: null,
  maxConsecutiveWins: 0,
  maxConsecutiveLosses: 0,
  tradeCount: 3,
  avgHoldingTimeMs: null,
  maxConcurrentPositions: 1,
  totalCommission: 0,
  totalTax: 0,
  totalSlippage: 0,
};

function job(id: string, status: JobSummary['status']): JobSummary {
  return {
    id,
    status,
    strategyId: 'range-breakout',
    request: {
      strategyId: 'range-breakout',
      parameters: {},
      universeRule: {
        markets: ['KOSPI'],
        stages: [{ criterion: 'MARKET_CAP', direction: 'HIGH', limit: 10 }],
        rebalanceInterval: { value: 1, unit: 'MONTH' },
      },
      period: { from: '2025-01-01', to: '2026-01-01' },
      capital: { initialCash: 10_000_000, currency: 'KRW' },
      execution: {
        fillTiming: 'NEXT_BAR_OPEN',
        commissionProfileId: 'kr-equity-default',
        slippageProfileId: 'fixed-5bps',
      },
      risk: { maxPositions: 5 },
      randomSeed: 42,
    },
    progressBars: null,
    totalBars: null,
    progressLabel: null,
    error: null,
    createdAtMs: Date.UTC(2026, 0, 2),
    startedAtMs: null,
    completedAtMs: status === 'COMPLETED' ? Date.UTC(2026, 0, 2) : null,
    cloneSourceJobId: null,
    metrics: status === 'COMPLETED' ? metrics : null,
  };
}

describe('백테스트 목록', () => {
  it('코인 결과 카드는 수익률과 기간 링크를 표시하고 실행 중 항목은 선택할 수 없다', () => {
    const props = {
      id: 'run 1', href: '/backtests/crypto/run%201', period: '2025.01.01 ~ 2025.02.01',
      date: Date.UTC(2025, 1, 1), description: 'KRW-BTC · 15m', status: null,
      mode: 'crypto' as const, editing: false, selected: false, deletable: true, onToggle: () => {},
      metrics: { returnPct: 12, cagrPct: null, mddPct: -5 },
    };
    const html = renderToStaticMarkup(<MemoryRouter><HistoryResultCard {...props} /></MemoryRouter>);
    expect(html).toContain('href="/backtests/crypto/run%201"');
    expect(html).toContain('+12.00%');
    expect(html).toContain('KRW-BTC · 15m');
    const editing = renderToStaticMarkup(<MemoryRouter><HistoryResultCard {...props} editing deletable={false} /></MemoryRouter>);
    expect(editing).not.toContain('type="checkbox"');
    expect(editing).not.toContain('href="/backtests/crypto/run%201"');
  });

  it('완료 응답을 이전 실행 진행률보다 우선하고 늦은 실행 응답으로 되돌리지 않는다', () => {
    const running = { ...job('same', 'RUNNING'), progressEpoch: 'epoch', progressRevision: 9 };
    const completed = { ...job('same', 'COMPLETED'), progressEpoch: 'epoch', progressRevision: 1 };
    expect(newerBacktestJob(running, completed)).toEqual(completed);
    expect(newerBacktestJob(completed, running)).toEqual(completed);
    expect(newerBacktestJob(running, { ...running, progressRevision: 8 })).toEqual(running);
    expect(newerBacktestJob(running, { ...running, progressRevision: 10 }).progressRevision).toBe(10);
  });

  it('미확정 분모에서 막대 진행률을 쓰지 않는다', () => {
    const waitingJob: JobSummary = {
      ...job('waiting', 'RUNNING'),
      progressBars: 50,
      totalBars: 100,
      progress: {
        activity: 'WAITING_FOR_CAPACITY', detail: '필요 2,048 MiB · 사용 가능 768 MiB',
        actorKind: 'SERVER', actorId: null, actorName: '운영 서버', unit: 'SYMBOLS',
        completed: 5, total: null, currentItem: null, attempt: null, retryCount: 0,
        startedAtMs: 1, lastProgressAtMs: 2, lastReceivedAtMs: 2, nextResumeAtMs: null,
      },
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BacktestJobCard
          job={waitingJob}
          timeframe="1d"
          editing={false}
          selected={false}
          onToggle={() => {}}
        />
      </MemoryRouter>,
    );

    expect(html).toContain('필요 2,048 MiB · 사용 가능 768 MiB');
    expect(html).not.toContain('50%');
    expect(html).not.toContain('role="progressbar"');
  });

  it('편집 시 전략 전체 선택은 페이지 범위를 넘어 서버 집계를 사용하고 제외 항목을 반영한다', () => {
    const ids = deletableBacktestIds([
      job('completed', 'COMPLETED'),
      job('failed', 'FAILED'),
      job('running', 'RUNNING'),
    ]);

    expect(ids).toEqual(['completed', 'failed']);

    const allSelected = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: true, ids: new Set() },
      ids,
      12,
      12,
    );
    expect(allSelected.count).toBe(12);
    expect(allSelected.checked).toBe(true);
    expect(allSelected.pageChecked).toBe(true);
    expect(allSelected.isSelected('completed')).toBe(true);
    expect(allSelected.isSelected('page-2-job')).toBe(true);
    expect(allSelected.request()).toEqual({ all: true, strategyId: 'range-breakout', excludeIds: [] });

    const withExclude = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: true, ids: new Set(['completed']) },
      ids,
      12,
      11,
    );
    expect(withExclude.count).toBe(11);
    expect(withExclude.checked).toBe('indeterminate');
    expect(withExclude.pageChecked).toBe('indeterminate');
    expect(withExclude.isSelected('completed')).toBe(false);
    expect(withExclude.isSelected('failed')).toBe(true);
    expect(withExclude.request()).toEqual({
      all: true,
      strategyId: 'range-breakout',
      excludeIds: ['completed'],
    });

    const partial = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set(['completed']) },
      ids,
      12,
      12,
    );
    expect(partial.count).toBe(1);
    expect(partial.checked).toBe('indeterminate');
    expect(partial.pageChecked).toBe('indeterminate');
    // 1건만 선택해도 기준 결과 기반 유사 비교로 진입할 수 있다.
    expect(partial.canCompare).toBe(true);
    expect(partial.compareIds).toEqual(['completed']);
    expect(partial.request()).toEqual({ ids: ['completed'] });

    const noneSelected = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set() },
      ids,
      12,
      12,
    );
    expect(noneSelected.canCompare).toBe(false);
    expect(noneSelected.compareIds).toBeNull();

    // 다른 페이지 항목만 선택된 경우 현재 페이지 체크 상태는 false여야 한다.
    const otherPageOnly = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set(['page-2-job']) },
      ids,
      12,
      12,
    );
    expect(otherPageOnly.checked).toBe('indeterminate');
    expect(otherPageOnly.pageChecked).toBe(false);

    // 현재 페이지의 선택 가능 항목을 모두 선택한 경우 pageChecked는 true다.
    const currentPageAll = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set(ids) },
      ids,
      12,
      12,
    );
    expect(currentPageAll.checked).toBe('indeterminate');
    expect(currentPageAll.pageChecked).toBe(true);

    // 다른 페이지에서 체크한 항목도 유지되며 2~5개일 때만 비교가 가능하다.
    const crossPage = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set(['completed', 'page-2-job']) },
      ids,
      12,
      12,
    );
    expect(crossPage.count).toBe(2);
    expect(crossPage.canCompare).toBe(true);
    expect(crossPage.compareIds).toEqual(['completed', 'page-2-job']);
    expect(crossPage.request()).toEqual({ ids: ['completed', 'page-2-job'] });

    const overLimit = resolveHistoryGroupSelection(
      'range-breakout',
      { editing: true, all: false, ids: new Set(['a', 'b', 'c', 'd', 'e', 'f']) },
      ids,
      12,
      12,
    );
    expect(overLimit.count).toBe(6);
    expect(overLimit.canCompare).toBe(false);
    expect(overLimit.compareIds).toBeNull();
  });

  it('목록에서 원본과 기록된 실험 화면으로 이동한다', () => {
    const source = job('source', 'COMPLETED');
    const client = new QueryClient();
    client.setQueryData(['backtests', 'groups'], { groups: [{ strategyId: source.strategyId, total: 1 }] });
    client.setQueryData(['backtests', 'history', 'strategyId=range-breakout&sort=createdAt&dir=desc&limit=6&offset=0'], { jobs: [source], total: 1 });
    client.setQueryData(['backtest-experiments', 'summaries', ['source']], {
      summaries: [{ jobId: 'source', validation: { experimentCount: 1 } }],
    });
    client.setQueryData(['strategies'], {
      strategies: [{
        id: source.strategyId,
        version: '1.0.0',
        name: 'Range Breakout',
        description: '',
      }],
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <MemoryRouter>
            <BacktestsPage />
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('href="/backtests/source"');
    expect(html).toContain('href="/backtests/source/validations"');
    expect(html).not.toContain('/backtests/batches/');
  });

  it('표에서 실험 건수와 유효한 수익률의 표준편차를 표시한다', () => {
    const source = job('source', 'COMPLETED');
    const client = new QueryClient();
    client.setQueryData(['backtests', 'groups'], { groups: [{ strategyId: source.strategyId, total: 1 }] });
    client.setQueryData(['backtests', 'history', 'strategyId=range-breakout&sort=createdAt&dir=desc&limit=10&offset=0'], { jobs: [source], total: 1 });
    client.setQueryData(['backtest-experiments', 'summaries', ['source']], {
      summaries: [{ jobId: 'source', benchmarkExcessReturnPct: 3, validation: { experimentCount: 1, activeCount: 0, completedCount: 1, returns: { count: 1, mean: 4, sampleStdDev: null }, modes: {} } }],
    });
    const preference = vi.spyOn(tablePreferences, 'useHistoryTablePreferences').mockReturnValue({
      order: [...tablePreferences.DEFAULT_HISTORY_TABLE_PREFERENCES.order],
      visible: ['validation'],
      visibleColumns: tablePreferences.HISTORY_TABLE_COLUMNS.filter((column) => column.id === 'validation'),
      setVisible: () => {},
      setOrder: () => {},
    });
    try {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}><TooltipProvider><MemoryRouter initialEntries={['/backtests?view=table']}><BacktestsPage /></MemoryRouter></TooltipProvider></QueryClientProvider>,
      );
      expect(html).toContain('1 (—)');
      expect(html).not.toContain('초과수익률');
      expect(html).not.toContain('+3.00%');
    } finally {
      preference.mockRestore();
    }
  });

});
