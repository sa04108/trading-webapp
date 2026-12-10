import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { CryptoRunDetail } from '../../src/shared/crypto.js';
import type { IntradayRun } from '../../src/shared/schemas/intraday.js';
import type { BacktestDetail } from '../../src/web/features/backtests/api.js';
import {
  buildCryptoCompareModel,
  buildDailyCompareModel,
  buildIntradayCompareModel,
  comparePath,
  parseCompareIds,
} from '../../src/web/features/backtests/backtest-compare-model.js';
import { BacktestComparePage } from '../../src/web/features/backtests/backtest-compare-page.js';

function dailyDetail(
  id: string,
  overrides: {
    strategyId?: string;
    parameters?: Record<string, unknown>;
    from?: string;
    to?: string;
    totalReturnPct?: number;
    maxDrawdownPct?: number;
    strategyVersion?: string;
  } = {},
): BacktestDetail {
  const strategyId = overrides.strategyId ?? 'cross-sectional-momentum';
  return {
    job: {
      id,
      status: 'COMPLETED',
      strategyId,
      request: {
        strategyId,
        parameters: overrides.parameters ?? { formationDays: 252, topN: 20, absoluteMomentumFilter: true },
        universeRule: {
          markets: ['KOSPI'],
          stages: [{ criterion: 'MARKET_CAP', direction: 'HIGH', limit: 100 }],
          rebalanceInterval: { unit: 'MONTH', value: 1 },
        },
        timeframe: '1d',
        period: { from: overrides.from ?? '2024-01-02', to: overrides.to ?? '2025-12-30' },
        capital: { initialCash: 100_000_000, currency: 'KRW' },
        execution: {
          fillTiming: 'NEXT_BAR_OPEN',
          commissionProfileId: 'krx-default',
          slippageProfileId: 'bps-5',
        },
        risk: { maxPositions: 40, maxPositionWeightPercent: 10 },
        randomSeed: 42,
      },
      progressBars: null,
      totalBars: null,
      progressLabel: null,
      error: null,
      createdAtMs: Date.parse('2026-12-01T01:00:00Z'),
      startedAtMs: Date.parse('2026-12-01T01:00:01Z'),
      completedAtMs: Date.parse('2026-12-01T01:01:00Z'),
      cloneSourceJobId: null,
    },
    run: {
      strategyId,
      strategyVersion: overrides.strategyVersion ?? '3.0.0',
      strategySourceHash: 'abc123',
      parameterJson: '{}',
      universeHash: 'uni123',
      universeJson: '[]',
      engineVersion: '1.0.0',
      feeModelVersion: 'krx-default@1',
      slippageModelVersion: 'bps-5@1',
      randomSeed: 42,
      gitCommitSha: 'deadbeef',
      warningsJson: null,
      openPositionsJson: null,
      startedAtMs: Date.parse('2026-12-01T01:00:01Z'),
      completedAtMs: Date.parse('2026-12-01T01:01:00Z'),
    },
    metrics: {
      initialCash: 100_000_000,
      finalEquity: 120_000_000,
      totalReturnPct: overrides.totalReturnPct ?? 20,
      cagrPct: 10,
      maxDrawdownPct: overrides.maxDrawdownPct ?? -12,
      maxDrawdownDurationMs: 86_400_000,
      volatilityPct: 15,
      sharpe: 1.2,
      sortino: 1.5,
      calmar: 0.8,
      winRate: 55,
      profitFactor: 1.4,
      avgWin: 100_000,
      avgLoss: -50_000,
      maxConsecutiveWins: 4,
      maxConsecutiveLosses: 2,
      tradeCount: 120,
      avgHoldingTimeMs: 86_400_000,
      maxConcurrentPositions: 20,
      totalCommission: 10_000,
      totalTax: 20_000,
      totalSlippage: 5_000,
    },
    provenancePin: null,
    universeRebalancing: [],
  };
}

function intradayRun(
  id: string,
  overrides: {
    openingMinutes?: number;
    stopLossPct?: number;
    returnPct?: number;
  } = {},
): IntradayRun {
  return {
    id,
    status: 'COMPLETED',
    error: null,
    createdAtMs: Date.parse('2026-12-01T01:00:00Z'),
    updatedAtMs: Date.parse('2026-12-01T01:05:00Z'),
    request: {
      mode: 'intraday',
      strategyId: 'intraday-orb',
      symbol: '005930',
      period: { from: '2025-06-01', to: '2025-12-01' },
      timeframe: '5m',
      initialCash: 10_000_000,
      parameters: {
        openingMinutes: overrides.openingMinutes ?? 15,
        entryWindowMinutes: 60,
        breakoutBps: 15,
        volumeMultiplier: 1.5,
        allocationPct: 50,
        stopLossPct: overrides.stopLossPct ?? 1.2,
        takeProfitPct: 2.5,
      },
      execution: {
        holdingPolicy: 'DAY_ONLY',
        commissionBps: 1.5,
        taxBps: 20,
        slippageBps: 5,
        latencyMs: 1000,
        orderExpiryMinutes: 3,
        maxParticipationPct: 1,
      },
    },
    result: {
      request: {
        mode: 'intraday',
        strategyId: 'intraday-orb',
        symbol: '005930',
        period: { from: '2025-06-01', to: '2025-12-01' },
        timeframe: '5m',
        initialCash: 10_000_000,
        parameters: {
          openingMinutes: overrides.openingMinutes ?? 15,
          entryWindowMinutes: 60,
          breakoutBps: 15,
          volumeMultiplier: 1.5,
          allocationPct: 50,
          stopLossPct: overrides.stopLossPct ?? 1.2,
          takeProfitPct: 2.5,
        },
        execution: {
          holdingPolicy: 'DAY_ONLY',
          commissionBps: 1.5,
          taxBps: 20,
          slippageBps: 5,
          latencyMs: 1000,
          orderExpiryMinutes: 3,
          maxParticipationPct: 1,
        },
      },
      strategyVersion: '2.0.0',
      dataRevision: 'rev1',
      quoteScope: 'TOSS_UNSPECIFIED',
      adjusted: false,
      session: '09:00–15:20 Asia/Seoul',
      fills: [],
      signals: [],
      orderEvents: [],
      equity: [],
      warnings: [],
      processedBars: 1000,
      position: { quantity: 0, averagePrice: 0, lastPrice: 0 },
      metrics: {
        pnl: 1_200_000,
        returnPct: overrides.returnPct ?? 12.0,
        totalCosts: 50_000,
        maxDrawdownPct: -4.5,
        dailyMaxDrawdownPct: -3.2,
        sharpe: 1.3,
        completedTrades: 42,
        averageTradePnl: 28_000,
        averageHoldingMinutes: 45,
      },
    },
  };
}

function cryptoRun(
  id: string,
  overrides: { breakoutBars?: number; trailingStopPct?: number; totalReturn?: number } = {},
): CryptoRunDetail {
  return {
    id,
    status: 'COMPLETED',
    strategyVersion: '1.1.0',
    createdAtMs: Date.parse('2026-12-01T01:00:00Z'),
    updatedAtMs: Date.parse('2026-12-01T01:02:00Z'),
    error: null,
    datasetHash: 'hash1',
    metrics: null,
    request: {
      mode: 'SINGLE',
      strategyId: 'crypto-donchian-breakout',
      market: 'KRW-BTC',
      timeframe: '1h',
      startDate: '2025-06-01',
      endDate: '2025-12-01',
      initialCash: 10_000_000,
      parameters: {
        breakoutBars: overrides.breakoutBars ?? 20,
        exitChannelBars: 10,
        breakoutBps: 0,
        volumeBars: 20,
        volumeMultiplier: 1.2,
        trendEmaBars: 100,
        btcRegimeEmaDays: 0,
        allocationPct: 50,
        stopLossPct: 3,
        takeProfitPct: 0,
        trailingStopPct: overrides.trailingStopPct ?? 0,
        cooldownMinutes: 60,
        maxHoldingMinutes: 0,
        dailyLossLimitPct: 0,
      },
      execution: {
        feeBps: 5,
        slippageBps: 5,
        maxParticipationPct: 10,
      },
    },
    result: {
      equityCurve: [{ tsMs: Date.parse('2025-06-01T00:00:00Z'), equity: 10_000_000 }],
      trades: [],
      totalReturn: overrides.totalReturn ?? 0.25,
      maxDrawdown: 0.08,
      finalEquity: 12_500_000,
      completedTrades: 30,
      winningTrades: 16,
      winRate: 0.5333,
      totalFees: 40_000,
      processedBars: 4000,
      warnings: [],
      sharpe: 1.5,
    },
  };
}

describe('backtest-compare-model', () => {
  it('파라미터 ID 쿼리를 중복 제거해 파싱하고 모드별 경로를 만든다', () => {
    expect(parseCompareIds('a, b, a, , c')).toEqual(['a', 'b', 'c']);
    expect(parseCompareIds(null)).toEqual([]);
    expect(comparePath('daily', ['a', 'b'])).toBe('/backtests/compare?ids=a%2Cb');
    expect(comparePath('intraday', ['a', 'b'])).toBe('/backtests/intraday/compare?ids=a%2Cb');
    expect(comparePath('crypto', ['a', 'b'])).toBe('/backtests/crypto/compare?ids=a%2Cb');
  });

  it('일봉 비교 모델은 차이 나는 파라미터를 상단 diffRows로, 동일한 설정을 하단 sameRows로 분리한다', () => {
    const first = dailyDetail('job-1', {
      parameters: { formationDays: 126, topN: 15, absoluteMomentumFilter: true },
      totalReturnPct: 42.5,
    });
    const second = dailyDetail('job-2', {
      parameters: { formationDays: 252, topN: 15, absoluteMomentumFilter: false },
      totalReturnPct: 28.0,
    });

    const model = buildDailyCompareModel([first, second], {
      schema: {
        properties: {
          formationDays: { title: '수익률 측정 기간 (봉 수)' },
          topN: { title: '보유 종목 수' },
          absoluteMomentumFilter: { title: '절대 모멘텀 필터' },
        },
      },
    });

    expect(model.diffRows.map((row) => row.label)).toEqual([
      '수익률 측정 기간 (봉 수)',
      '절대 모멘텀 필터',
    ]);
    expect(model.diffRows[0]?.values).toEqual(['126', '252']);
    expect(model.diffRows[1]?.values).toEqual(['사용', '사용 안 함']);
    expect(model.sameRows.some((row) => row.label === '보유 종목 수')).toBe(true);
    expect(model.metricRows[0]?.cells.map((c) => c.text)).toEqual(['+42.50%', '+28.00%']);
  });

  it('분봉·코인 비교 모델도 차이 항목만 상단 diffRows로 분리한다', () => {
    const intraday = buildIntradayCompareModel(
      [intradayRun('in-1', { openingMinutes: 15 }), intradayRun('in-2', { openingMinutes: 30 })],
      { stockNameOf: () => '삼성전자' },
    );
    expect(intraday.diffRows.map((row) => row.label)).toEqual(['시초 범위']);
    expect(intraday.diffRows[0]?.values).toEqual(['15분', '30분']);
    expect(intraday.sameRows.find((row) => row.key === 'symbol')?.values).toEqual([
      '삼성전자 (005930)',
      '삼성전자 (005930)',
    ]);

    const crypto = buildCryptoCompareModel(
      [cryptoRun('cr-1', { trailingStopPct: 0 }), cryptoRun('cr-2', { trailingStopPct: 4 })],
      { marketNameOf: () => '비트코인' },
    );
    expect(crypto.diffRows.map((row) => row.label)).toEqual(['트레일링 스탑']);
    expect(crypto.diffRows[0]?.values).toEqual(['사용 안 함', '-4%']);
    expect(crypto.sameRows.find((row) => row.key === 'market')?.values).toEqual([
      '비트코인 (KRW-BTC)',
      '비트코인 (KRW-BTC)',
    ]);
  });
});

describe('BacktestComparePage', () => {
  it('단일 표에서 차이 항목을 성과와 동일 항목보다 상단에 렌더링한다', () => {
    const client = new QueryClient();
    client.setQueryData(['strategies'], {
      strategies: [{ id: 'cross-sectional-momentum', version: '3.0.0', name: '횡단면 모멘텀', description: '' }],
    });
    client.setQueryData(['strategies', 'cross-sectional-momentum', 'schema'], {
      schema: { properties: { formationDays: { title: '측정 기간' }, topN: { title: '보유 종목 수' } } },
    });
    client.setQueryData(
      ['backtests', 'job-1'],
      dailyDetail('job-1', { parameters: { formationDays: 126, topN: 20 } }),
    );
    client.setQueryData(
      ['backtests', 'job-2'],
      dailyDetail('job-2', { parameters: { formationDays: 252, topN: 20 } }),
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtests/compare?ids=job-1,job-2']}>
          <BacktestComparePage mode="daily" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(html).toContain('횡단면 모멘텀 파라미터 비교');
    const diffIdx = html.indexOf('차이 항목 (1)');
    const metricIdx = html.indexOf('>성과<');
    const sameIdx = html.indexOf('동일 항목 (');
    expect(diffIdx).toBeGreaterThan(-1);
    expect(metricIdx).toBeGreaterThan(diffIdx);
    expect(sameIdx).toBeGreaterThan(metricIdx);
  });

  it('선택 개수가 2~5개 범위를 벗어나거나 전략이 다르면 안내 오류를 표시한다', () => {
    const client = new QueryClient();
    const tooFew = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtests/compare?ids=job-1']}>
          <BacktestComparePage mode="daily" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(tooFew).toContain('비교할 백테스트를 2~5개 선택해 주세요.');

    const tooMany = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtests/compare?ids=a,b,c,d,e,f']}>
          <BacktestComparePage mode="daily" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(tooMany).toContain('비교할 백테스트를 2~5개 선택해 주세요.');

    client.setQueryData(['backtests', 'a'], dailyDetail('a', { strategyId: 'strat-a' }));
    client.setQueryData(['backtests', 'b'], dailyDetail('b', { strategyId: 'strat-b' }));
    const mixed = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/backtests/compare?ids=a,b']}>
          <BacktestComparePage mode="daily" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(mixed).toContain('동일한 전략의 백테스트 결과만 비교할 수 있습니다.');
  });
});
