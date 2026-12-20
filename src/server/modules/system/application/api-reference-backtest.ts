import { z } from 'zod';
import type { ApiReferenceMetadata } from './api-reference.js';
import type {
  ApiEndpoint,
  ApiParameter,
  ApiReferenceGroup,
  ApiTradingMode,
} from '../../../../shared/schemas/api-reference.js';
import { periodValidationConfigSchema } from '../../../../shared/schemas/period-validation.js';
import { backtestRequestSchema } from '../../../../shared/schemas/backtest-request.js';
import { backtestRefreshActionSchema } from '../../../../shared/schemas/backtest-refresh.js';
import { preparationInputSchema } from '../../../../shared/schemas/backtest-preparation.js';
import { benchmarkSelectionSchema } from '../../../../shared/schemas/benchmark.js';

const map: Record<string, ApiReferenceMetadata> = {};
const schema = (zod: z.ZodType) => z.toJSONSchema(zod, { io: 'input' }) as Record<string, unknown>;
const body = (description: string, s?: Record<string, unknown>): NonNullable<ApiEndpoint['requestBody']> => ({
  contentType: 'application/json',
  description,
  ...(s ? { schema: s } : {}),
});
const query = (name: string, type: string, description: string): ApiParameter => ({
  name,
  in: 'query',
  type,
  required: false,
  description,
});
const add = (
  method: string,
  path: string,
  title: string,
  result: string,
  options: {
    group?: ApiReferenceGroup;
    tradingMode?: ApiTradingMode;
    input?: NonNullable<ApiEndpoint['requestBody']>;
    params?: ApiParameter[];
    status?: number;
    contentType?: string;
    errors?: number[];
  } = {},
) => {
  const {
    group = '백테스트',
    tradingMode = 'STOCK_DAILY',
    input,
    params,
    status = 200,
    contentType = 'application/json',
    errors = [],
  } = options;
  map[`${method} /api/v1${path}`] = {
    group,
    tradingMode,
    title,
    description: result,
    ...(input ? { requestBody: input } : {}),
    ...(params ? { parameters: params } : {}),
    responses: [
      { status, description: result, ...(status === 204 ? {} : { contentType }) },
      ...errors.map((code) => ({
        status: code,
        description:
          (
            {
              400: '요청 형식 또는 값 오류.',
              404: '해당 기록 없음.',
              409: '현재 상태에서는 처리할 수 없거나 준비가 필요합니다.',
              422: '설정 조합이 유효하지 않습니다.',
              429: '작업 대기 한도 초과.',
              503: '필요한 데이터 공급자를 사용할 수 없습니다.',
              507: '사용 가능한 저장 공간 또는 자원이 부족합니다.',
            } as Record<number, string>
          )[code] ?? '요청 실패.',
      })),
    ],
  };
};

// 주식 일봉 백테스트 실행·조회·관리
add('POST', '/backtests', '[주식 일봉] 백테스트 제출', '준비된 유니버스와 데이터로 일봉 백테스트 job을 생성하고 warnings를 반환합니다.', {
  input: body('주식 일봉 전략, 유니버스, 기간, 자본 및 실행 설정.', schema(backtestRequestSchema)),
  status: 201,
  errors: [400, 409, 422, 429, 503, 507],
});
add('GET', '/backtests', '[주식 일봉] 백테스트 이력', '일봉 백테스트 jobs 배열과 total, deletableCount, selectionCount를 반환합니다. 실험 자식은 최상위 목록에서 제외됩니다.', {
  params: [
    query('limit', 'integer', '1~200, 기본 50.'),
    query('offset', 'integer', '0 이상, 기본 0.'),
    query('strategyId', 'string', '주식 일봉 전략 ID 필터, 1~200자.'),
    query('sort', 'string', 'createdAt, periodEnd, duration, returnPct, cagrPct 중 하나. 기본 createdAt.'),
    query('dir', 'string', 'asc 또는 desc. 기본 desc.'),
  ],
  errors: [400],
});
add('GET', '/backtests/profiles', '[주식 일봉] 비용 프로파일', '일봉 백테스트에 사용할 commissionProfiles와 slippageProfiles 배열을 반환합니다.');
add('GET', '/backtests/:id', '[주식 일봉] 백테스트 상세', '일봉 백테스트의 job, run, metrics, provenancePin과 universeRebalancing을 반환합니다.');
add('GET', '/backtests/:id/warnings', '[주식 일봉] 경고 다운로드', '완료된 일봉 백테스트의 warnings 배열을 JSON 파일로 반환합니다.');
add('POST', '/backtests/:id/cancel', '[주식 일봉] 백테스트 취소', '일봉 백테스트 작업 취소를 요청하고 status를 반환합니다.', { errors: [409] });
add('POST', '/backtests/:id/clone', '[주식 일봉] 백테스트 복제', '원본 일봉 백테스트를 복제해 job과 warnings를 반환합니다.', { status: 201 });
add('POST', '/backtests/:id/clone-configured', '[주식 일봉] 설정 변경 복제', '요청 설정으로 일봉 백테스트를 복제해 job과 warnings를 반환합니다. 원본 준비 결과를 재사용할 수 없으면 미리보기가 필요합니다.', {
  input: body('새 주식 일봉 백테스트 설정.', schema(backtestRequestSchema)),
  status: 201,
  errors: [400, 404, 409, 422, 429, 503, 507],
});
add('DELETE', '/backtests/:id', '[주식 일봉] 백테스트 삭제', '종료된 일봉 결과와 연결된 설정 탐색 실험·기간검증·하위 결과를 함께 삭제합니다. 진행 중인 관련 작업이 있으면 전체 삭제를 거부합니다.', {
  status: 204,
  errors: [404, 409],
});
add('GET', '/backtests/:id/trades', '[주식 일봉] 거래 목록', '일봉 백테스트의 trades 배열과 필터 기준 total을 반환합니다.', {
  params: [
    query('limit', 'integer', '1~500, 기본 100.'),
    query('offset', 'integer', '0 이상, 기본 0.'),
    query('symbol', 'string', '종목 코드 필터.'),
    query('sort', 'string', 'EXIT_TS, ENTRY_TS, QUANTITY, NET_PNL, RETURN_PCT 또는 HOLDING_TIME. 기본 EXIT_TS.'),
    query('dir', 'string', 'ASC 또는 DESC. 기본 ASC.'),
  ],
  errors: [400, 404],
});
add('GET', '/backtests/:id/series', '[주식 일봉] 차트 시계열', '일봉 백테스트의 equity, drawdown, monthly, symbols, totalEquityPoints를 반환합니다.', { errors: [404] });
add('GET', '/backtests/:id/export', '[주식 일봉] 결과 다운로드', '일봉 백테스트 job과 전체 결과 및 benchmarkIds를 JSON 파일로 반환합니다.');
add('GET', '/backtests/:id/lineage', '[주식 일봉] 결과 계보', 'kind, roleLabel, complete와 items 경로를 반환합니다.');

// 주식 일봉 유니버스 준비
add('POST', '/backtests/universe-preview', '[주식 일봉] 유니버스 준비', '준비된 미리보기는 200, 비동기 preparation job은 202로 반환합니다.', {
  input: body(
    'universeRule, period, strategyId, parameters 및 선택적 sourceJobId, completedPreparationJobId.',
    schema(
      preparationInputSchema.extend({
        sourceJobId: z.string().min(1).optional(),
        completedPreparationJobId: z.string().min(1).optional(),
      }),
    ),
  ),
  errors: [400, 409, 422, 503],
});
map['POST /api/v1/backtests/universe-preview']!.responses!.push({
  status: 202,
  description: '준비 중인 job 객체.',
  contentType: 'application/json',
});
add('GET', '/backtests/preparation-jobs/:id', '[주식 일봉] 준비 작업 상세', '유니버스 준비 상태와 진행률을 job으로 반환합니다.');
add('POST', '/backtests/preparation-jobs/:id/cancel', '[주식 일봉] 준비 작업 취소', '유니버스 준비 작업 취소를 요청하고 job을 반환합니다.');

// 주식 일봉 기간 검증
const validationInput = body('HOLDOUT 또는 WALK_FORWARD 기간 검증 설정.', schema(periodValidationConfigSchema));
add('POST', '/backtests/:id/validations/preview', '[주식 일봉] 기간 검증 계획', '일봉 기간 검증의 plan, requiresRefresh, refreshReason을 반환합니다.', { input: validationInput });
add('POST', '/backtests/:id/validations', '[주식 일봉] 기간 검증 시작', '일봉 기간 검증 experiment를 생성합니다.', { input: validationInput, status: 201 });
add('GET', '/backtests/:id/validations', '[주식 일봉] 기간 검증 목록', '원본 일봉 백테스트의 experiments 배열을 반환합니다.');
add('GET', '/backtest-validations/:id', '[주식 일봉] 기간 검증 상세', '일봉 기간 검증 experiment와 시험 결과를 반환합니다.');
add('POST', '/backtest-validations/:id/cancel', '[주식 일봉] 기간 검증 취소', '취소 요청 후 일봉 기간 검증 experiment를 반환합니다.');
add('DELETE', '/backtest-validations/:id', '[주식 일봉] 기간 검증 삭제', '종료된 일봉 기간 검증 실험을 삭제합니다.', { status: 204 });

// 주식 일봉 데이터 갱신 후 재실행
add('POST', '/backtests/:id/refresh-and-run', '[주식 일봉] 데이터 갱신 후 실행', '최신 데이터 준비를 시작하고 완료 후 후속 작업을 실행하는 job을 반환합니다. requestId는 중복 요청을 식별합니다.', {
  input: body('requestId UUID와 action 객체.', schema(z.object({ requestId: z.string().uuid(), action: backtestRefreshActionSchema }))),
  status: 202,
});
add('GET', '/backtests/refresh-jobs/:id', '[주식 일봉] 갱신 작업 조회', '사용자 소유 갱신 job을 반환합니다.');
add('POST', '/backtests/refresh-jobs/:id/cancel', '[주식 일봉] 갱신 작업 취소', '갱신 작업을 취소하고 job을 반환합니다.');
add('POST', '/backtests/refresh-jobs/:id/retry', '[주식 일봉] 갱신 작업 재시도', '기존 설정으로 재시도한 갱신 job을 반환합니다.', { status: 202 });

// 주식 일봉 벤치마크 비교
add('GET', '/backtests/:id/benchmarks', '[주식 일봉] 벤치마크 비교', '완료된 일봉 결과의 benchmarkIds, comparisons, backfill을 반환합니다.', { errors: [404, 409] });
add('GET', '/backtests/:id/similar', '[주식 일봉] 유사 설정 결과 조회', '동일 전략의 최상위(루트) 완료 일봉 백테스트 중 유사 기간·설정 기준 상위 유사 결과(최대 4건, 기간검증·설정 탐색 하위 실행 제외)와 항목별 유사도를 반환합니다.', {
  params: [query('limit', 'integer', '조회 개수 1~4 (기본 4).')],
  errors: [404],
});
add('PATCH', '/backtests/:id/benchmarks', '[주식 일봉] 벤치마크 선택 저장', '일봉 백테스트의 중복 없는 benchmarkIds를 저장하고 선택값을 반환합니다.', {
  input: body('선택할 benchmarkIds. KOSPI, KOSDAQ, SP500, NASDAQCOM, NASDAQ100, DJIA, BTC, ETH 중 중복 없이 최대 8개.', schema(benchmarkSelectionSchema)),
  errors: [400, 404, 409],
});

// 작업 센터 (작업 분류)
add('GET', '/jobs/:id', '작업 상세', '소유한 job을 반환합니다.', { group: '작업', tradingMode: 'COMMON' });
add('POST', '/jobs/:id/cancel', '작업 취소', '대상 작업의 취소를 요청하고 job을 반환합니다.', { group: '작업', tradingMode: 'COMMON' });
add('DELETE', '/jobs', '작업 이력 제거', '종료된 작업 센터 이력을 사용자별로 숨깁니다. all=true는 페이지 상한 없이 필터에 맞는 전체 종료 이력에 적용합니다. 활성 작업과 원본 결과는 유지되며 반복 요청도 허용합니다.', {
  group: '작업',
  tradingMode: 'COMMON',
  input: body(
    'ids: 1~100개의 작업 센터 ID. 또는 all: true와 status(기본 all), excludeIds(최대 10000개, 기본 빈 배열).',
    schema(
      z.union([
        z.object({ ids: z.array(z.string().min(1).max(200)).min(1).max(100) }),
        z
          .object({
            all: z.literal(true),
            status: z.enum(['all', 'active', 'finished', 'error']).default('all'),
            excludeIds: z.array(z.string().min(1).max(200)).max(10000).default([]),
          })
          .strict(),
      ]),
    ),
  ),
  status: 204,
  errors: [400, 404, 409],
});

export const backtestApiMetadata = map;
