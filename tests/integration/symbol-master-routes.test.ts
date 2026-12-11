import { describe, expect, vi } from 'vitest';
import { createTestAdmin, type TestApp } from '../helpers/test-app.js';
import { test as it, type KrxTestFactory } from '../helpers/krx-test-fixtures.js';
import {
  baseInfoFixture,
  dailyFixture,
  krxEnvelope,
  type KrxFakeServer,
} from '../helpers/krx-fixtures.js';

const isoToBasDd = (iso: string): string => iso.replaceAll('-', '');

/** 정상 거래일 하나를 KOSPI·KOSDAQ 양쪽에 채운다 — universe-routes.test.ts 의 패턴과 같다. */
function seedTradingDay(fake: KrxFakeServer, iso: string, overrides: { listShrs?: string } = {}): void {
  const basDd = isoToBasDd(iso);
  fake.setResponse('stk_isu_base_info', basDd, {
    body: krxEnvelope([
      baseInfoFixture({
        ISU_CD: 'KR7005930003',
        ISU_SRT_CD: '005930',
        ...(overrides.listShrs ? { LIST_SHRS: overrides.listShrs } : {}),
      }),
    ]),
  });
  fake.setResponse('stk_bydd_trd', basDd, {
    body: krxEnvelope([dailyFixture({ ISU_CD: '005930', MKTCAP: '350,000,000,000,000' })]),
  });
  fake.setResponse('ksq_isu_base_info', basDd, {
    body: krxEnvelope([
      baseInfoFixture({ ISU_CD: 'KR7035720002', ISU_SRT_CD: '035720', ISU_NM: '카카오', MKT_TP_NM: 'KOSDAQ' }),
    ]),
  });
  fake.setResponse('ksq_bydd_trd', basDd, {
    body: krxEnvelope([dailyFixture({ ISU_CD: '035720', ISU_NM: '카카오', MKTCAP: '20,000,000,000,000' })]),
  });
}

interface Ctx {
  readonly app: TestApp;
  readonly fake: KrxFakeServer;
  readonly cookie: string;
}

async function setup(krxApps: KrxTestFactory, env: Record<string, string> = {}): Promise<Ctx> {
  const { t: app, fake } = await krxApps.create({ KRX_API_KEY: 'test-krx-key', ...env });
  const { username, password } = await createTestAdmin(app.container);
  const login = await app.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username, password },
  });
  const cookie = login.cookies.find((c) => c.name === 'session')!.value;
  return { app, fake, cookie };
}

describe('symbol-master routes (조회 전용)', () => {
  it('수집된 날짜는 universe 조회에서 covered:true 로 반환된다', async ({ krxApps }) => {
    const { app, fake, cookie } = await setup(krxApps);
    seedTradingDay(fake, '2025-01-06');
    await app.container.symbolMasterService.ensureTradingDay('2025-01-06');

    const universe = await app.app.inject({
      method: 'GET',
      url: '/api/v1/symbol-master/universe?date=2025-01-06',
      cookies: { session: cookie },
    });
    expect(universe.statusCode).toBe(200);
    const body = universe.json();
    expect(body.covered).toBe(true);
    expect(body.symbols).toHaveLength(2);
    expect(body.symbols.map((s: { standardCode: string }) => s.standardCode).sort()).toEqual(
      ['KR7005930003', 'KR7035720002'].sort(),
    );
    expect(body.symbols[0]).toMatchObject({ market: expect.stringMatching(/^(KOSPI|KOSDAQ)$/) });
  });

  it('커버되지 않은 날짜는 오류 없이 covered:false 와 빈 배열을 준다', async ({ krxApps }) => {
    const { app, cookie } = await setup(krxApps);

    const res = await app.app.inject({
      method: 'GET',
      url: '/api/v1/symbol-master/universe?date=2025-01-06',
      cookies: { session: cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ date: '2025-01-06', covered: false, symbols: [] });
  });

  it('coverage 는 구간·거래일·백필 상태를 담는다', async ({ krxApps }) => {
    const { app, fake, cookie } = await setup(krxApps);
    seedTradingDay(fake, '2025-01-06');
    await app.container.symbolMasterService.ensureTradingDay('2025-01-06');

    const res = await app.app.inject({
      method: 'GET',
      url: '/api/v1/symbol-master/coverage',
      cookies: { session: cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ranges).toEqual([{ startDate: '2025-01-06', endDate: '2025-01-06' }]);
    expect(body.tradingDates).toEqual(['2025-01-06']);
    expect(typeof body.lastSyncedAtMs).toBe('number');
    expect(body.backfill).toMatchObject({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: null,
      targetEndDate: null,
      error: null,
    });
  });

  it('coverage 는 진행 중이거나 완료된 백필의 대상 구간을 보여준다', async ({ krxApps }) => {
    const { app, fake, cookie } = await setup(krxApps);
    seedTradingDay(fake, '2025-01-06');
    seedTradingDay(fake, '2025-01-07');
    app.container.symbolMasterBackfill.start('2025-01-06', '2025-01-07');

    const readCoverage = async () => {
      const res = await app.app.inject({
        method: 'GET',
        url: '/api/v1/symbol-master/coverage',
        cookies: { session: cookie },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    };

    const immediate = await readCoverage();
    expect(immediate.backfill.targetStartDate).toBe('2025-01-06');
    expect(immediate.backfill.targetEndDate).toBe('2025-01-07');

    await vi.waitFor(
      async () => expect((await readCoverage()).backfill.state).toBe('IDLE'),
      { timeout: 10_000 },
    );

    const body = await readCoverage();
    expect(body.ranges).toEqual([{ startDate: '2025-01-06', endDate: '2025-01-07' }]);
    expect(body.backfill).toMatchObject({
      state: 'IDLE',
      cursorDate: null,
      targetStartDate: '2025-01-06',
      targetEndDate: '2025-01-07',
      error: null,
    });
  });

  it('커버 이력이 없으면 lastSyncedAtMs 는 null 이다', async ({ krxApps }) => {
    const { app, cookie } = await setup(krxApps);

    const res = await app.app.inject({
      method: 'GET',
      url: '/api/v1/symbol-master/coverage',
      cookies: { session: cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ranges).toEqual([]);
    expect(body.lastSyncedAtMs).toBeNull();
  });

  it('events는 수집한 상장주식수 변경 이력을 반환한다', async ({ krxApps }) => {
    const { app, fake, cookie } = await setup(krxApps);
    seedTradingDay(fake, '2025-01-06');
    await app.container.symbolMasterService.ensureTradingDay('2025-01-06');

    // 다음 거래일에 삼성전자 상장주식수가 바뀐다 — SHARES_CHANGED 이벤트가 하나 생긴다.
    seedTradingDay(fake, '2025-01-07', { listShrs: '2,000,000' });
    await app.container.symbolMasterService.ensureTradingDay('2025-01-07');

    const res = await app.app.inject({
      method: 'GET',
      url: '/api/v1/symbol-master/events?from=2025-01-01&to=2025-01-31',
      cookies: { session: cookie },
    });
    expect(res.statusCode).toBe(200);
    const { events } = res.json();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: expect.any(String),
      effectiveDate: '2025-01-07',
      standardCode: 'KR7005930003',
      eventType: 'SHARES_CHANGED',
    });
  });

  it('수동 수집 POST 라우트는 노출하지 않는다', async ({ krxApps }) => {
    const { app, cookie } = await setup(krxApps);

    for (const [url, payload] of [
      ['/api/v1/symbol-master/sync', { date: '2025-01-06' }],
      ['/api/v1/symbol-master/backfill', { fromDate: '2025-01-06' }],
    ] as const) {
      const res = await app.app.inject({
        method: 'POST',
        url,
        cookies: { session: cookie },
        payload,
      });
      expect(res.statusCode, `POST ${url}`).toBe(404);
    }
  });

  it('미인증 요청은 전부 401 이다', async ({ krxApps }) => {
    const { app } = await setup(krxApps);

    for (const [method, url] of [
      ['GET', '/api/v1/symbol-master/universe?date=2025-01-06'],
      ['GET', '/api/v1/symbol-master/coverage'],
      ['GET', '/api/v1/symbol-master/events?from=2025-01-01&to=2025-01-31'],
    ] as const) {
      const res = await app.app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});
