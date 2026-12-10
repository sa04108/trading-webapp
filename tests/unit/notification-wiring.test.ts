import { describe, expect, it } from 'vitest';
import {
  createBacktestNotificationListener,
  createIntradayNotificationListener,
} from '../../src/server/bootstrap/notification-wiring.js';
import type { NotificationInput } from '../../src/server/modules/notification/application/notification-service.js';
import type { BacktestJobRow } from '../../src/server/modules/backtest/application/job-queue.js';
import { createLogger } from '../../src/server/shared/logger.js';
import { loadConfig } from '../../src/server/bootstrap/config.js';

const logger = createLogger(loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'error' }));

describe('createIntradayNotificationListener', () => {
  it('분봉 수집의 완료와 실패를 작업 상세에 연결한다', () => {
    const created: NotificationInput[] = [];
    const listener = createIntradayNotificationListener({ notify: (input) => created.push(input), logger });
    const collection = { kind: 'collection' as const, id: 'c1', ownerId: 'user', symbol: '005930',
      period: { from: '2026-01-01', to: '2026-01-02' }, error: null };
    listener({ ...collection, status: 'COMPLETED' });
    listener({ ...collection, status: 'FAILED', error: '수집 오류' });
    expect(created).toEqual([
      expect.objectContaining({ type: 'data-sync', severity: 'info', link: '/jobs/intraday-collection%3Ac1', body: expect.stringContaining('005930') }),
      expect.objectContaining({ type: 'data-sync', severity: 'error', link: '/jobs/intraday-collection%3Ac1', body: expect.stringContaining('수집 오류') }),
    ]);
  });

  it('분봉 백테스트의 결과와 오류를 결과 화면에 연결한다', () => {
    const created: NotificationInput[] = [];
    const listener = createIntradayNotificationListener({ notify: (input) => created.push(input), logger });
    const run = { kind: 'run' as const, id: 'r1', ownerId: 'user', symbol: '005930', strategyId: 'intraday-orb',
      period: { from: '2026-01-01', to: '2026-01-02' }, error: null, returnPct: 1.25 };
    listener({ ...run, status: 'COMPLETED' });
    listener({ ...run, status: 'FAILED', error: '실행 오류', returnPct: null });
    expect(created).toEqual([
      expect.objectContaining({ type: 'backtest', severity: 'info', link: '/backtests/intraday/r1', body: expect.stringContaining('수익률 +1.25%') }),
      expect.objectContaining({ type: 'backtest', severity: 'error', link: '/backtests/intraday/r1', body: expect.stringContaining('실행 오류') }),
    ]);
  });

  it('알림 저장 실패를 작업 실행 경로로 전파하지 않는다', () => {
    const listener = createIntradayNotificationListener({ notify: () => { throw new Error('insert failed'); }, logger });
    expect(() => listener({ kind: 'collection', id: 'c1', ownerId: 'user', symbol: '005930',
      period: { from: '2026-01-01', to: '2026-01-02' }, status: 'FAILED', error: '실패' })).not.toThrow();
  });
});

function fakeJob(overrides: Partial<BacktestJobRow>): BacktestJobRow {
  return {
    id: 'bt_1',
    status: 'COMPLETED',
    strategyId: 'cross-sectional-momentum',
    error: null,
    submitWarningsJson: null,
    ...overrides,
  } as BacktestJobRow;
}

function harness(
  job: BacktestJobRow | null,
  options: {
    strategyName?: (strategyId: string) => string | null;
    totalReturnPct?: (jobId: string) => number | null;
  } = {},
) {
  const created: NotificationInput[] = [];
  const listener = createBacktestNotificationListener({
    queue: { getJob: () => job },
    strategyName: options.strategyName ?? (() => '횡단면 모멘텀'),
    totalReturnPct: options.totalReturnPct ?? (() => 12.345),
    notify: (input) => created.push(input),
    logger,
  });
  return { created, listener };
}

describe('createBacktestNotificationListener', () => {
  it('notifies on terminal status with a link to the job', () => {
    const { created, listener } = harness(fakeJob({ status: 'COMPLETED' }));
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      type: 'backtest',
      severity: 'info',
      link: '/backtests/bt_1',
    });
  });

  it('완료 알림의 첫 줄에 전략 이름과 부호 있는 수익률을 함께 담는다', () => {
    const { created, listener } = harness(fakeJob({ status: 'COMPLETED' }));
    listener({ jobId: 'bt_1', kind: 'status' });

    const firstLine = created[0]?.body?.split('\n')[0] ?? '';
    expect(firstLine).toContain('횡단면 모멘텀');
    expect(firstLine).toContain('+12.35%');
  });

  it('손실은 + 없이 음수로 적는다', () => {
    const { created, listener } = harness(fakeJob({ status: 'COMPLETED' }), {
      totalReturnPct: () => -8.9,
    });
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.body).toContain('-8.90%');
    expect(created[0]?.body).not.toContain('+-');
  });

  it('완료인데 수익률을 못 읽으면 퍼센트를 적지 않는다', () => {
    const { created, listener } = harness(fakeJob({ status: 'COMPLETED' }), {
      totalReturnPct: () => null,
    });
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.body).toContain('횡단면 모멘텀');
    expect(created[0]?.body).not.toContain('%');
  });

  it('취소·중단은 수익률을 적지 않는다', () => {
    const { created, listener } = harness(fakeJob({ status: 'CANCELLED' }));
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.body).toContain('횡단면 모멘텀');
    expect(created[0]?.body).not.toContain('%');
  });

  it('marks FAILED as error severity and includes the error message', () => {
    const { created, listener } = harness(fakeJob({ status: 'FAILED', error: '메모리 부족' }));
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.severity).toBe('error');
    expect(created[0]?.body).toContain('횡단면 모멘텀');
    expect(created[0]?.body).toContain('메모리 부족');
  });

  it('marks INTERRUPTED as error severity — 재시작으로 고아가 된 잡도 사용자에게 알려야 한다', () => {
    const { created, listener } = harness(fakeJob({ status: 'INTERRUPTED' }));
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.severity).toBe('error');
    expect(created[0]?.title).toBeTruthy();
  });

  it('제출 경고를 첫 줄 아래에 한 줄씩 붙인다', () => {
    const { created, listener } = harness(
      fakeJob({
        status: 'COMPLETED',
        submitWarningsJson: JSON.stringify(['005930 gap 이 있습니다', '기간이 최근입니다']),
      }),
    );
    listener({ jobId: 'bt_1', kind: 'status' });

    const lines = (created[0]?.body ?? '').split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('005930 gap 이 있습니다');
    expect(lines[2]).toContain('기간이 최근입니다');
  });

  it('등록이 풀린 전략은 strategyId 로 적는다', () => {
    const { created, listener } = harness(fakeJob({ status: 'COMPLETED' }), {
      strategyName: () => null,
    });
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created[0]?.body).toContain('cross-sectional-momentum');
    expect(created[0]?.body).toContain('+12.35%');
  });

  it('경고 JSON 이 깨져도 알림은 나간다 — 설명 조립 실패가 알림을 없애면 안 된다', () => {
    const { created, listener } = harness(
      fakeJob({ status: 'COMPLETED', submitWarningsJson: '{깨진 JSON' }),
    );
    listener({ jobId: 'bt_1', kind: 'status' });

    expect(created).toHaveLength(1);
    expect(created[0]?.body).toContain('횡단면 모멘텀');
    expect(created[0]?.body).toContain('+12.35%');
  });

  it('ignores progress events, non-terminal statuses, and missing jobs', () => {
    const running = harness(fakeJob({ status: 'RUNNING' }));
    running.listener({ jobId: 'bt_1', kind: 'status' });
    running.listener({ jobId: 'bt_1', kind: 'progress' });
    expect(running.created).toEqual([]);

    const gone = harness(null);
    gone.listener({ jobId: 'bt_1', kind: 'status' });
    expect(gone.created).toEqual([]);
  });

  it('수익률 조회가 던져도 orchestrator 로 새지 않는다', () => {
    const { listener } = harness(fakeJob({ status: 'COMPLETED' }), {
      totalReturnPct: () => {
        throw new Error('db closed');
      },
    });
    expect(() => listener({ jobId: 'bt_1', kind: 'status' })).not.toThrow();
  });

  it('swallows notify failures — the orchestrator must not throw', () => {
    const listener = createBacktestNotificationListener({
      queue: { getJob: () => fakeJob({ status: 'COMPLETED' }) },
      strategyName: () => '횡단면 모멘텀',
      totalReturnPct: () => 1,
      notify: () => {
        throw new Error('insert failed');
      },
      logger,
    });
    expect(() => listener({ jobId: 'bt_1', kind: 'status' })).not.toThrow();
  });
});
