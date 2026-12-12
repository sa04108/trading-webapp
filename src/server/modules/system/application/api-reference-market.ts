import {
  cryptoBacktestRequestSchema,
  cryptoPaperActiveSchema,
  cryptoPaperCreateSchema,
  cryptoPaperTitleSchema,
  cryptoPaperUpdateSchema,
  cryptoPaperVersionSchema,
} from '../../../../shared/crypto.js';
import { z } from 'zod';
import type { ApiReferenceMetadata } from './api-reference.js';
import type {
  ApiEndpoint,
  ApiParameter,
  ApiReferenceGroup,
  ApiTradingMode,
} from '../../../../shared/schemas/api-reference.js';
import { intradayCollectSchema, intradayRequestSchema } from '../../../../shared/schemas/intraday.js';
import { periodValidationConfigSchema } from '../../../../shared/schemas/period-validation.js';
import {
  intradayTradingPresetSchema,
  intradayTradingUpdateSchema,
  tradingPresetCreateSchema,
  tradingPresetTitleSchema,
  tradingRevisionSchema,
  tradingWriteSchema,
} from '../../../../shared/schemas/trading.js';
import {
  symbolMasterUniverseDtoSchema,
  symbolMasterCoverageDtoSchema,
  symbolMasterEventDtoSchema,
} from '../../../../shared/schemas/symbol-master.js';
import { benchmarkIdSchema, benchmarkSelectionSchema } from '../../../../shared/schemas/benchmark.js';
import {
  strategyCatalogResponseSchema,
  strategyParameterSchemaResponseSchema,
} from '../../../../shared/schemas/strategy-catalog.js';

const map: Record<string, ApiReferenceMetadata> = {};
const schema = (value: z.ZodType) => z.toJSONSchema(value, { io: 'input' }) as Record<string, unknown>;
const body = (description: string, value: z.ZodType): NonNullable<ApiEndpoint['requestBody']> => ({
  contentType: 'application/json',
  description,
  schema: schema(value),
});
const query = (name: string, type: string, description: string, required = false): ApiParameter => ({
  name,
  in: 'query',
  type,
  description,
  required,
});
const add = (
  group: ApiReferenceGroup,
  tradingMode: ApiTradingMode,
  method: string,
  path: string,
  title: string,
  description: string,
  options: {
    input?: NonNullable<ApiEndpoint['requestBody']>;
    params?: ApiParameter[];
    status?: number;
    errors?: number[];
    responseSchema?: z.ZodType;
  } = {},
) => {
  const { input, params, status = 200, errors = [400, 404], responseSchema } = options;
  map[`${method} /api/v1${path}`] = {
    group,
    tradingMode,
    title,
    description,
    ...(input ? { requestBody: input } : {}),
    ...(params ? { parameters: params } : {}),
    responses: [
      {
        status,
        description,
        ...(status === 204
          ? {}
          : {
              contentType: 'application/json',
              ...(responseSchema ? { schema: schema(responseSchema) } : {}),
            }),
      },
      ...errors.map((code) => ({
        status: code,
        description:
          (
            {
              400: '요청 값 또는 형식 오류.',
              404: '대상 기록을 찾을 수 없습니다.',
              409: '현재 상태 또는 버전에서 처리할 수 없습니다.',
              429: '요청 또는 실행 한도 초과.',
              502: '외부 시장 데이터 공급자 응답 오류.',
              503: '필요한 공급자 설정이 없습니다.',
            } as Record<number, string>
          )[code] ?? '요청 실패.',
      })),
    ],
  };
};

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateQuery = (name: string) => query(name, 'string', 'YYYY-MM-DD 날짜.', true);

// 전략 (주식 일봉·주식 분봉·코인 통합 카탈로그)
add(
  '전략',
  'COMMON',
  'GET',
  '/strategies',
  '전체 전략 목록',
  '주식 일봉(STOCK_DAILY), 주식 분봉(STOCK_INTRADAY), 코인(CRYPTO) 3개 매매방식 정보(tradingModes)와 각 전략의 소속 분류·백테스트 엔드포인트를 포함한 strategies 배열을 반환합니다.',
  {
    params: [
      query(
        'tradingMode',
        'STOCK_DAILY | STOCK_INTRADAY | CRYPTO',
        '지정하면 해당 매매방식 전략만 필터링해 반환합니다. 생략하면 3개 매매방식 전체를 반환합니다.',
      ),
    ],
    errors: [400],
    responseSchema: strategyCatalogResponseSchema,
  },
);
add(
  '전략',
  'COMMON',
  'GET',
  '/strategies/:strategyId/schema',
  '전략 파라미터 스키마',
  '주식 일봉·주식 분봉·코인 전체 전략 중 선택한 전략의 소속 매매방식(tradingMode), 백테스트 엔드포인트(backtestEndpoint)와 파라미터 JSON Schema를 반환합니다.',
  {
    errors: [404],
    responseSchema: strategyParameterSchemaResponseSchema,
  },
);

// 시장·종목 데이터
add('시장·종목 데이터', 'COMMON', 'GET', '/market-data/risk-free-rate', '무위험 금리 상태', 'configured, syncing, series, coveredFrom, coveredTo, changeCount, historyVersion, lastAttemptAtMs 및 error를 반환합니다.', { errors: [] });
add('시장·종목 데이터', 'COMMON', 'POST', '/market-data/risk-free-rate/sync', '무위험 금리 동기화', '동기화를 비동기로 시작하고 현재 상태를 반환합니다.', { status: 202, errors: [503] });
add('시장·종목 데이터', 'COMMON', 'GET', '/markets', '지원 시장', '지원 시장의 markets 배열을 반환합니다.', { errors: [] });
add('시장·종목 데이터', 'STOCK_DAILY', 'GET', '/symbols/info', '종목 정보', '코드별 종목 이름을 stocks 배열로 반환합니다. 정보 소스가 없으면 빈 배열입니다.', {
  params: [query('symbols', 'string', '쉼표로 구분한 종목 코드 1~1000개.', true)],
  errors: [400],
});
add('시장·종목 데이터', 'STOCK_DAILY', 'GET', '/symbol-master/universe', '기준일 종목 유니버스', 'date, covered 및 symbols를 반환합니다. 미수집이면 covered=false와 빈 배열입니다.', {
  params: [dateQuery('date')],
  errors: [400],
  responseSchema: symbolMasterUniverseDtoSchema,
});
add('시장·종목 데이터', 'STOCK_DAILY', 'GET', '/symbol-master/coverage', '종목 마스터 보유 범위', 'ranges, tradingDates, lastSyncedAtMs와 backfill 상태를 반환합니다.', {
  errors: [],
  responseSchema: symbolMasterCoverageDtoSchema,
});
add('시장·종목 데이터', 'STOCK_DAILY', 'GET', '/symbol-master/events', '종목 마스터 변경 이력', '기간 내 변경 events를 최신순 최대 500개 반환합니다.', {
  params: [dateQuery('from'), dateQuery('to')],
  errors: [400],
  responseSchema: z.object({ events: z.array(symbolMasterEventDtoSchema) }),
});
const benchmarkParams = [query('benchmarkId', 'string', '지원하는 벤치마크 ID.', true), dateQuery('from'), dateQuery('to')];
add('시장·종목 데이터', 'COMMON', 'GET', '/benchmarks', '벤치마크 데이터 상태', 'benchmarkId, points, covered 및 backfill 상태를 반환합니다.', { params: benchmarkParams, errors: [400] });
add('시장·종목 데이터', 'COMMON', 'POST', '/benchmarks/backfill', '벤치마크 기간 수집', '벤치마크 기간 수집을 시작하고 backfill 상태를 반환합니다.', {
  input: body('benchmarkId와 from/to 날짜.', z.object({ benchmarkId: benchmarkIdSchema, from: date, to: date })),
  status: 202,
  errors: [400],
});
add('시장·종목 데이터', 'STOCK_INTRADAY', 'GET', '/intraday/data', '[주식 분봉] 데이터 현황', 'configured, retentionDays, quoteScope, 저장된 symbols와 사용자별 collections를 반환합니다.');
add('시장·종목 데이터', 'STOCK_INTRADAY', 'GET', '/intraday/symbols', '[주식 분봉] 종목 검색', '검색어에 일치하는 symbols를 반환합니다.', {
  params: [query('q', 'string', '종목 코드 또는 이름 검색어 1~50자.', true)],
  errors: [400],
});
add('시장·종목 데이터', 'STOCK_INTRADAY', 'GET', '/intraday/chart', '[주식 분봉] 차트 시세', 'symbol, timeframe, bars, revision, gaps, totalBars 및 truncated를 반환합니다.', {
  params: [
    query('symbol', 'string', '6자리 종목 코드.', true),
    dateQuery('from'),
    dateQuery('to'),
    query('timeframe', 'string', '1m, 5m, 10m, 15m, 30m, 1h, 1d, 1w 또는 1mo.', true),
  ],
});
add('시장·종목 데이터', 'STOCK_INTRADAY', 'POST', '/intraday/collections', '[주식 분봉] 데이터 수집 시작', '요청 종목과 기간의 분봉 수집 작업을 시작하고 작업 상태를 반환합니다.', {
  input: body('종목과 수집 기간.', intradayCollectSchema),
  status: 202,
  errors: [400, 429],
});
add('시장·종목 데이터', 'STOCK_INTRADAY', 'DELETE', '/intraday/collections/:id', '[주식 분봉] 데이터 수집 취소', '사용자 소유 분봉 수집 작업을 취소하고 상태를 반환합니다.');
add('시장·종목 데이터', 'CRYPTO', 'GET', '/crypto/markets', '[코인] 업비트 원화 마켓', '현재 상장된 업비트 원화 마켓의 코드, 한글/영문 이름, 투자유의종목 여부를 반환합니다.', { errors: [502] });

// 백테스트 — 주식 분봉
const validation = body('HOLDOUT 또는 WALK_FORWARD 기간 설정과 선택적 최적화.', periodValidationConfigSchema);
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs', '[주식 분봉] 백테스트 이력', '사용자 소유 분봉 runs와 total, deletableCount, selectionCount를 반환합니다. CAGR 정렬은 지원하지 않습니다.', {
  params: [
    query('limit', 'integer', '페이지 크기 1~200 (기본 100).'),
    query('offset', 'integer', '첫 항목 오프셋 (기본 0).'),
    query('strategyId', 'string', '주식 분봉 전략 ID 필터.'),
    query('sort', 'string', 'createdAt, periodEnd, duration 또는 returnPct (기본 createdAt).'),
    query('dir', 'string', 'asc 또는 desc (기본 desc).'),
  ],
  errors: [400],
});
add('백테스트', 'STOCK_INTRADAY', 'POST', '/intraday/runs', '[주식 분봉] 백테스트 제출', '주식 분봉 백테스트를 대기열에 등록하고 실행 상태를 반환합니다.', {
  input: body('주식 분봉 전략, 종목, 기간과 실행 설정.', intradayRequestSchema),
  status: 202,
  errors: [400, 429],
});
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs/:id', '[주식 분봉] 백테스트 상세', '사용자 소유 분봉 실행의 요청, 상태 및 완료 결과를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'DELETE', '/intraday/runs/:id', '[주식 분봉] 백테스트 취소', '분봉 백테스트 실행 취소를 요청하고 실행 상태를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'DELETE', '/intraday/history/:id', '[주식 분봉] 백테스트 삭제', '종료된 사용자 소유 분봉 실행과 연결된 설정 탐색 실험·기간검증·하위 결과를 함께 삭제합니다. 실행 또는 정리 중인 작업이 있으면 전체 삭제를 거부합니다.', {
  status: 204,
  errors: [400, 404, 409],
});
add('백테스트', 'STOCK_INTRADAY', 'POST', '/intraday/runs/:id/clone', '[주식 분봉] 백테스트 복제', '종료된 분봉 실행의 요청으로 새 분봉 실행을 제출합니다.', { status: 202, errors: [400, 404, 429] });
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs/:id/export', '[주식 분봉] 결과 다운로드', '완료된 분봉 실행 전체를 JSON 파일로 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs/:id/benchmarks', '[주식 분봉] 벤치마크 비교', '완료된 분봉 결과의 benchmarkIds, comparisons, backfill을 반환합니다.', { errors: [404, 409] });
add('백테스트', 'STOCK_INTRADAY', 'PATCH', '/intraday/runs/:id/benchmarks', '[주식 분봉] 벤치마크 선택 저장', '분봉 백테스트의 중복 없는 benchmarkIds를 저장하고 선택값을 반환합니다.', {
  input: body('선택할 benchmarkIds. KOSPI, KOSDAQ, SP500, NASDAQCOM, NASDAQ100, DJIA, BTC, ETH 중 중복 없이 최대 8개.', benchmarkSelectionSchema),
  errors: [400, 404, 409],
});
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs/:id/lineage', '[주식 분봉] 결과 계보', 'kind, roleLabel, complete 및 items로 상위 결과 경로를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'POST', '/intraday/runs/:id/validations/preview', '[주식 분봉] 기간 검증 계획', '설정으로 분할 구간 및 실행량 plan을 반환합니다.', { input: validation });
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/runs/:id/validations', '[주식 분봉] 기간 검증 목록', '원본 분봉 실행의 experiments 배열을 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'POST', '/intraday/runs/:id/validations', '[주식 분봉] 기간 검증 시작', '분봉 기간 검증 experiment를 저장하고 실행합니다.', {
  input: validation,
  status: 201,
  errors: [400, 404, 409, 429],
});
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/validations/:id', '[주식 분봉] 기간 검증 상세', '사용자 소유 분봉 기간 검증 experiment, 구간과 시험 결과를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'GET', '/intraday/validations/:id/trials/:trialId/daily', '[주식 분봉] 검증 일별 보고서', '분봉 검증 시험의 일별 결과 report를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'POST', '/intraday/validations/:id/cancel', '[주식 분봉] 기간 검증 취소', '분봉 검증과 하위 실행의 취소를 요청하고 experiment를 반환합니다.');
add('백테스트', 'STOCK_INTRADAY', 'DELETE', '/intraday/validations/:id', '[주식 분봉] 기간 검증 삭제', '종료된 분봉 검증 실험을 삭제합니다.', { status: 204, errors: [400, 404, 409] });

// 백테스트 — 코인
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests', '[코인] 백테스트 이력', '사용자 소유의 코인 백테스트 실행 목록과 total, deletableCount, selectionCount를 반환합니다.', {
  params: [
    query('strategyId', 'string', '코인 전략 ID 필터.'),
    query('sort', 'string', '정렬 기준: createdAt, periodEnd, duration, returnPct (기본 createdAt).'),
    query('dir', 'string', '정렬 방향: asc, desc (기본 desc).'),
    query('limit', 'integer', '페이지 크기 1~100 (기본 30).'),
    query('offset', 'integer', '오프셋 (기본 0).'),
  ],
  errors: [400],
});
add('백테스트', 'CRYPTO', 'POST', '/crypto/backtests', '[코인] 백테스트 제출', '업비트 확정 캔들을 수집하고 격리 워커에서 코인 백테스트를 실행합니다.', {
  input: body('코인 전략, 마켓, 타임프레임, 기간, 파라미터 및 체결 설정.', cryptoBacktestRequestSchema),
  status: 202,
  errors: [400],
});
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests/:id', '[코인] 백테스트 상세', '수집·실행 상태, 성과 지표, 자산 곡선, 거래 내역 및 재현 정보를 반환합니다.');
add('백테스트', 'CRYPTO', 'POST', '/crypto/backtests/:id/clone', '[코인] 백테스트 복제', '종료된 코인 백테스트의 요청 설정을 그대로 복제해 새 실행을 제출합니다.', { status: 202, errors: [404, 409] });
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests/:id/export', '[코인] 결과 다운로드', '완료된 코인 백테스트 전체를 JSON 파일로 반환합니다.', { errors: [404, 409] });
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests/:id/benchmarks', '[코인] 벤치마크 비교', '완료된 코인 결과의 benchmarkIds, comparisons, backfill을 반환합니다.', { errors: [404, 409] });
add('백테스트', 'CRYPTO', 'PATCH', '/crypto/backtests/:id/benchmarks', '[코인] 벤치마크 선택 저장', '코인 백테스트의 중복 없는 benchmarkIds를 저장하고 선택값을 반환합니다.', {
  input: body('선택할 benchmarkIds. KOSPI, KOSDAQ, SP500, NASDAQCOM, NASDAQ100, DJIA, BTC, ETH 중 중복 없이 최대 8개.', benchmarkSelectionSchema),
  errors: [400, 404, 409],
});
add('백테스트', 'CRYPTO', 'DELETE', '/crypto/backtests/:id', '[코인] 백테스트 취소', '진행 중인 코인 백테스트를 취소합니다.', { status: 204, errors: [404, 409] });
add('백테스트', 'CRYPTO', 'DELETE', '/crypto/history/:id', '[코인] 백테스트 삭제', '종료된 코인 백테스트 기록을 삭제합니다.', { status: 204, errors: [404, 409] });
add('백테스트', 'CRYPTO', 'POST', '/crypto/backtests/:id/validations/preview', '[코인] 기간 검증 계획', '홀드아웃·워크포워드 설정으로 분할 구간 및 실행량 plan을 반환합니다.', { input: validation });
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests/:id/validations', '[코인] 기간 검증 목록', '원본 코인 백테스트의 experiments 배열을 반환합니다.');
add('백테스트', 'CRYPTO', 'POST', '/crypto/backtests/:id/validations', '[코인] 기간 검증 시작', '코인 기간 검증 experiment를 저장하고 실행합니다.', {
  input: validation,
  status: 201,
  errors: [400, 404, 409, 429],
});
add('백테스트', 'CRYPTO', 'GET', '/crypto/validations/:id', '[코인] 기간 검증 상세', '사용자 소유 코인 기간 검증 experiment, 구간과 시험 결과를 반환합니다.');
add('백테스트', 'CRYPTO', 'POST', '/crypto/validations/:id/cancel', '[코인] 기간 검증 취소', '코인 기간 검증과 하위 실행의 취소를 요청하고 experiment를 반환합니다.');
add('백테스트', 'CRYPTO', 'DELETE', '/crypto/validations/:id', '[코인] 기간 검증 삭제', '종료된 코인 기간 검증 실험과 하위 실행을 삭제합니다.', { status: 204, errors: [404, 409] });
add('백테스트', 'CRYPTO', 'GET', '/crypto/backtests/:id/lineage', '[코인] 결과 계보', 'kind, roleLabel, complete 및 items로 상위 결과 경로를 반환합니다.');

// 운용 — 주식 모의·실전 운용 및 코인 모의투자 통합
const revision = body('현재 expectedRevision을 지정합니다.', tradingRevisionSchema);
const activation = body('expectedRevision과 acknowledged=true를 지정합니다.', tradingRevisionSchema.extend({ acknowledged: z.literal(true) }));
const presetScope = [query('presetId', 'string', '모의투자 목록에서 받은 ID. 생략하면 기존 기본 계좌를 사용합니다.')];
add('운용', 'STOCK_DAILY', 'GET', '/trading/presets', '[주식] 모의투자 목록', 'presets는 활성·꺼짐·문제 순서, 같은 상태에서는 생성 시각순입니다. 제거된 전략은 목록에 표시되지 않으며 계좌와 거래 이력은 보존됩니다.');
add('운용', 'STOCK_INTRADAY', 'POST', '/trading/intraday-presets', '[주식 분봉] 모의투자 생성', '완료된 분봉 백테스트 ID 또는 직접 입력한 분봉 전략·종목·체결 설정으로 독립된 비활성 모의계좌를 만듭니다.', {
  input: body('원본 분봉 백테스트 ID 또는 직접 분봉 설정과 재시도 UUID, 선택적 이름·초기 모의자금.', intradayTradingPresetSchema),
  status: 201,
  errors: [400, 404, 409, 422],
});
add('운용', 'STOCK_INTRADAY', 'PUT', '/trading/intraday-preset', '[주식 분봉] 모의투자 설정 변경', 'OFF 상태 분봉 모의투자의 파라미터·체결 조건을 수정합니다. 보유 포지션이 없으면 전략·종목·봉 주기 변경, 첫 체결 전이면 초기 모의자금 변경도 허용합니다.', {
  params: presetScope,
  input: body('수정할 분봉 설정, expectedRevision, 선택적 이름과 초기 모의자금.', intradayTradingUpdateSchema),
  errors: [400, 404, 409, 422],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/presets', '[주식 일봉] 모의투자 생성', '독립된 모의계좌와 비활성 전략을 생성하고 id와 snapshot을 반환합니다. title을 생략하면 전략 이름을 표시합니다.', {
  input: body('전략 설정, 선택적 초기 모의자금, expectedRevision=0, 재시도 시 유지할 UUID requestId.', tradingPresetCreateSchema),
  status: 201,
  errors: [400, 409, 422],
});
add('운용', 'STOCK_DAILY', 'GET', '/trading', '[주식] 운용 상태', 'revision, deployment, broker, account, performance, positions, orders, 최근 10건 events, eventCounts 및 blockers를 반환합니다. dataPreparation은 현재 설정의 데이터 준비 상태(RUNNING/READY/FAILED)와 message이며 작업이 없으면 null입니다.', { params: presetScope });
add('운용', 'STOCK_DAILY', 'GET', '/trading/events', '[주식] 운용 이벤트 이력', '커서(id DESC) 기반으로 이벤트를 페이지 단위 반환합니다. severity(INFO,WARNING,ERROR 콤마 구분) 필터와 심각도별 전체 건수(counts)를 함께 제공합니다.', {
  params: [
    ...presetScope,
    { name: 'cursor', in: 'query', type: 'integer', required: false, description: '이전 페이지 마지막 이벤트 id. 지정 시 이보다 작은 id만 조회합니다.' },
    { name: 'limit', in: 'query', type: 'integer', required: false, description: '페이지당 최대 건수 (1~100, 기본 20).' },
    { name: 'severity', in: 'query', type: 'string', required: false, description: '심각도 필터 (INFO, WARNING, ERROR 단일 또는 콤마 구분).' },
  ],
  errors: [400, 404],
});
add('운용', 'STOCK_DAILY', 'GET', '/trading/quotes/:symbol', '[주식] 운용 종목 현재 시세', '종목의 symbol, price, timestampMs를 반환합니다. 유효한 시세를 조회할 수 없으면 QUOTE_UNAVAILABLE 오류를 반환합니다.', {
  params: [{ name: 'symbol', in: 'path', type: 'string', required: true, description: '영문 또는 숫자 6자리 종목 코드.' }],
  errors: [400, 503],
});
add('운용', 'STOCK_DAILY', 'GET', '/trading/strategies', '[주식] 실전 운용 전략 버전', '사용 가능한 전략 아티팩트의 strategies 배열을 반환합니다.');
add('운용', 'STOCK_DAILY', 'PATCH', '/trading/title', '[주식] 모의투자 이름 변경', '선택한 모의투자의 표시 이름을 바꿉니다. 빈 이름은 전략 이름으로 표시합니다.', {
  params: presetScope,
  input: body('전략 ID, 개정 번호, 이전 이름과 새 이름.', tradingPresetTitleSchema),
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/strategy', '[주식] 운용 전략 등록', '선택한 계좌에 전략을 비활성 상태로 등록하고 변경된 상태를 반환합니다.', {
  params: presetScope,
  input: body('전략 및 위험 설정과 expectedRevision.', tradingWriteSchema),
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'PUT', '/trading/strategy', '[주식] 운용 전략 변경', '비활성 운용 전략 설정을 수정하고 변경된 상태를 반환합니다.', {
  params: presetScope,
  input: body('전략 및 위험 설정과 expectedRevision.', tradingWriteSchema),
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'DELETE', '/trading/strategy', '[주식] 운용 전략 제거', '현재 수정 버전을 확인하고 비활성 전략을 제거합니다.', {
  params: presetScope,
  input: revision,
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/version', '[주식] 운용 전략 버전 변경', '아티팩트 해시와 파라미터를 설정하고 변경된 상태를 반환합니다.', {
  params: presetScope,
  input: body('expectedRevision, 64자리 artifactHash 및 parameters 객체.', tradingRevisionSchema.extend({ artifactHash: z.string().regex(/^[a-f0-9]{64}$/), parameters: z.record(z.string(), z.unknown()) })),
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/activate', '[주식] 운용 활성화', '명시적 확인과 현재 수정 버전으로 운용을 활성화합니다. 자료가 부족하거나 결손이면 필요한 수집·복구와 재검증을 모두 마친 뒤 바로 ACTIVE 상태로 전환합니다. Prefer: respond-async로 요청하면 202로 접수하며 GET /trading의 toggleJob과 dataPreparation으로 진행·완료·실패 사유를 확인합니다.', {
  params: presetScope,
  input: activation,
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/prepare', '[주식] 매매 데이터 확인·복구', '자동매매 OFF 상태에서 고정 전략의 입력을 검사하고 필요한 종목·연도의 자료 수집 및 재검증을 비동기로 시작합니다. 현재 운용 상태를 반환하며 GET /trading의 dataPreparation으로 진행·실패 사유를 확인합니다. 같은 결손을 무한 재시도하지 않고 완료 후에도 OFF를 유지합니다.', {
  params: presetScope,
  input: revision,
  status: 202,
  errors: [400, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/deactivate', '[주식] 운용 비활성화', '신규 주문을 중단하고 미체결 취소와 대조를 시작합니다.', {
  params: presetScope,
  input: activation,
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/orders/:orderId/resolve', '[주식] 불확실 주문 대조', '명시적 확인과 증권사 주문 ID 또는 null로 불확실한 주문을 대조합니다.', {
  params: presetScope,
  input: body('expectedRevision, acknowledged=true, brokerOrderId (문자열 또는 null).', tradingRevisionSchema.extend({ acknowledged: z.literal(true), brokerOrderId: z.string().trim().min(1).max(500).nullable() })),
  errors: [400, 404, 409],
});
add('운용', 'STOCK_DAILY', 'POST', '/trading/refresh', '[주식] 운용 상태 새로고침', '증권사 계좌와 주문 상태를 새로 조회합니다.', {
  params: presetScope,
  input: body('빈 객체.', z.object({}).strict()),
  errors: [400, 409],
});

add('운용', 'CRYPTO', 'GET', '/crypto/paper/accounts', '[코인] 모의투자 계좌 목록', '사용자 소유의 코인 모의계좌 프리셋 목록을 활성·꺼짐·문제 순으로 반환합니다.', { errors: [] });
add('운용', 'CRYPTO', 'POST', '/crypto/paper/accounts', '[코인] 모의투자 계좌 생성', '완료된 코인 백테스트 ID 또는 직접 입력한 전략·마켓·파라미터·체결 설정으로 새 독립 모의계좌를 OFF 상태로 생성합니다.', {
  input: body('원본 백테스트 ID 또는 직접 코인 설정, 선택적 이름과 초기 모의자금.', cryptoPaperCreateSchema),
  status: 201,
  errors: [400, 404, 409],
});
add('운용', 'CRYPTO', 'PUT', '/crypto/paper/accounts/:id', '[코인] 모의투자 설정 변경', 'OFF 상태 코인 모의계좌의 파라미터·체결 조건을 수정합니다. 보유 포지션이 없으면 전략·마켓·봉 주기 변경, 첫 체결 전이면 초기 모의자금 변경도 허용합니다.', {
  input: body('expectedRevision, 수정할 코인 설정, 선택적 이름과 초기 모의자금.', cryptoPaperUpdateSchema),
  errors: [400, 404, 409],
});
add('운용', 'CRYPTO', 'GET', '/crypto/paper/accounts/:id', '[코인] 모의투자 계좌 상세', '계좌 잔고, 보유 포지션, 손익, 체결 내역, 활동 로그 및 전략 버전 상태를 반환합니다.');
add('운용', 'CRYPTO', 'POST', '/crypto/paper/accounts/:id/active', '[코인] 모의투자 ON/OFF', '확정 캔들 기반 코인 모의 자동매매를 시작하거나 중지합니다.', {
  input: body('자동매매 상태와 expectedRevision.', cryptoPaperActiveSchema),
  errors: [400, 404, 409],
});
add('운용', 'CRYPTO', 'PATCH', '/crypto/paper/accounts/:id/title', '[코인] 모의투자 이름 변경', '선택한 코인 모의계좌의 표시 이름을 변경합니다.', {
  input: body('새 이름과 expectedRevision.', cryptoPaperTitleSchema),
  errors: [400, 404, 409],
});
add('운용', 'CRYPTO', 'POST', '/crypto/paper/accounts/:id/version', '[코인] 모의투자 전략 버전 업데이트', 'OFF 상태 계좌에 호환되는 최신 전략 버전을 적용합니다.', {
  input: body('expectedRevision과 targetVersion.', cryptoPaperVersionSchema),
  errors: [400, 404, 409],
});
add('운용', 'CRYPTO', 'DELETE', '/crypto/paper/accounts/:id', '[코인] 모의투자 계좌 삭제', 'OFF 상태의 코인 모의계좌와 체결·이벤트 이력을 삭제합니다.', { status: 204, errors: [404, 409] });

export const marketApiMetadata = map;
