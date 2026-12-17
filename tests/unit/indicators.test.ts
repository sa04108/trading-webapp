import { describe, expect, it } from 'vitest';
import {
  newAtr,
  scaleAtr,
  updateAtr,
} from '../../src/runtime/modules/strategy/strategies/shared/indicators.js';

describe('updateAtr (Wilder)', () => {
  it('첫 period개 TR의 단순평균으로 시드한 뒤 Wilder 평활한다', () => {
    const state = newAtr();
    updateAtr(state, { high: 2, low: 0, close: 1 }, 3); // TR 2
    expect(state.atr).toBeNull();
    updateAtr(state, { high: 5, low: 1, close: 3 }, 3); // TR 4
    expect(state.atr).toBeNull();
    updateAtr(state, { high: 11, low: 3, close: 7 }, 3); // TR 8
    expect(state.atr).toBeCloseTo(14 / 3);
    updateAtr(state, { high: 12, low: 7, close: 10 }, 3); // TR 5
    expect(state.atr).toBeCloseTo((14 / 3 * 2 + 5) / 3);
    expect(state.barsSeen).toBe(4);
  });
});

/**
 * 자본변동(액면분할)이 걸린 종목의 누적 지표를 같은 비율로 내리는 경로다.
 *
 * 기준은 하나다: 분할 전 봉만 먹인 상태를 내린 값이, 처음부터 분할 후 가격을
 * 먹인 상태와 같아야 한다. 그래야 분할을 사이에 두고 지표가 이어진다.
 */
describe('scaleAtr — 진폭과 기준 종가를 함께 내린다', () => {
  const bars = [
    { high: 102_000, low: 98_000, close: 100_000 },
    { high: 112_000, low: 104_000, close: 110_000 },
    { high: 108_000, low: 101_000, close: 105_000 },
  ];

  it('분할 전 가격으로 쌓은 값이 분할 후 가격으로 쌓은 값과 같아진다', () => {
    const before = newAtr();
    const after = newAtr();
    for (const bar of bars) {
      updateAtr(before, bar, 3);
      updateAtr(after, { high: bar.high / 5, low: bar.low / 5, close: bar.close / 5 }, 3);
    }

    scaleAtr(before, 5);

    expect(before.atr).toBeCloseTo(after.atr as number, 9);
    expect(before.prevClose).toBeCloseTo(after.prevClose as number, 9);
  });

  it('시드 중 분할이 있어도 true range 합을 같은 단위로 보정한다', () => {
    const before = newAtr();
    const after = newAtr();
    for (const bar of bars.slice(0, 2)) {
      updateAtr(before, bar, 3);
      updateAtr(after, { high: bar.high / 5, low: bar.low / 5, close: bar.close / 5 }, 3);
    }

    scaleAtr(before, 5);
    expect(before.atr).toBeNull();
    expect(before.seedTrueRangeSum).toBeCloseTo(after.seedTrueRangeSum, 9);

    const third = bars[2]!;
    updateAtr(before, { high: third.high / 5, low: third.low / 5, close: third.close / 5 }, 3);
    updateAtr(after, { high: third.high / 5, low: third.low / 5, close: third.close / 5 }, 3);
    expect(before.atr).toBeCloseTo(after.atr as number, 9);
  });

  it('prevClose 를 내리지 않으면 다음 봉의 진폭이 분할 낙폭 전체가 된다', () => {
    // 판별력 확인: 이 단언이 `scaleAtr` 의 `prevClose` 처리를 직접 겨눈다.
    const scaled = newAtr();
    const unscaled = newAtr();
    for (const bar of bars) {
      updateAtr(scaled, bar, 3);
      updateAtr(unscaled, bar, 3);
    }
    scaleAtr(scaled, 5);

    const splitBar = { high: 21_000, low: 20_000, close: 20_500 };
    updateAtr(scaled, splitBar, 3);
    updateAtr(unscaled, splitBar, 3);

    // 조정하지 않으면 `|low − prevClose|` ≈ 85_000 이 진폭으로 들어가 ATR 이 튄다
    expect(unscaled.atr as number).toBeGreaterThan(20_000);
    expect(scaled.atr as number).toBeLessThan(3_000);
  });
});

