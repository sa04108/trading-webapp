import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  extractNumberParams,
  paramLabel,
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
    optionalRatio: z.number().min(0).optional(),
  }),
) as Record<string, unknown>;

describe('extractNumberParams', () => {
  it('JSON Schema의 메타데이터·범위·정수·선택 여부를 추출한다', () => {
    const specs = extractNumberParams(syntheticSchema);
    const lookback = specs.find((s) => s.key === 'lookbackBars');
    expect(lookback).toMatchObject({
      key: 'lookbackBars',
      label: '기간',
      help: '관측 구간',
      minimum: 2,
      maximum: 200,
      defaultValue: 55,
      isInteger: true,
      optional: false,
    });
    const optionalRatio = specs.find((s) => s.key === 'optionalRatio');
    expect(optionalRatio?.optional).toBe(true);
    expect(optionalRatio?.isInteger).toBe(false);
  });

  it('title 이 없으면 라벨은 원본 키로 폴백한다', () => {
    const specs = extractNumberParams(
      z.toJSONSchema(z.object({ bare: z.number() })) as Record<string, unknown>,
    );
    expect(specs).toHaveLength(1);
    expect(specs[0]!.label).toBeUndefined();
    expect(specs[0]!.help).toBeUndefined();
    expect(paramLabel(specs[0]!)).toBe('bare');
  });

  it('스키마가 없으면 빈 배열', () => {
    expect(extractNumberParams(undefined)).toEqual([]);
  });
});
