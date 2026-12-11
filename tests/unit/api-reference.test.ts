import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  buildApiReference,
  inspectApiReferenceCoverage,
  installApiReference,
} from '../../src/server/modules/system/application/api-reference.js';

describe('API reference route collection', () => {
  it('공개 화이트리스트 경로만 명세에 포함하고 내부·미등록 경로는 제외하며 정합성 오류를 검출한다', async () => {
    const app = Fastify();
    const store = installApiReference(app);
    const sessionOrToken = Object.assign(async () => {}, { apiAuthentication: 'SESSION_OR_TOKEN' as const });
    const sessionOnly = Object.assign(async () => {}, { apiAuthentication: 'SESSION' as const });

    await app.register(async (api) => {
      api.get('/health/live', async () => ({ status: 'ok' }));
      api.get('/backtests/:id', { preHandler: sessionOrToken }, async () => ({}));
      api.get('/openapi-tokens', { preHandler: sessionOnly }, async () => ({}));
      api.get('/undocumented-public', { preHandler: sessionOrToken }, async () => ({}));
      api.get('/strategies', { preHandler: sessionOnly }, async () => ({}));
    }, { prefix: '/api/v1' });
    await app.ready();

    const routes = buildApiReference(store).endpoints;
    expect(routes.map((route) => route.id)).toEqual([
      'GET /api/v1/strategies',
      'GET /api/v1/backtests/:id',
      'GET /api/v1/health/live',
    ]);
    expect(routes.find((route) => route.path === '/api/v1/health/live')?.authentication).toBe('PUBLIC');
    expect(routes.find((route) => route.path === '/api/v1/backtests/:id')).toMatchObject({
      group: '백테스트',
      tradingMode: 'STOCK_DAILY',
      parameters: [{ name: 'id', in: 'path', required: true }],
    });
    expect(routes.some((route) => route.method === 'HEAD')).toBe(false);
    expect(routes.some((route) => route.path === '/api/v1/openapi-tokens')).toBe(false);
    expect(routes.some((route) => route.path === '/api/v1/undocumented-public')).toBe(false);

    const coverage = inspectApiReferenceCoverage(store);
    expect(coverage.undocumentedPublicRoutes).toEqual(['GET /api/v1/undocumented-public']);
    expect(coverage.leakedNonPublicRoutes).toEqual(['GET /api/v1/strategies']);
    expect(coverage.excludedRoutes).toContainEqual({ id: 'GET /api/v1/openapi-tokens', auth: 'SESSION' });
    await app.close();
  });
});
