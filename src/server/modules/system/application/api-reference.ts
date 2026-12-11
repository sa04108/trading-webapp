import type { FastifyInstance, RouteOptions } from 'fastify';
import { backtestApiMetadata } from './api-reference-backtest.js';
import { marketApiMetadata } from './api-reference-market.js';
import { systemApiMetadata } from './api-reference-system.js';
import { searchApiMetadata } from './api-reference-search.js';
import {
  API_REFERENCE_GROUPS,
  type ApiEndpoint,
  type ApiReference,
  type ApiReferenceGroup,
  type ApiTradingMode,
} from '../../../../shared/schemas/api-reference.js';

export type ApiReferenceMetadata =
  Pick<ApiEndpoint, 'title' | 'description'> &
  { group: ApiReferenceGroup } &
  Partial<Pick<ApiEndpoint, 'tradingMode' | 'authentication' | 'requestBody' | 'responses' | 'parameters'>>;

/** 공개 OpenAPI 명세에 등재되는 화이트리스트 메타데이터. 내부 BFF·세션 전용·에이전트 경로는 포함하지 않는다. */
const known: Record<string, ApiReferenceMetadata> = {
  ...backtestApiMetadata,
  ...marketApiMetadata,
  ...systemApiMetadata,
  ...searchApiMetadata,
};

const groupOrder = new Map<string, number>(API_REFERENCE_GROUPS.map((name, index) => [name, index]));
const modeOrder: Record<ApiTradingMode, number> = {
  COMMON: 0,
  STOCK_DAILY: 1,
  STOCK_INTRADAY: 2,
  CRYPTO: 3,
};

export interface ApiReferenceStore {
  readonly routes: Map<string, RouteOptions>;
}

const stores = new WeakMap<FastifyInstance, ApiReferenceStore>();

export function getApiReferenceStore(app: FastifyInstance): ApiReferenceStore | undefined {
  return stores.get(app);
}

export function installApiReference(app: FastifyInstance): ApiReferenceStore {
  const store: ApiReferenceStore = { routes: new Map() };
  stores.set(app, store);
  app.addHook('onRoute', (route) => {
    const path = route.url;
    if (!path.startsWith('/api/v1/') && !path.startsWith('/api/agents/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      store.routes.set(`${method} ${path}`, route);
    }
  });
  return store;
}

function detectRouteAuth(route: RouteOptions): 'SESSION' | 'SESSION_OR_TOKEN' | 'NONE' {
  const handlers = Array.isArray(route.preHandler)
    ? route.preHandler
    : route.preHandler
      ? [route.preHandler]
      : [];
  for (const handler of handlers) {
    if (typeof handler === 'function' && 'apiAuthentication' in handler) {
      const value = (handler as { apiAuthentication?: unknown }).apiAuthentication;
      if (value === 'SESSION' || value === 'SESSION_OR_TOKEN') return value;
    }
  }
  return 'NONE';
}

export interface ApiReferenceCoverage {
  readonly unregisteredMetadata: string[];
  readonly undocumentedPublicRoutes: string[];
  readonly leakedNonPublicRoutes: string[];
  readonly excludedRoutes: Array<{ id: string; auth: 'SESSION' | 'SESSION_OR_TOKEN' | 'NONE' }>;
}

/** 실제 등록된 Fastify 라우트와 OpenAPI 화이트리스트·인증 설정의 정합성을 점검한다. */
export function inspectApiReferenceCoverage(store: ApiReferenceStore): ApiReferenceCoverage {
  const unregisteredMetadata = Object.keys(known).filter((key) => !store.routes.has(key)).sort();
  const undocumentedPublicRoutes: string[] = [];
  const leakedNonPublicRoutes: string[] = [];
  const excludedRoutes: Array<{ id: string; auth: 'SESSION' | 'SESSION_OR_TOKEN' | 'NONE' }> = [];

  for (const key of [...store.routes.keys()].sort()) {
    const route = store.routes.get(key)!;
    const auth = detectRouteAuth(route);
    const metadata = known[key];
    if (!metadata) {
      excludedRoutes.push({ id: key, auth });
      if (auth === 'SESSION_OR_TOKEN') undocumentedPublicRoutes.push(key);
      continue;
    }
    const expected = metadata.authentication ?? 'SESSION_OR_TOKEN';
    if (expected === 'PUBLIC') {
      if (auth !== 'NONE') leakedNonPublicRoutes.push(key);
    } else if (auth !== 'SESSION_OR_TOKEN') {
      leakedNonPublicRoutes.push(key);
    }
  }

  return { unregisteredMetadata, undocumentedPublicRoutes, leakedNonPublicRoutes, excludedRoutes };
}

function compareEndpoints(a: ApiEndpoint, b: ApiEndpoint): number {
  const groupDiff = (groupOrder.get(a.group) ?? 99) - (groupOrder.get(b.group) ?? 99);
  if (groupDiff !== 0) return groupDiff;
  const modeDiff = (a.tradingMode ? modeOrder[a.tradingMode] : 99) - (b.tradingMode ? modeOrder[b.tradingMode] : 99);
  if (modeDiff !== 0) return modeDiff;
  const pathDiff = a.path.localeCompare(b.path);
  if (pathDiff !== 0) return pathDiff;
  return a.method.localeCompare(b.method);
}

export function buildApiReference(store: ApiReferenceStore): ApiReference {
  const endpoints = [...store.routes.keys()]
    .filter((key) => key in known)
    .map((key) => {
      const space = key.indexOf(' ');
      const method = key.slice(0, space);
      const path = key.slice(space + 1);
      const metadata = known[key]!;
      const authentication = metadata.authentication ?? 'SESSION_OR_TOKEN';
      const pathParameters: ApiEndpoint['parameters'] = [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => ({
        name: match[1]!,
        in: 'path',
        type: 'string',
        required: true,
        description: `${match[1]} 경로 식별자`,
      }));
      const responses: ApiEndpoint['responses'] = [...(metadata.responses ?? [])];
      if (authentication !== 'PUBLIC' && !responses.some((response) => response.status === 401)) {
        responses.push({ status: 401, description: '유효한 인증이 필요합니다.' });
      }
      if (
        authentication === 'SESSION_OR_TOKEN' &&
        !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
        !responses.some((response) => response.status === 403)
      ) {
        responses.push({ status: 403, description: '조회 전용 토큰으로 변경할 수 없습니다.' });
      }
      return {
        id: key,
        method,
        path,
        group: metadata.group,
        ...(metadata.tradingMode ? { tradingMode: metadata.tradingMode } : {}),
        title: metadata.title,
        description: metadata.description,
        authentication,
        parameters: [
          ...pathParameters.filter((p) => !metadata.parameters?.some((m) => m.in === p.in && m.name === p.name)),
          ...(metadata.parameters ?? []),
        ],
        ...(metadata.requestBody ? { requestBody: metadata.requestBody } : {}),
        responses,
      } satisfies ApiEndpoint;
    })
    .sort(compareEndpoints);

  return {
    version: '1',
    generatedAtMs: Date.now(),
    basePath: '/api/v1',
    authentication: {
      description: '외부 OpenAPI 호출은 설정 화면에서 발급한 OpenAPI Bearer 토큰(또는 로그인 세션)으로 인증합니다.',
      bearerExample: 'Authorization: Bearer <API_TOKEN>',
      tokenManagement:
        'OpenAPI 토큰 발급·폐기는 웹 브라우저 설정 화면에서만 수행합니다. 기본 기한은 365일이며 READ_ONLY는 조회만, READ_WRITE는 공개 업무 API의 실행·변경까지 허용합니다. 웹 화면 전용 내부 경로와 토큰·에이전트 관리는 브라우저 세션 전용이며 OpenAPI에 포함되지 않습니다.',
    },
    endpoints,
  };
}
