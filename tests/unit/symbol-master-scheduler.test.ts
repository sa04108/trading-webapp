import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/runtime/shared/db/database.js';
import {
  benchmarkDailyValues,
  krxDailyBars,
  symbolMasterCoverage,
  symbolMasterTradingDays,
} from '../../src/runtime/shared/db/data-schema.js';
import type { Clock } from '../../src/runtime/shared/clock.js';
import type { Logger } from '../../src/server/shared/logger.js';
import { BenchmarkService } from '../../src/server/modules/market-data/application/benchmark-service.js';
import { SymbolMasterScheduler } from '../../src/server/modules/market-data/application/symbol-master-scheduler.js';
import type { SymbolMasterBackfill } from '../../src/server/modules/market-data/application/symbol-master-backfill.js';
import { SymbolMasterService } from '../../src/runtime/modules/market-data/application/symbol-master-service.js';
import type { KrxHistoricalUniverseSource } from '../../src/runtime/modules/market-data/application/ports.js';

class MutableClock implements Clock {
  constructor(private value: number) {}
  now(): number {
    return this.value;
  }
  set(value: number): void {
    this.value = value;
  }
}

/** KST 시각 생성 헬퍼 */
function kstTimeMs(isoDate: string, hour: number, minute = 0): number {
  return Date.parse(
    `${isoDate}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+09:00`,
  );
}

describe('SymbolMasterScheduler', () => {
  it('KST 08:00 이전이면 아무것도 하지 않는다 (no-op)', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 7, 59));
    const ingestDate = vi.fn();
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-08', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const syncMarketIndex = vi.fn();
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
      marketIndex: {
        isBackfillRunning: () => false,
        latestDate: () => '2024-01-08',
        syncDate: syncMarketIndex,
      },
    });

    await scheduler.tick();

    // service.ingestDate 와 KOSPI 지수 동기화가 호출되지 않았는지 확인
    expect(ingestDate).not.toHaveBeenCalled();
    expect(syncMarketIndex).not.toHaveBeenCalled();
  });

  it('KST 08:00 이후 장전에 갭이 있으면 ingestDate를 순차 호출한다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 8, 0));
    const ingestDate = vi.fn().mockResolvedValue({ kind: 'TRADING_DAY' });
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-08', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // 마지막 커버일(2024-01-08) 다음날(2024-01-09)부터 어제(2024-01-09)까지 ingest 호출
    expect(ingestDate).toHaveBeenCalledWith('2024-01-09');
    expect(ingestDate).toHaveBeenCalledTimes(1);
  });

  it('마지막 커버일이 3일 이상 이전이면 갭을 보정하여 순차 ingest 한다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-15', 19));
    const ingestDate = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'TRADING_DAY' })
      .mockResolvedValueOnce({ kind: 'TRADING_DAY' })
      .mockResolvedValueOnce({ kind: 'TRADING_DAY' });

    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-10', endDate: '2024-01-10' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // 어제(2024-01-14) 다음날인 2024-01-11부터 어제까지 순차 호출
    expect(ingestDate).toHaveBeenNthCalledWith(1, '2024-01-11');
    expect(ingestDate).toHaveBeenNthCalledWith(2, '2024-01-12');
    expect(ingestDate).toHaveBeenNthCalledWith(3, '2024-01-13');
  });

  it('마지막 커버일이 어제(KST)이면 no-op이며 멱등이다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    const ingestDate = vi.fn();
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-09', endDate: '2024-01-09' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    // 첫 번째 tick
    await scheduler.tick();
    expect(ingestDate).not.toHaveBeenCalled();

    // 두 번째 tick — 멱등 확인
    await scheduler.tick();
    expect(ingestDate).not.toHaveBeenCalled();
  });

  it('백필이 BUDGET_EXHAUSTED면 targetStartDate로 재개한다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    const ingestDate = vi.fn().mockResolvedValue({ kind: 'TRADING_DAY' });
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-05', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const start = vi.fn();
    const status = vi.fn().mockReturnValue({
      state: 'BUDGET_EXHAUSTED',
      cursorDate: '2024-01-09',
      targetStartDate: '2024-01-09',
      error: null,
    });
    const backfill = { start, status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // targetStartDate로 backfill.start 재호출
    expect(start).toHaveBeenCalledWith('2024-01-09');
  });

  it('ingest 중 오류가 발생하면 warn 로그 후 tick을 종료한다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    const ingestDate = vi.fn().mockRejectedValueOnce(new Error('API 오류'));
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-08', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const warn = vi.fn();
    const logger = { warn, error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // warn 로그가 호출되었는지 확인
    expect(warn).toHaveBeenCalled();
    // 첫 번째 인자는 객체, 두 번째는 메시지 문자열
    const [firstArg, secondArg] = warn.mock.calls[0] as [object, string];
    expect(firstArg).toHaveProperty('error', 'API 오류');
    expect(secondArg).toMatch(/종목 마스터 일일 동기화/);
  });

  it('coverage 가 빈 배열(최초 수집 전)이면 ingestDate를 호출하지 않는다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    const ingestDate = vi.fn();
    const coverageRanges = vi.fn().mockReturnValue([]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // coverage 가 비어 있으면 ingestDate 미호출
    expect(ingestDate).not.toHaveBeenCalled();
  });

  it('백필이 RUNNING 중이면 스케줄러의 갭 채움 루프를 건너뛴다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    const ingestDate = vi.fn();
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-08', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const start = vi.fn();
    const status = vi.fn().mockReturnValue({
      state: 'RUNNING',
      cursorDate: '2024-01-09',
      targetStartDate: '2024-01-08',
      error: null,
    });
    const backfill = { start, status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    await scheduler.tick();

    // 백필이 RUNNING 중이므로 스케줄러는 ingestDate 미호출
    expect(ingestDate).not.toHaveBeenCalled();
    // 백필 start() 도 호출되지 않음 (RUNNING 중이므로 BUDGET_EXHAUSTED 가 아님)
    expect(start).not.toHaveBeenCalled();
  });

  it('여러 번 tick 호출 시 중복 처리를 방지한다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 19));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ingestDate = vi.fn().mockImplementation(async () => {
      await gate;
      return { kind: 'TRADING_DAY' };
    });
    const coverageRanges = vi.fn().mockReturnValue([
      { startDate: '2024-01-08', endDate: '2024-01-08' },
    ]);
    const service = {
      ingestDate,
      coverageRanges,
    } as unknown as SymbolMasterService;

    const status = vi.fn().mockReturnValue({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      error: null,
    });
    const backfill = { status } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;

    const scheduler = new SymbolMasterScheduler({
      service,
      backfill,
      clock,
      logger,
    });

    // tick 을 동시에 여러 번 호출
    const ticks = [scheduler.tick(), scheduler.tick(), scheduler.tick()];
    try {
      expect(ingestDate).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all(ticks);
    }
    expect(ingestDate).toHaveBeenCalledTimes(1);
  });

  it('장전 KST 08:15에 전 거래일 일봉과 KOSPI 지수를 함께 수집하고 재실행 시 멱등이다', async () => {
    const database = openDatabase(':memory:');
    try {
      const clock = new MutableClock(kstTimeMs('2026-11-24', 8, 15));
      database.db.insert(symbolMasterCoverage).values({
        startDate: '2026-11-20',
        endDate: '2026-11-22',
        syncedAtMs: 1,
      }).run();
      database.db.insert(symbolMasterTradingDays).values([{ date: '2026-11-20' }]).run();
      database.db.insert(benchmarkDailyValues).values({
        benchmarkId: 'KOSPI',
        date: '2026-11-20',
        close: 2500,
        syncedAtMs: 1,
      }).run();

      const fetchDailyTrades = vi.fn<KrxHistoricalUniverseSource['fetchDailyTrades']>(async (market, date) => {
        if (date !== '2026-11-23' || market !== 'KOSPI') return [];
        return [{
          shortCode: '000080',
          name: '하이트진로',
          open: 16290,
          high: 16440,
          low: 15800,
          close: 15810,
          volume: 76031,
          tradingValueRaw: '1200000000',
          marketCapRaw: '1100000000000',
        }];
      });
      const fetchIssueBaseInfo = vi.fn<KrxHistoricalUniverseSource['fetchIssueBaseInfo']>(async (market, date) => {
        if (date !== '2026-11-23' || market !== 'KOSPI') return [];
        return [{
          standardCode: 'KR7000080002',
          shortCode: '000080',
          name: '하이트진로보통주',
          listedShares: '70133611',
          listedDate: '2009-10-19',
          marketRaw: 'KOSPI',
          securityGroupRaw: '주권',
          sectionRaw: null,
          stockKindRaw: '보통주',
        }];
      });
      const fetchBenchmarkClose = vi.fn<NonNullable<KrxHistoricalUniverseSource['fetchBenchmarkClose']>>(
        async (_id, date) => (date === '2026-11-23' ? 2512.5 : null),
      );
      const source: KrxHistoricalUniverseSource = {
        fetchDailyTrades,
        fetchIssueBaseInfo,
        fetchBenchmarkClose,
        todayMaxEndpointCallCount: () => 0,
      };
      const logger = { debug() {}, info() {}, warn: vi.fn(), error: vi.fn() } as unknown as Logger;
      const service = new SymbolMasterService({ db: database.db, source, clock, logger });
      const benchmarks = new BenchmarkService({
        db: database.db,
        krxSource: source,
        fredSource: { fetchBenchmarkRange: async () => [] },
        clock,
        logger,
      });
      const backfill = {
        status: () => ({ state: 'IDLE', cursorDate: null, targetStartDate: null, error: null }),
      } as unknown as SymbolMasterBackfill;
      const scheduler = new SymbolMasterScheduler({
        service,
        backfill,
        clock,
        logger,
        marketIndex: {
          isBackfillRunning: () => benchmarks.backfillStatus().state === 'RUNNING',
          latestDate: () => benchmarks.latestDate('KOSPI'),
          syncDate: (date) => benchmarks.syncDate('KOSPI', date, { retryMissing: true }),
        },
      });

      await scheduler.tick();

      expect(database.db.select().from(krxDailyBars).all()).toMatchObject([
        { shortCode: '000080', date: '2026-11-23', close: 15810 },
      ]);
      expect(benchmarks.list('KOSPI', '2026-11-20', '2026-11-23')).toEqual([
        { date: '2026-11-20', close: 2500 },
        { date: '2026-11-23', close: 2512.5 },
      ]);
      expect(fetchBenchmarkClose).toHaveBeenCalledExactlyOnceWith('KOSPI', '2026-11-23');

      // 같은 날 08:30 재호출은 종목 마스터·KOSPI 모두 추가 외부 요청 없이 멱등이어야 한다.
      clock.set(kstTimeMs('2026-11-24', 8, 30));
      await scheduler.tick();
      expect(fetchDailyTrades).toHaveBeenCalledTimes(2);
      expect(fetchBenchmarkClose).toHaveBeenCalledTimes(1);
    } finally {
      database.close();
    }
  });

  it('종목 마스터가 이미 앞선 상태에서 밀린 KOSPI 거래일만 순서대로 보정하고 실패 시 다음 tick에 재시도한다', async () => {
    const database = openDatabase(':memory:');
    try {
      const clock = new MutableClock(kstTimeMs('2026-11-27', 8, 15));
      database.db.insert(symbolMasterCoverage).values({
        startDate: '2026-11-20',
        endDate: '2026-11-26',
        syncedAtMs: 1,
      }).run();
      database.db.insert(symbolMasterTradingDays).values([
        { date: '2026-11-20' },
        { date: '2026-11-23' },
        { date: '2026-11-24' },
        { date: '2026-11-25' },
        { date: '2026-11-26' },
      ]).run();
      database.db.insert(benchmarkDailyValues).values({
        benchmarkId: 'KOSPI',
        date: '2026-11-20',
        close: 2500,
        syncedAtMs: 1,
      }).run();

      let failNov24Once = true;
      const fetchBenchmarkClose = vi.fn<NonNullable<KrxHistoricalUniverseSource['fetchBenchmarkClose']>>(
        async (_id, date) => {
          if (date === '2026-11-24' && failNov24Once) {
            failNov24Once = false;
            throw new Error('KRX 일시 지연');
          }
          return Number(date.slice(-2)) * 100;
        },
      );
      const source: KrxHistoricalUniverseSource = {
        fetchDailyTrades: vi.fn(async () => []),
        fetchIssueBaseInfo: vi.fn(async () => []),
        fetchBenchmarkClose,
        todayMaxEndpointCallCount: () => 0,
      };
      const warn = vi.fn();
      const logger = { debug() {}, info() {}, warn, error: vi.fn() } as unknown as Logger;
      const service = new SymbolMasterService({ db: database.db, source, clock, logger });
      const benchmarks = new BenchmarkService({
        db: database.db,
        krxSource: source,
        fredSource: { fetchBenchmarkRange: async () => [] },
        clock,
        logger,
      });
      const startBackfill = vi.fn();
      const backfill = {
        start: startBackfill,
        status: () => ({ state: 'BUDGET_EXHAUSTED', cursorDate: '2026-11-19', targetStartDate: '2026-01-01', error: null }),
      } as unknown as SymbolMasterBackfill;
      const scheduler = new SymbolMasterScheduler({
        service,
        backfill,
        clock,
        logger,
        marketIndex: {
          isBackfillRunning: () => benchmarks.backfillStatus().state === 'RUNNING',
          latestDate: () => benchmarks.latestDate('KOSPI'),
          syncDate: (date) => benchmarks.syncDate('KOSPI', date, { retryMissing: true }),
        },
      });

      await scheduler.tick();
      expect(benchmarks.latestDate('KOSPI')).toBe('2026-11-23');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(startBackfill).not.toHaveBeenCalled();

      await scheduler.tick();
      expect(benchmarks.list('KOSPI', '2026-11-20', '2026-11-26')).toEqual([
        { date: '2026-11-20', close: 2500 },
        { date: '2026-11-23', close: 2300 },
        { date: '2026-11-24', close: 2400 },
        { date: '2026-11-25', close: 2500 },
        { date: '2026-11-26', close: 2600 },
      ]);
      expect(startBackfill).toHaveBeenCalledWith('2026-01-01');
      expect(source.fetchDailyTrades).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it('KOSPI 이력이 비어 있으면 과거 전체 대신 최신 확인 거래일 1건만 동기화하고 벤치마크 백필 중에는 건너뛴다', async () => {
    const database = openDatabase(':memory:');
    try {
      const clock = new MutableClock(kstTimeMs('2026-11-23', 8, 15));
      database.db.insert(symbolMasterCoverage).values({
        startDate: '2026-11-18',
        endDate: '2026-11-22',
        syncedAtMs: 1,
      }).run();
      database.db.insert(symbolMasterTradingDays).values([
        { date: '2026-11-18' },
        { date: '2026-11-19' },
        { date: '2026-11-20' },
      ]).run();

      const syncDate = vi.fn(async () => {});
      let benchmarkRunning = true;
      const logger = { debug() {}, info() {}, warn: vi.fn(), error: vi.fn() } as unknown as Logger;
      const source = {
        fetchDailyTrades: async () => [],
        fetchIssueBaseInfo: async () => [],
        todayMaxEndpointCallCount: () => 0,
      } as KrxHistoricalUniverseSource;
      const service = new SymbolMasterService({ db: database.db, source, clock, logger });
      const backfill = {
        status: () => ({ state: 'IDLE', cursorDate: null, targetStartDate: null, error: null }),
      } as unknown as SymbolMasterBackfill;
      const scheduler = new SymbolMasterScheduler({
        service,
        backfill,
        clock,
        logger,
        marketIndex: {
          isBackfillRunning: () => benchmarkRunning,
          latestDate: () => undefined,
          syncDate,
        },
      });

      await scheduler.tick();
      expect(syncDate).not.toHaveBeenCalled();

      benchmarkRunning = false;
      await scheduler.tick();
      expect(syncDate).toHaveBeenCalledExactlyOnceWith('2026-11-20');
    } finally {
      database.close();
    }
  });

  it('stop은 진행 중인 tick 종료를 기다리고 이후 새 tick을 막는다', async () => {
    const clock = new MutableClock(kstTimeMs('2024-01-10', 8, 15));
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const ingestDate = vi.fn().mockImplementation(async () => {
      started();
      await gate;
      return { kind: 'TRADING_DAY' };
    });
    const service = {
      ingestDate,
      coverageRanges: () => [{ startDate: '2024-01-07', endDate: '2024-01-07' }],
    } as unknown as SymbolMasterService;
    const backfill = {
      status: () => ({ state: 'IDLE', cursorDate: null, targetStartDate: null, error: null }),
    } as unknown as SymbolMasterBackfill;
    const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;
    const scheduler = new SymbolMasterScheduler({ service, backfill, clock, logger });

    const running = scheduler.tick();
    await entered;
    const stopping = scheduler.stop();
    release();
    await Promise.all([running, stopping]);
    await scheduler.tick();

    // 2024-01-08만 처리하고 stop 이후 2024-01-09 및 재호출은 실행하지 않는다.
    expect(ingestDate).toHaveBeenCalledExactlyOnceWith('2024-01-08');
  });
});
