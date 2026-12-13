import { describe, expect, it } from 'vitest';
import {
  findRelevantCorporateActionGaps, corporateActionGapPeriods,
} from '../../src/runtime/modules/backtest/application/backtest-corporate-action-gaps.js';

const DETAILS = new Map([['005930', [{
  year: 2025,
  periodKey: '-',
  reason: '분류할 수 없는 발행형태: -',
  severity: 'BLOCKING' as const,
}]]]);

const WINDOW = {
  executionFrom: '2025-01-01',
  executionTo: '2025-12-31',
  rawFrom: '2024-10-03',
  rawTo: '2026-01-30',
};

describe('findRelevantCorporateActionGaps', () => {
  it('일자를 모르는 결손은 KRX 변경이 없어도 해당 연도에만 보류한다', () => {
    expect(findRelevantCorporateActionGaps(DETAILS, [], WINDOW)).toEqual([{ symbol: '005930', ...DETAILS.get('005930')![0] }]);
    expect(findRelevantCorporateActionGaps(DETAILS, [], { ...WINDOW, executionFrom: '2026-01-01', executionTo: '2026-02-01' })).toEqual([]);
  });

  it('일자를 모르는 DART gap 주변에 실제 KRX 변경이 있으면 차단 대상으로 남긴다', () => {
    expect(findRelevantCorporateActionGaps(DETAILS, [{
      shortCode: '005930',
      effectiveDate: '2025-05-15',
      ratio: 2,
    }], WINDOW)).toEqual([{
      symbol: '005930',
      ...DETAILS.get('005930')![0],
    }]);
  });

  it('확인된 금요일과 월요일 사이의 주말은 새 보류 구간을 만들지 않는다', () => {
    const code = '006040';
    const coverage = { getGapYears: () => new Map([[code, [2025]]]), getGapDetails: () => new Map([[code, [
      { year: 2025, periodKey: '2025.07.14', reason: '분류할 수 없는 발행형태: -', severity: 'BLOCKING' as const },
    ]]]) };
    const ranges = [{ startDate: '2025-07-11', endDate: '2025-07-11' }, { startDate: '2025-07-14', endDate: '2025-07-14' }];
    expect(corporateActionGapPeriods(coverage, [code], [], [], ranges, { from: '2025-07-11', to: '2025-07-14' }).size).toBe(0);
  });

  it('일자가 있는 gap은 정렬 허용 창 안의 KRX 변경과만 연결한다', () => {
    const dated = new Map([['005930', [{
      year: 2025,
      periodKey: '2025-03-01',
      reason: '직전 발행주식수를 알 수 없습니다',
      severity: 'BLOCKING' as const,
    }]]]);
    const far = {
      shortCode: '005930',
      effectiveDate: '2025-07-01',
      ratio: 2,
    };
    const nearby = {
      shortCode: '005930',
      effectiveDate: '2025-03-20',
      ratio: 2,
    };

    expect(findRelevantCorporateActionGaps(dated, [far], WINDOW)).toEqual([]);
    expect(findRelevantCorporateActionGaps(dated, [nearby], WINDOW)).toHaveLength(1);
  });

  it('gap 수량이 있으면 정렬 창 안에서 변동 수량이 일치하는 KRX 변경일만 구간으로 잡는다', () => {
    const code = '005990';
    const coverage = {
      getGapYears: () => new Map([[code, [2017]]]),
      getGapDetails: () => new Map([[code, [{
        year: 2017,
        periodKey: '2017.05.01',
        reason: '분류할 수 없는 발행형태: -',
        severity: 'BLOCKING' as const,
        quantity: 7_184_968,
      }]]]),
    };
    const sharesChanges = [
      { shortCode: code, effectiveDate: '2017-04-19', ratio: 13_638_144 / 13_608_376, beforeShares: 13_608_376, afterShares: 13_638_144 },
      { shortCode: code, effectiveDate: '2017-06-05', ratio: 6_453_176 / 13_638_144, beforeShares: 13_638_144, afterShares: 6_453_176 },
    ];
    const matched = corporateActionGapPeriods(
      coverage, [code], [], sharesChanges, true, { from: '2017-01-01', to: '2017-12-31' },
    );
    expect(matched.get(code)).toEqual([
      { from: Date.parse('2017-06-05'), to: Date.parse('2017-06-05'), year: 2017 },
    ]);

    // 수량이 일치하는 단일 변경일이 없으면 보수적으로 창 안의 변경일을 모두 유지한다.
    const fallback = corporateActionGapPeriods(
      coverage, [code], [], [sharesChanges[0]!], true, { from: '2017-01-01', to: '2017-12-31' },
    );
    expect(fallback.get(code)).toEqual([
      { from: Date.parse('2017-04-19'), to: Date.parse('2017-04-19'), year: 2017 },
    ]);
  });
});
