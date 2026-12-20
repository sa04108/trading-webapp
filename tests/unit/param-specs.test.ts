import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { StrategyRegistry } from '../../src/runtime/modules/strategy/application/strategy-registry.js';
import { CRYPTO_RISK_FIELDS, CRYPTO_STRATEGIES } from '../../src/shared/crypto-strategies.js';
import { getCryptoParamHelp } from '../../src/web/features/backtests/help-catalog.js';
import {
  extractNumberParams,
  extractStrategyParams,
  formatParamValue,
  paramLabel,
  paramMetaLine,
  parseStrategyParameters,
} from '../../src/web/features/backtests/param-specs.js';

const syntheticSchema = z.toJSONSchema(
  z.object({
    lookbackBars: z
      .number()
      .int()
      .min(2)
      .max(200)
      .default(55)
      .meta({ title: '기간', description: '관측 구간' }),
    optionalRatio: z.number().gt(0).lt(10).optional(),
    useFilter: z
      .boolean()
      .default(true)
      .meta({ title: '절대 모멘텀 필터', description: '0 이하 제외' }),
    mode: z
      .enum(['FAST', 'SLOW'])
      .default('FAST')
      .meta({ title: '모드' }),
    note: z.string().min(2).max(10).optional(),
  }),
) as Record<string, unknown>;

describe('extractStrategyParams / extractNumberParams', () => {
  it('숫자·불리언·선택·문자열 파라미터를 선언 순서대로 모두 추출한다', () => {
    const specs = extractStrategyParams(syntheticSchema);
    expect(specs.map((s) => [s.key, s.kind])).toEqual([
      ['lookbackBars', 'number'],
      ['optionalRatio', 'number'],
      ['useFilter', 'boolean'],
      ['mode', 'choice'],
      ['note', 'string'],
    ]);
    expect(specs[0]).toMatchObject({
      kind: 'number',
      key: 'lookbackBars',
      label: '기간',
      help: '관측 구간',
      minimum: 2,
      maximum: 200,
      defaultValue: 55,
      isInteger: true,
      optional: false,
    });
    expect(specs[1]).toMatchObject({
      kind: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 10,
      optional: true,
      isInteger: false,
    });
    expect(specs[2]).toMatchObject({
      kind: 'boolean',
      key: 'useFilter',
      label: '절대 모멘텀 필터',
      help: '0 이하 제외',
      defaultValue: true,
      optional: false,
    });
    expect(specs[3]).toMatchObject({
      kind: 'choice',
      key: 'mode',
      label: '모드',
      options: ['FAST', 'SLOW'],
      defaultValue: 'FAST',
    });
    expect(specs[4]).toMatchObject({
      kind: 'string',
      key: 'note',
      minLength: 2,
      maxLength: 10,
      optional: true,
    });

    // extractNumberParams 는 숫자 축만 남긴다
    expect(extractNumberParams(syntheticSchema).map((s) => s.key)).toEqual([
      'lookbackBars',
      'optionalRatio',
    ]);
  });

  it('등록된 모든 일봉·코인 전략과 모든 파라미터가 툴팁 설명을 누락 없이 제공한다', () => {
    const registry = new StrategyRegistry();
    for (const summary of registry.list()) {
      expect(summary.description.trim().length, summary.id).toBeGreaterThan(0);
      const schema = registry.getParameterJsonSchema(summary.id) as {
        properties?: Record<string, unknown>;
      };
      const expectedKeys = Object.keys(schema.properties ?? {});
      const extracted = extractStrategyParams(schema);
      expect(extracted.map((s) => s.key), summary.id).toEqual(expectedKeys);
      for (const spec of extracted) {
        expect(spec.help?.trim().length ?? 0, `${summary.id}.${spec.key}`).toBeGreaterThan(0);
      }
    }
    const momentum = extractStrategyParams(
      registry.getParameterJsonSchema('cross-sectional-momentum') ?? undefined,
    );
    expect(momentum.find((s) => s.key === 'absoluteMomentumFilter')).toMatchObject({
      kind: 'boolean',
      label: '절대 모멘텀 필터',
      defaultValue: true,
    });

    for (const strategy of CRYPTO_STRATEGIES) {
      expect(strategy.description.trim().length, strategy.id).toBeGreaterThan(0);
      for (const field of [...strategy.fields, ...CRYPTO_RISK_FIELDS]) {
        const help = getCryptoParamHelp(strategy.id, field.key);
        expect(help?.description.trim().length ?? 0, `${strategy.id}.${field.key}`).toBeGreaterThan(0);
        expect(help?.meta, `${strategy.id}.${field.key}`).toContain(field.key);
      }
    }
  });

  it('title 이 없으면 라벨은 원본 키로 폴백한다', () => {
    const specs = extractStrategyParams(
      z.toJSONSchema(z.object({ bare: z.number() })) as Record<string, unknown>,
    );
    expect(specs).toHaveLength(1);
    expect(specs[0]!.label).toBeUndefined();
    expect(specs[0]!.help).toBeUndefined();
    expect(paramLabel(specs[0]!)).toBe('bare');
  });

  it('스키마가 없으면 빈 배열', () => {
    expect(extractStrategyParams(undefined)).toEqual([]);
    expect(extractNumberParams(undefined)).toEqual([]);
  });
});

describe('parseStrategyParameters / formatParamValue / paramMetaLine', () => {
  it('숫자·불리언·선택·문자열을 실제 타입으로 파싱하고 누락된 키는 기본값으로 보완한다', () => {
    const specs = extractStrategyParams(syntheticSchema);
    expect(
      parseStrategyParameters(specs, {
        lookbackBars: '20',
        useFilter: 'false',
        mode: 'SLOW',
        note: 'abc',
      }),
    ).toEqual({
      lookbackBars: 20,
      useFilter: false,
      mode: 'SLOW',
      note: 'abc',
    });

    // 구버전 초안에서 boolean/choice 키가 빠졌으면 스키마 기본값을 채운다
    expect(parseStrategyParameters(specs, { lookbackBars: '20' })).toEqual({
      lookbackBars: 20,
      useFilter: true,
      mode: 'FAST',
    });
  });

  it('잘못된 boolean·choice·exclusive 경계·문자열 길이를 거부한다', () => {
    const specs = extractStrategyParams(syntheticSchema);
    expect(
      parseStrategyParameters(specs, { lookbackBars: '20', useFilter: 'yes', mode: 'FAST' }),
    ).toContain('절대 모멘텀 필터');
    expect(
      parseStrategyParameters(specs, { lookbackBars: '20', useFilter: 'true', mode: 'BAD' }),
    ).toContain('모드');
    expect(
      parseStrategyParameters(specs, { lookbackBars: '20', optionalRatio: '0', useFilter: 'true', mode: 'FAST' }),
    ).toContain('보다 커야 합니다');
    expect(
      parseStrategyParameters(specs, { lookbackBars: '20', useFilter: 'true', mode: 'FAST', note: 'a' }),
    ).toContain('2자 이상');
  });

  it('boolean 값과 메타 줄을 사용자 친화적으로 포맷한다', () => {
    expect(formatParamValue(true)).toBe('사용');
    expect(formatParamValue(false)).toBe('사용 안 함');
    expect(formatParamValue(undefined)).toBe('—');

    const specs = extractStrategyParams(syntheticSchema);
    expect(paramMetaLine(specs[2]!)).toBe('useFilter · 기본 사용');
    expect(paramMetaLine(specs[3]!)).toBe('mode · FAST / SLOW · 기본 FAST');
  });
});
