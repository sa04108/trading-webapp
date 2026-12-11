import { z } from 'zod';
import type { ApiEndpoint } from '../../../../shared/schemas/api-reference.js';
import type { ApiReferenceMetadata } from './api-reference.js';

const schema = (value: z.ZodType) => z.toJSONSchema(value, { io: 'input' }) as Record<string, unknown>;
const response = (
  status: number,
  description: string,
  value?: z.ZodType,
  example?: unknown,
): ApiEndpoint['responses'][number] => ({
  status,
  description,
  ...(status === 204 ? {} : { contentType: 'application/json' }),
  ...(value ? { schema: schema(value) } : {}),
  ...(example === undefined ? {} : { example }),
});
const statusSchema = z.object({ status: z.string() });

export const systemApiMetadata: Record<string, ApiReferenceMetadata> = {
  'GET /api/v1/jobs': {
    group: '작업',
    tradingMode: 'COMMON',
    title: '작업 목록',
    description:
      '보관 기간과 사용자별 숨김 상태를 반영하여 작업을 조회합니다. 오류 필터는 실패(FAILED)와 비정상 중단(INTERRUPTED)을 포함합니다.',
    parameters: [
      {
        name: 'status',
        in: 'query',
        type: 'all | active | finished | error',
        required: false,
        description: '기본 all. error이면 오류가 발생한 작업만 조회합니다.',
        example: 'error',
      },
      { name: 'limit', in: 'query', type: 'integer', required: false, description: '페이지 크기 1~100, 기본 50.' },
      {
        name: 'offset',
        in: 'query',
        type: 'integer',
        required: false,
        description: '조회 시작 위치 0~1000000, 기본 0. 범위를 넘으면 마지막 페이지로 조정됩니다.',
      },
    ],
    responses: [
      response(
        200,
        'jobs, total, activeCount, finishedCount, selectionCount, retentionDays, limit, offset. total은 필터 적용 후 전체 개수, finishedCount는 그중 삭제 가능한 종료 이력 개수이며 activeCount는 필터와 무관한 전체 진행 작업 개수입니다. GET의 selectionCount는 finishedCount와 같습니다.',
      ),
      response(400, '지원하지 않는 필터 또는 페이지 값.'),
    ],
  },
  'GET /api/v1/health/live': {
    group: '시스템',
    tradingMode: 'COMMON',
    title: '프로세스 상태',
    authentication: 'PUBLIC',
    description: '프로세스의 생존 상태를 조회합니다.',
    responses: [response(200, 'status ok.', statusSchema, { status: 'ok' })],
  },
  'GET /api/v1/health/ready': {
    group: '시스템',
    tradingMode: 'COMMON',
    title: '서비스 준비 상태',
    authentication: 'PUBLIC',
    description: '운영 DB 조회와 데이터 디렉터리 쓰기 가능 여부를 검사합니다.',
    responses: [
      response(200, '준비 완료.', statusSchema, { status: 'ready' }),
      response(503, '준비되지 않음.', statusSchema, { status: 'not_ready' }),
    ],
  },
  'GET /api/v1/system/info': {
    group: '시스템',
    tradingMode: 'COMMON',
    title: '서버 정보',
    description: '버전, 가용 자원과 작업 현황을 조회합니다. 비밀값과 민감 경로는 포함하지 않습니다.',
    responses: [
      response(
        200,
        '바이트 단위 자원과 작업 개수.',
        z.object({
          name: z.string(),
          version: z.string(),
          gitCommitSha: z.string().nullable(),
          uptimeSeconds: z.number(),
          databaseSizeBytes: z.number(),
          freeDiskBytes: z.number().nullable(),
          freeMemoryBytes: z.number(),
          queueLength: z.number(),
          runningJobs: z.number(),
          registeredSymbolCount: z.number(),
        }),
      ),
    ],
  },
  'GET /api/v1/system/api-reference': {
    group: '시스템',
    tradingMode: 'COMMON',
    title: '공개 OpenAPI 명세',
    description:
      '외부 OpenAPI로 공개된 엔드포인트의 분류, 매매방식, 메서드, 경로, 인증, 요청과 응답 계약을 조회합니다. 설정의 API 명세 페이지도 이 자료를 사용합니다.',
    responses: [
      response(
        200,
        'version, generatedAtMs, basePath, authentication와 endpoints 배열. 각 항목은 id, method, path, group, tradingMode, title, description, authentication, parameters, 선택적 requestBody와 responses를 포함합니다.',
      ),
    ],
  },
};
