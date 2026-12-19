import { describe, expect, vi } from 'vitest';
import type { BacktestRequest } from '../../src/shared/schemas/backtest-request.js';
import { StrategyRegistry } from '../../src/runtime/modules/strategy/application/strategy-registry.js';
import { createSubmissionValidator } from '../../src/server/modules/backtest/application/submission-validation.js';
import type { BacktestUniversePreview } from '../../src/runtime/modules/backtest/application/backtest-preparation-orchestrator.js';
import type { TestApp } from '../helpers/test-app.js';
import { test as base } from '../helpers/test-fixtures.js';
import { registerSymbols, seedDailyBars } from '../helpers/seed.js';
import { countBacktestInputBars } from '../../src/runtime/modules/backtest/application/backtest-input-bars.js';
import { KrxDailyCandleRepository } from '../../src/runtime/modules/market-data/infrastructure/krx-daily-candle-repository.js';
import { krxDailyBars } from '../../src/runtime/shared/db/schema.js';
import { seedSymbolMasterUniverse } from '../helpers/symbol-master-seed.js';

const ts = (date: string): number => Date.parse(`${date}T00:00:00Z`);

function request(strategyId = 'cross-sectional-momentum'): BacktestRequest {
  return {
    strategyId,
    parameters: { formationDays: 20, skipDays: 0, topN: 1, absoluteMomentumFilter: true },
    universeRule: {
      markets: ['KOSPI'],
      stages: [{ criterion: 'MARKET_CAP', direction: 'HIGH', limit: 1 }],
      rebalanceInterval: { unit: 'DAY', value: 1 },
    },
    period: { from: '2026-01-05', to: '2026-01-06' },
    capital: { initialCash: 10_000_000, currency: 'KRW' },
    execution: {
      fillTiming: 'NEXT_BAR_OPEN',
      commissionProfileId: 'kr-equity-default',
      slippageProfileId: 'fixed-5bps',
    },
    risk: { maxPositions: 1 },
    randomSeed: 42,
  };
}

function preview(rebalanceDates: readonly string[]): BacktestUniversePreview {
  return {
    preparationJobId: 'prep-test',
    schedule: rebalanceDates.map((date) => ({
      rebalanceDate: date,
      effectiveDate: date,
      fromTsMs: ts(date),
      members: [{
        symbol: '005930', standardCode: 'KR7005930003', marketCapKrw: '500000000000000',
        volume: 1_000, tradingValueKrw: '1000000000',
      }],
      excludedNonTradingCount: 0,
    })),
    diagnostics: [],
    stages: [{ criterion: 'MARKET_CAP', direction: 'HIGH', limit: 1 }],
    unionSymbols: ['005930'],
    scheduleHash: 'prepared-hash',
    uncoveredDates: [],
    periodCovered: true,
    missingCandleSymbols: [],
    warnings: [],
  };
}

function validator(container: TestApp['container'], maxBars?: number) {
  return createSubmissionValidator({
    database: container.database,
    strategies: container.strategyRegistry,
    symbolService: container.symbolService,
    symbolMaster: container.symbolMasterService,
    candleCoverage: container.candleCoverageService,
    factCoverage: container.factCoverageStore,
    financialFacts: container.financialFactAvailabilityService,
    facts: container.factRepository,
    clock: container.clock,
    ...(maxBars === undefined ? {} : { maxBacktestBars: () => maxBars }),
  });
}

const it = base.extend<{ prepared: TestApp['container'] }>({
  prepared: async ({ ctx }, use) => {
    const container = ctx.container;
    seedSymbolMasterUniverse(container, ['2026-01-05', '2026-01-06'], [{
      standardCode: 'KR7005930003', shortCode: '005930', name: '삼성전자',
      market: 'KOSPI', marketCapKrw: '500000000000000',
    }]);
    registerSymbols(container, 'KR', ['005930']);
    seedDailyBars(container.database.db, ['2026-01-05', '2026-01-06'].map((date) => ({
      symbol: '005930', market: 'KR' as const, timeframe: '1d' as const, tsMs: ts(date),
      open: 100, high: 110, low: 90, close: 105, volume: 1_000,
    })));
    await use(container);
  },
});

describe('createSubmissionValidator', () => {
  it('종목 마스터 fixture는 지정하지 않은 날짜를 수집 완료로 표시하지 않는다', ({ prepared }) => {
    expect(prepared.symbolMasterService.isRangeCovered('2026-01-05', '2026-01-06')).toBe(true);
    expect(prepared.symbolMasterService.isRangeCovered('2026-01-04', '2026-01-06')).toBe(false);
    expect(prepared.symbolMasterService.isRangeCovered('2026-01-07', '2026-01-07')).toBe(false);
  });

  it('gap 0 전략은 coverage를 요청 안에서 공유하고 타임라인을 읽지 않는다', async ({ prepared }) => {
    const coverage = prepared.candleCoverageService;
    const getCoverage = vi.spyOn(coverage, 'getCoverage');
    const getCoverageBetween = vi.spyOn(coverage, 'getCoverageBetween');
    const getTimeline = vi.spyOn(coverage, 'getTimeline');
    const gapZeroStrategy = {
      ...prepared.strategyRegistry.get('cross-sectional-momentum')!,
      requiredRebalanceGapBars: 0,
    };
    const gapZeroValidator = createSubmissionValidator({
      database: prepared.database,
      clock: prepared.clock,
      strategies: new StrategyRegistry([gapZeroStrategy]),
      symbolService: prepared.symbolService,
      symbolMaster: prepared.symbolMasterService,
      candleCoverage: prepared.candleCoverageService,
      factCoverage: prepared.factCoverageStore,
      financialFacts: prepared.financialFactAvailabilityService,
      facts: prepared.factRepository,
      maxBacktestBars: () => 2_000_000,
    });

    const result = await gapZeroValidator.validate(request(), preview(['2026-01-05']));

    expect(result).toMatchObject({ ok: true, estimatedBars: 2 });
    expect(getCoverage).toHaveBeenCalledTimes(1);
    expect(getCoverageBetween).toHaveBeenCalledTimes(1);
    expect(getTimeline).not.toHaveBeenCalled();
  });

  it('기간에 집중된 실제 봉이 상한을 넘으면 선형 추정과 무관하게 거부한다', async ({ prepared }) => {
    seedDailyBars(prepared.database.db, [{
      symbol: '005930', market: 'KR', timeframe: '1d', tsMs: ts('2010-01-04'),
      open: 100, high: 110, low: 90, close: 105, volume: 1_000,
    }]);
    const result = await validator(prepared, 1).validate(request(), preview(['2026-01-05']));
    expect(result).toMatchObject({ ok: false, status: 400 });
    if (result.ok) throw new Error('실제 봉 상한을 초과해야 합니다');
    expect(result.errors[0]).toContain('2봉 > 1봉');
  });

  it('준비 봉과 거래 봉을 구분하고 중복 종목과 무효 봉은 세지 않는다', async ({ prepared }) => {
    prepared.database.db.insert(krxDailyBars).values({
      shortCode: '000660', date: '2026-01-06', market: 'KOSPI',
      open: 100, high: 90, low: 80, close: 105, volume: 100,
    }).run();
    const body = { ...request(), period: { from: '2026-01-06', to: '2026-01-06' } };
    const strategy = prepared.strategyRegistry.get(body.strategyId)!;
    const parameters = strategy.parameterSchema.parse(body.parameters);
    const symbols = ['005930', '005930', '000660'];
    const counts = await countBacktestInputBars(prepared.database.db, body, symbols, strategy, parameters);
    const repository = new KrxDailyCandleRepository(prepared.database.db);
    const actual = [...repository.getCandlesByDateBatches({
      market: 'KR', timeframe: '1d', symbols: [...new Set(symbols)],
      fromTsMs: ts(counts.warmupFromDate), toTsMs: ts(body.period.to),
    }, 32)].flat();
    expect(counts).toEqual({ warmupFromDate: '2026-01-05', tradeBars: 1, loadBars: 2 });
    expect(actual).toHaveLength(counts.loadBars);
    expect(actual.filter((candle) => candle.tsMs >= ts(body.period.from))).toHaveLength(counts.tradeBars);
  });

  it('검증 호출과 dataset revision 사이에는 coverage 캐시를 재사용하지 않는다', async ({ prepared }) => {
    const coverage = prepared.candleCoverageService;
    const getCoverage = vi.spyOn(coverage, 'getCoverage');
    const validate = validator(prepared).validate;

    const first = await validate(request(), preview(['2026-01-05']));
    prepared.database.sqlite.prepare(
      'UPDATE data.dataset_state SET revision = revision + 1 WHERE singleton = 1',
    ).run();
    const second = await validate(request(), preview(['2026-01-05']));

    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    if (!first.ok || !second.ok) throw new Error('검증 결과가 성공이어야 합니다');
    expect(second.snapshot.revision).toBe(first.snapshot.revision + 1);
    expect(getCoverage).toHaveBeenCalledTimes(2);
  });

  it('gap 전략은 실제 타임라인을 읽고 연속 리밸런스를 거부한다', async ({ prepared }) => {
    const coverage = prepared.candleCoverageService;
    const getTimeline = vi.spyOn(coverage, 'getTimeline');

    const result = await validator(prepared).validate(
      request('cross-sectional-momentum'),
      preview(['2026-01-05', '2026-01-06']),
    );

    expect(getTimeline).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, status: 422 });
    if (result.ok) throw new Error('리밸런스 간격 위반이어야 합니다');
    expect(result.errors[0]).toContain('리밸런스');
  });
});
