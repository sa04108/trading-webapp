import { UNFILTERED_BREAKOUT_CONTROLS } from '../helpers/swing-controls.js';
import { describe, expect } from 'vitest';
import type { Candle } from '../../src/runtime/modules/market-data/domain/candle.js';
import { CORPORATE_ACTION_FIELD, type Fact } from '../../src/runtime/modules/facts/domain/fact.js';
import { backtestJobs, symbolMasterVersions } from '../../src/runtime/shared/db/schema.js';
import { eq } from 'drizzle-orm';
import type { BacktestRequest } from '../../src/shared/schemas/backtest-request.js';
import type { TestApp } from '../helpers/test-app.js';
import { authenticatedTest as base } from '../helpers/test-fixtures.js';
import { prepareSubmission, type PreparedSubmission } from '../helpers/backtest-preparation.js';
import { installEmptyDartSyncStub, withSparseQueuePreparation } from '../helpers/backtest-preparation-stubs.js';
import { registerSymbols, seedCorporateActionCoverage, seedDailyBars, yearRange } from '../helpers/seed.js';
import { seedSymbolMasterUniverse } from '../helpers/symbol-master-seed.js';

/**
 * 액면분할 기준일과 변경상장일이 다를 때 자산곡선에 없던 봉우리가 서던 회귀
 * (2026-08-09). DART `isu_dcrs_de` 는 분할 **기준일**이고 KRX 일봉 주가가 분할 후
 * 값이 되는 날은 **변경상장일**이다. 엔진이 기준일 봉에서 수량에 비율을 곱해 버리면
 * 그 사이 구간은 수량만 ×5, 단가는 분할 전이라 평가금액이 5배로 뛰었다가 재개 봉에서
 * 되돌아온다.
 *
 * 워커가 자본변동 효력발생일을 KRX 상장주식수 변경일로 옮기는 배선을 덮는다 —
 * `alignCorporateActionEffectiveDates` 단위 테스트만으로는 그 호출이 사라져도 통과한다.
 */

const DAY = 86_400_000;
const SYMBOL = 'SPLIT';
const STANDARD_CODE = 'KR7000009000';
const PERIOD_FROM = '2025-01-02';
const PERIOD_TO = '2025-02-20';
const START = Date.parse(`${PERIOD_FROM}T00:00:00Z`);
const BARS = 45;

/** DART 가 주는 분할 기준일 */
const RECORD_DATE = '2025-01-24';
/** KRX 상장주식수가 실제로 바뀐 날 = 변경상장일. 이 봉부터 주가가 1/5 이다 */
const RELISTING_DATE = '2025-02-04';
const SPLIT_RATIO = 5;

function dateOf(index: number): string {
  return new Date(START + index * DAY).toISOString().slice(0, 10);
}

/**
 * 2봉째에 전고점을 넘겨 진입시키고, 그 뒤로는 변경상장일까지 값을 고정한다.
 * 변경상장일부터 종가가 1/5 이 된다 — 실제 KRX 일봉이 그렇다.
 */
function candles(): Candle[] {
  const out: Candle[] = [];
  for (let index = 0; index < BARS; index += 1) {
    const date = dateOf(index);
    const scale = date >= RELISTING_DATE ? 1 / SPLIT_RATIO : 1;
    const raw =
      index === 1
        ? { open: 11_500, high: 12_000, low: 11_000, close: 11_500 }
        : index < 11
          ? { open: 10_000, high: 10_100, low: 9_900, close: 10_000 }
          : index === 11
            ? { open: 10_000, high: 11_200, low: 10_000, close: 11_000 }
            : { open: 12_000, high: 12_000, low: 12_000, close: 12_000 };
    out.push({
      symbol: SYMBOL,
      market: 'KR',
      timeframe: '1d',
      tsMs: START + index * DAY,
      open: raw.open * scale,
      high: raw.high * scale,
      low: raw.low * scale,
      close: raw.close * scale,
      volume: 1_000,
    });
  }
  return out;
}

function splitFact(): Fact {
  return {
    scope: 'SYMBOL',
    key: SYMBOL,
    field: CORPORATE_ACTION_FIELD,
    // 사업보고서로 들어오므로 접수일은 효력발생일보다 한참 뒤다 — 효력발생일 게이트만 본다
    periodKey: RECORD_DATE,
    asOfTsMs: Date.parse('2026-03-20T09:00:00Z'),
    value: SPLIT_RATIO,
    unit: 'RATIO',
  };
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe('액면분할 효력발생일 정렬 (워커 → 엔진)', () => {
  type Scenario = { ctx: TestApp; cookie: string; prepare(payload: BacktestRequest): Promise<PreparedSubmission> };
  const it = base.extend<{ scenario: Scenario }>({
    scenario: async ({ ctx, cookie, signal }, use) => {
      const restoreDart = installEmptyDartSyncStub(ctx);
      registerSymbols(ctx.container, 'KR', [SYMBOL]);
      seedSymbolMasterUniverse(
        ctx.container,
        Array.from({ length: BARS }, (_, index) => dateOf(index)),
        [{
          standardCode: STANDARD_CODE,
          shortCode: SYMBOL,
          name: SYMBOL,
          market: 'KOSPI',
          marketCapKrw: '300000000000',
        }],
      );
      seedDailyBars(ctx.container.database.db, candles());
      await seedCorporateActionCoverage(ctx.container, [SYMBOL], yearRange(2024, 2025));
      await ctx.container.factRepository.saveFacts([splitFact()]);
      try {
        await use({
          ctx,
          cookie,
          async prepare(payload) {
            return await withSparseQueuePreparation(ctx, payload, async () => {
              return await prepareSubmission(ctx, cookie, payload, { signal });
            });
          },
        });
      } finally {
        await ctx.close();
        restoreDart();
      }
    },
  });

  /** 변경상장일에 상장주식수가 5배가 되는 SCD 버전 두 벌 — 헬퍼는 열린 버전 하나만 심는다 */
  function seedSharesChange(ctx: TestApp): void {
    const db = ctx.container.database.db;
    db.delete(symbolMasterVersions).run();
    db.insert(symbolMasterVersions).values([
      {
        standardCode: STANDARD_CODE,
        validFromDate: '2000-01-01',
        validToDate: RELISTING_DATE,
        shortCode: SYMBOL,
        name: SYMBOL,
        market: 'KOSPI',
        sharesOutstanding: '1000000',
        instrumentType: 'COMMON_STOCK',
        listedDate: null,
        recordedAtMs: ctx.container.clock.now(),
      },
      {
        standardCode: STANDARD_CODE,
        validFromDate: RELISTING_DATE,
        validToDate: null,
        shortCode: SYMBOL,
        name: SYMBOL,
        market: 'KOSPI',
        sharesOutstanding: '5000000',
        instrumentType: 'COMMON_STOCK',
        listedDate: null,
        recordedAtMs: ctx.container.clock.now(),
      },
    ]).run();
  }

  function removeSharesChange(ctx: TestApp): void {
    const db = ctx.container.database.db;
    db.delete(symbolMasterVersions).run();
    db.insert(symbolMasterVersions).values({
      standardCode: STANDARD_CODE,
      validFromDate: '2000-01-01',
      validToDate: null,
      shortCode: SYMBOL,
      name: SYMBOL,
      market: 'KOSPI',
      sharesOutstanding: '1000000',
      instrumentType: 'COMMON_STOCK',
      listedDate: null,
      recordedAtMs: ctx.container.clock.now(),
    }).run();
  }

  async function submitBacktest(
    scenario: Scenario,
    afterCreate?: (jobId: string) => void | Promise<void>,
    onPreview?: (prepared: PreparedSubmission) => void,
  ): Promise<string> {
    const { ctx, cookie } = scenario;
    const payload: BacktestRequest = {
      strategyId: 'base-rebound-swing',
      // 손절·익절·보유 상한을 사실상 끄고 분할 구간까지 들고 가게 한다
      parameters: {
        ...UNFILTERED_BREAKOUT_CONTROLS,
        dropLookbackBars: 10,
        minDropPercent: 3,
        minBouncePercent: 0,
        baseBars: 3,
        maxBaseRangePercent: 30,
        maxDailyMovePercent: 20,
        maxBaseVolatilityRatio: 0,
        maxBreakoutReturnPercent: 25,
        atrPeriod: 2,
        stopLossPercent: 20,
        trailActivationPercent: 50,
        maxHoldBars: 100,
        maxPositionWeightPercent: 100,
      },
      universeRule: {
        markets: ['KOSPI'],
        stages: [{ criterion: 'MARKET_CAP', direction: 'HIGH', limit: 1 }],
        rebalanceInterval: { value: 1, unit: 'MONTH' },
      },
      timeframe: '1d',
      period: { from: PERIOD_FROM, to: PERIOD_TO },
      capital: { initialCash: 10_000_000, currency: 'KRW' },
      execution: {
        fillTiming: 'NEXT_BAR_OPEN',
        commissionProfileId: 'zero-cost',
        slippageProfileId: 'zero-slippage',
      },
      risk: { maxPositions: 1 },
      randomSeed: 1,
    };

    const prepared = await scenario.prepare(payload);
    onPreview?.(prepared);
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/backtests',
      cookies: { session: cookie },
      payload,
    });
    expect(created.statusCode).toBe(201);
    const jobId = (created.json().job as { id: string }).id;

    await afterCreate?.(jobId);
    await ctx.startAgent();
    await waitFor(() => {
      const job = ctx.container.jobQueue.getJob(jobId);
      return job !== null && ctx.container.jobQueue.isTerminal(job.status);
    }, 60_000);

    return jobId;
  }

  async function runBacktest(
    scenario: Scenario,
    afterCreate?: (jobId: string) => void | Promise<void>,
  ): Promise<{
    equity: number[];
    warnings: string[];
    openSymbols: string[];
  }> {
    const { ctx } = scenario;
    const jobId = await submitBacktest(scenario, afterCreate);

    const job = ctx.container.jobQueue.getJob(jobId)!;
    expect(job.error).toBeNull();
    expect(job.status).toBe('COMPLETED');

    const full = ctx.container.resultsService.getFullExport(jobId);
    const openPositions = JSON.parse(full.run?.openPositionsJson ?? '[]') as { symbol: string }[];
    return {
      equity: full.equityPoints.map((point) => point.equity),
      warnings: JSON.parse(full.run?.warningsJson ?? '[]') as string[],
      openSymbols: openPositions.map((position) => position.symbol),
    };
  }

  function maxDailyMove(equity: readonly number[]): number {
    let worst = 0;
    for (let i = 1; i < equity.length; i += 1) {
      const previous = equity[i - 1]!;
      if (previous <= 0) continue;
      worst = Math.max(worst, Math.abs(equity[i]! / previous - 1));
    }
    return worst;
  }

  it(
    '정렬하지 못한 자본변동이 있어도 준비와 제출은 종목을 유지하고 사유를 알린다',
    { timeout: 90_000 },
    async ({ scenario }) => {
      let previewWarnings: readonly string[] = [];
      const jobId = await submitBacktest(scenario, undefined, ({ preview }) => {
        expect(preview.unionSymbols).toEqual([SYMBOL]);
        previewWarnings = preview.warnings;
      });
      expect(previewWarnings).toEqual(expect.arrayContaining([
        expect.stringMatching(/SPLIT의 선정 또는 매매에 영향을 줄 수 있습니다.*정렬할 수 없는 자본변동/),
      ]));
      const row = scenario.ctx.container.database.db.select().from(backtestJobs)
        .where(eq(backtestJobs.id, jobId)).get();
      expect(JSON.parse(row?.submitWarningsJson ?? '[]')).toEqual(expect.arrayContaining([...previewWarnings]));
    },
  );

  it(
    '기준일과 변경상장일이 달라도 자산곡선이 튀지 않는다',
    { timeout: 90_000 },
    async ({ scenario }) => {
      const warning =
        '자본변동 정보를 온전히 확보할 수 없어 종목 063080을 매매 대상에서 제외했습니다.';
      seedSharesChange(scenario.ctx);

      const { equity, warnings, openSymbols } = await runBacktest(scenario, (jobId) => {
        scenario.ctx.container.database.db.update(backtestJobs)
          .set({ submitWarningsJson: JSON.stringify([warning]) })
          .where(eq(backtestJobs.id, jobId))
          .run();
      });

      // 주가는 분할 말고는 움직이지 않게 심었다. 분할이 부(富)를 만들지 않으므로
      // 자산곡선도 평평해야 한다. 정렬 전에는 기준일 봉에서 +12%, 변경상장일 봉에서
      // −11% 가 났다 (비중이 큰 포지션이었다면 그만큼 더 컸다).
      expect(maxDailyMove(equity)).toBeLessThan(0.01);
      // 아무것도 사지 않아도 곡선은 평평하다 — 진입이 실제로 일어났는지 함께 못박는다
      expect(openSymbols).toEqual([SYMBOL]);
      expect(warnings.some((w) => w.includes('짝지어지지 않아'))).toBe(false);
      expect(warnings).toContain(warning);
    },
  );

  it(
    '짝이 될 상장주식수 변경이 없으면 해당 기간 신규 매수를 막는다',
    { timeout: 90_000 },
    async ({ scenario }) => {
      const { ctx } = scenario;
      // 제출 뒤 KRX 변경 이력이 사라진 경우에도 불확실한 가격으로 진입하지 않는다.
      seedSharesChange(ctx);
      const jobId = await submitBacktest(scenario, () => removeSharesChange(ctx));
      const job = ctx.container.jobQueue.getJob(jobId)!;

      expect(job.status).toBe('COMPLETED');
      const full = ctx.container.resultsService.getFullExport(jobId);
      expect(full.trades).toEqual([]);
      expect(JSON.parse(full.run?.openPositionsJson ?? '[]')).toEqual([]);
      expect(JSON.parse(full.run?.warningsJson ?? '[]')).toEqual(expect.arrayContaining([
        expect.stringContaining('SPLIT의 신규 매수를 제한했습니다'),
      ]));
    },
  );

  it(
    '상충 비율 공시의 불확실한 기간에는 신규 매수를 막는다',
    { timeout: 90_000 },
    async ({ scenario }) => {
      const { ctx } = scenario;
      seedSharesChange(ctx);
      const jobId = await submitBacktest(scenario, async () => {
        // preparation 완료 뒤 상충 fact가 추가돼도 불확실한 기간에 진입하지 않는다.
        await ctx.container.factRepository.saveFacts([{
          ...splitFact(),
          asOfTsMs: Date.parse('2026-04-20T09:00:00Z'),
          value: 2,
        }]);
      });
      const job = ctx.container.jobQueue.getJob(jobId)!;

      expect(job.status).toBe('COMPLETED');
      const full = ctx.container.resultsService.getFullExport(jobId);
      expect(full.trades).toEqual([]);
      expect(JSON.parse(full.run?.openPositionsJson ?? '[]')).toEqual([]);
      expect(JSON.parse(full.run?.warningsJson ?? '[]')).toEqual(expect.arrayContaining([
        expect.stringContaining('SPLIT의 신규 매수를 제한했습니다'),
      ]));
    },
  );

  it(
    'DART 연도별 gap이 있으면 해당 기간 신규 매수를 막는다',
    { timeout: 90_000 },
    async ({ scenario }) => {
      const { ctx } = scenario;
      // 연도만 알려진 gap은 해당 연도의 신규 매수를 제한한다.
      seedSharesChange(ctx);

      const jobId = await submitBacktest(scenario, () => {
        // preparation 완료 뒤 worker 시작 전에 gap이 생긴 경로를 재현한다.
        ctx.container.actionCoverageStore.addGapYears(SYMBOL, [2025], ctx.container.clock.now());
      });
      const job = ctx.container.jobQueue.getJob(jobId)!;

      expect(job.status).toBe('COMPLETED');
      const full = ctx.container.resultsService.getFullExport(jobId);
      expect(full.trades).toEqual([]);
      expect(JSON.parse(full.run?.openPositionsJson ?? '[]')).toEqual([]);
      expect(JSON.parse(full.run?.warningsJson ?? '[]')).toEqual(expect.arrayContaining([
        expect.stringContaining('SPLIT의 신규 매수를 제한했습니다'),
      ]));
    },
  );
});
