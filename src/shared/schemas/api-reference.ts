export const API_REFERENCE_GROUPS = [
  '전략',
  '백테스트',
  '시장·종목 데이터',
  '운용',
  '작업',
  '시스템',
] as const;

export type ApiReferenceGroup = (typeof API_REFERENCE_GROUPS)[number];

export type ApiTradingMode = 'STOCK_DAILY' | 'STOCK_INTRADAY' | 'CRYPTO' | 'COMMON';

export interface ApiParameter {
  name: string;
  in: 'path' | 'query' | 'header';
  type: string;
  required: boolean;
  description: string;
  example?: unknown;
}
export interface ApiEndpoint {
  id: string;
  method: string;
  path: string;
  group: string;
  tradingMode?: ApiTradingMode;
  title: string;
  description: string;
  authentication: 'PUBLIC' | 'SESSION' | 'SESSION_OR_TOKEN' | 'AGENT_TOKEN' | 'INSTALLATION_GRANT';
  parameters: ApiParameter[];
  requestBody?: { contentType: string; schema?: Record<string, unknown>; example?: unknown; description: string };
  responses: Array<{ status: number | string; description: string; contentType?: string; schema?: Record<string, unknown>; example?: unknown }>;
}
export interface ApiReference {
  version: '1';
  generatedAtMs: number;
  basePath: '/api/v1';
  authentication: { description: string; bearerExample: string; tokenManagement: string };
  endpoints: ApiEndpoint[];
}
