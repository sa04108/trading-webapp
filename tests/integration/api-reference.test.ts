import { describe, expect } from 'vitest';
import { authenticatedTest as it } from '../helpers/test-fixtures.js';
import {
  API_REFERENCE_GROUPS,
  type ApiReference,
} from '../../src/shared/schemas/api-reference.js';
import type {
  StrategyCatalogResponse,
  StrategyParameterSchemaResponse,
} from '../../src/shared/schemas/strategy-catalog.js';
import {
  getApiReferenceStore,
  inspectApiReferenceCoverage,
} from '../../src/server/modules/system/application/api-reference.js';

describe('API reference & unified strategy catalog', () => {
  it('공개 OpenAPI 명세가 6개 분류로 정리되고 내부·BFF·토큰·인증·에이전트 경로를 완전히 제외한다', async ({ ctx, cookie }) => {
    const url = '/api/v1/system/api-reference';
    expect((await ctx.app.inject({ method: 'GET', url })).statusCode).toBe(401);

    const response = await ctx.app.inject({ method: 'GET', url, cookies: { session: cookie } });
    expect(response.statusCode, response.body).toBe(200);
    const reference = response.json<ApiReference>();
    expect(reference.version).toBe('1');

    // 등록 라우트와 화이트리스트·인증 설정이 1:1로 일치해야 한다.
    const store = getApiReferenceStore(ctx.app);
    expect(store).toBeDefined();
    const coverage = inspectApiReferenceCoverage(store!);
    expect(coverage.unregisteredMetadata).toEqual([]);
    expect(coverage.undocumentedPublicRoutes).toEqual([]);
    expect(coverage.leakedNonPublicRoutes).toEqual([]);
    for (const excluded of coverage.excludedRoutes) {
      expect(excluded.auth, `제외 경로 ${excluded.id}는 Bearer 인증을 허용하면 안 됩니다`).not.toBe('SESSION_OR_TOKEN');
    }

    // 분류는 정확히 6개 표준 분류만 사용한다.
    const groups = [...new Set(reference.endpoints.map((endpoint) => endpoint.group))];
    expect(groups).toEqual([...API_REFERENCE_GROUPS]);

    // 모든 공개 엔드포인트는 문서화된 응답과 경로 매개변수를 갖추고 PUBLIC 또는 SESSION_OR_TOKEN 인증만 갖는다.
    for (const endpoint of reference.endpoints) {
      expect(['PUBLIC', 'SESSION_OR_TOKEN']).toContain(endpoint.authentication);
      expect(endpoint.title).toBeTruthy();
      expect(endpoint.description).not.toContain('아직 문서화되지 않았습니다');
      expect(endpoint.responses.length).toBeGreaterThan(0);
      expect(endpoint.responses.some((result) => result.status === 'default')).toBe(false);
      for (const pathPart of endpoint.path.matchAll(/:([A-Za-z0-9_]+)/g)) {
        expect(endpoint.parameters).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: pathPart[1], in: 'path', required: true })]),
        );
      }
    }

    const byId = new Map(reference.endpoints.map((endpoint) => [endpoint.id, endpoint]));

    // 주식 일봉·분봉·코인 백테스트와 기간 검증·설정 탐색은 모두 '백테스트' 단일 분류에 속한다.
    expect(byId.get('POST /api/v1/backtests')).toMatchObject({ group: '백테스트', tradingMode: 'STOCK_DAILY' });
    expect(byId.get('POST /api/v1/intraday/runs')).toMatchObject({ group: '백테스트', tradingMode: 'STOCK_INTRADAY' });
    expect(byId.get('POST /api/v1/crypto/backtests')).toMatchObject({ group: '백테스트', tradingMode: 'CRYPTO' });
    expect(byId.get('GET /api/v1/backtest-validations/:id')).toMatchObject({ group: '백테스트', tradingMode: 'STOCK_DAILY' });
    expect(byId.get('POST /api/v1/backtests/:id/configuration-search/preview')).toMatchObject({ group: '백테스트', tradingMode: 'STOCK_DAILY' });
    expect(byId.get('POST /api/v1/intraday/runs/:id/configuration-search/preview')).toMatchObject({ group: '백테스트', tradingMode: 'STOCK_INTRADAY' });
    expect(byId.get('POST /api/v1/configuration-searches/:id/start')).toMatchObject({ group: '백테스트', tradingMode: 'COMMON' });

    // 주식 운용과 코인 모의투자는 '운용' 분류로 통합된다.
    expect(byId.get('GET /api/v1/trading')).toMatchObject({ group: '운용', tradingMode: 'STOCK_DAILY' });
    expect(byId.get('GET /api/v1/crypto/paper/accounts')).toMatchObject({ group: '운용', tradingMode: 'CRYPTO' });

    // 제거 대상 경로는 OpenAPI 명세에 존재하지 않아야 한다.
    const forbiddenIds = [
      'GET /api/v1/openapi-tokens',
      'POST /api/v1/openapi-tokens',
      'DELETE /api/v1/openapi-tokens/:id',
      'POST /api/v1/auth/login',
      'GET /api/v1/auth/me',
      'GET /api/v1/agents',
      'GET /api/agents/connect',
      'POST /api/v1/backtests/wizards',
      'GET /api/v1/backtests/wizard-draft/:step',
      'GET /api/v1/backtests/groups',
      'POST /api/v1/backtests/list',
      'POST /api/v1/intraday/runs/list',
      'POST /api/v1/crypto/backtests/list',
      'POST /api/v1/backtests/deletion-preview',
      'POST /api/v1/backtests/delete',
      'POST /api/v1/crypto/history/delete',
      'GET /api/v1/backtests/:id/clone-draft',
      'GET /api/v1/backtests/:id/events',
      'GET /api/v1/backtests/history-extras',
      'GET /api/v1/intraday/experiments/summary',
      'GET /api/v1/crypto/experiments/summary',
      'POST /api/v1/jobs/list',
      'GET /api/v1/notifications',
      'POST /api/v1/notifications/list',
      'GET /api/v1/notifications/events',
      'GET /api/v1/symbols/library',
      'GET /api/v1/trading/source/:jobId',
      'PUT /api/v1/trading/account',
      'GET /api/v1/crypto/strategies',
    ];
    for (const id of forbiddenIds) {
      expect(byId.has(id), `${id}는 OpenAPI 명세에서 제외되어야 합니다`).toBe(false);
    }
  });

  it('전략 목록과 파라미터 스키마가 주식 일봉·주식 분봉·코인 3가지 매매방식을 명확히 구분해 반환한다', async ({ ctx, cookie }) => {
    const cookies = { session: cookie };

    // 중복 코인 전용 전략 엔드포인트는 제거되었다.
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/crypto/strategies', cookies })).statusCode).toBe(404);

    // 전체 조회: 3개 매매방식 메타데이터와 모든 전략 반환
    const allRes = await ctx.app.inject({ method: 'GET', url: '/api/v1/strategies', cookies });
    expect(allRes.statusCode, allRes.body).toBe(200);
    const all = allRes.json<StrategyCatalogResponse>();
    expect(all.tradingModes.map((mode) => ({ code: mode.code, backtestEndpoint: mode.backtestEndpoint }))).toEqual([
      { code: 'STOCK_DAILY', backtestEndpoint: '/api/v1/backtests' },
      { code: 'STOCK_INTRADAY', backtestEndpoint: '/api/v1/intraday/runs' },
      { code: 'CRYPTO', backtestEndpoint: '/api/v1/crypto/backtests' },
    ]);

    const daily = all.strategies.filter((s) => s.tradingMode === 'STOCK_DAILY');
    const intraday = all.strategies.filter((s) => s.tradingMode === 'STOCK_INTRADAY');
    const crypto = all.strategies.filter((s) => s.tradingMode === 'CRYPTO');
    expect(daily.length).toBeGreaterThanOrEqual(7);
    expect(intraday.length).toBeGreaterThanOrEqual(4);
    expect(crypto.length).toBeGreaterThanOrEqual(4);
    expect(daily.every((s) => s.backtestEndpoint === '/api/v1/backtests' && s.assetClass === 'STOCK' && s.barInterval === 'DAILY')).toBe(true);
    expect(intraday.every((s) => s.backtestEndpoint === '/api/v1/intraday/runs' && s.assetClass === 'STOCK' && s.barInterval === 'INTRADAY')).toBe(true);
    expect(crypto.every((s) => s.backtestEndpoint === '/api/v1/crypto/backtests' && s.assetClass === 'CRYPTO' && s.barInterval === 'INTRADAY')).toBe(true);

    // 매매방식별 필터 조회
    for (const mode of ['STOCK_DAILY', 'STOCK_INTRADAY', 'CRYPTO'] as const) {
      const filteredRes = await ctx.app.inject({ method: 'GET', url: `/api/v1/strategies?tradingMode=${mode}`, cookies });
      expect(filteredRes.statusCode, filteredRes.body).toBe(200);
      const filtered = filteredRes.json<StrategyCatalogResponse>();
      expect(filtered.strategies.length).toBeGreaterThan(0);
      expect(filtered.strategies.every((s) => s.tradingMode === mode)).toBe(true);
    }

    // 잘못된 매매방식 필터는 400
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/strategies?tradingMode=UNKNOWN_MODE', cookies })).statusCode).toBe(400);

    // 3개 매매방식 전체 전략의 파라미터 스키마 조회 지원
    for (const sample of [
      { id: 'range-breakout', tradingMode: 'STOCK_DAILY', backtestEndpoint: '/api/v1/backtests' },
      { id: 'intraday-vwap-pullback-reclaim', tradingMode: 'STOCK_INTRADAY', backtestEndpoint: '/api/v1/intraday/runs' },
      { id: 'crypto-donchian-breakout', tradingMode: 'CRYPTO', backtestEndpoint: '/api/v1/crypto/backtests' },
    ] as const) {
      const schemaRes = await ctx.app.inject({ method: 'GET', url: `/api/v1/strategies/${sample.id}/schema`, cookies });
      expect(schemaRes.statusCode, schemaRes.body).toBe(200);
      const body = schemaRes.json<StrategyParameterSchemaResponse>();
      expect(body).toMatchObject({
        strategyId: sample.id,
        tradingMode: sample.tradingMode,
        backtestEndpoint: sample.backtestEndpoint,
      });
      expect(body.schema).toMatchObject({ type: 'object', properties: expect.any(Object) });
    }

    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/strategies/unknown-strategy/schema', cookies })).statusCode).toBe(404);
  });
});
