/**
 * 증분 갱신형 지표. 상태 객체 + 순수 갱신 함수 — 전략이 심볼별로 상태를 들고
 * 봉마다 한 번 호출한다. 배열 재계산이 없어 봉 수에 선형이다.
 *
 * 등록된 전략은 전부 이 모듈만 쓴다. 봉마다 `getHistory()` 전체를 다시 훑으면
 * 봉 수의 제곱으로 커져 1분봉 구간(MAX_BACKTEST_BARS 2백만)을 완주할 수 없다.
 *
 * 여기서 계산 방식을 바꾸면 그 지표를 쓰는 **모든 전략의 동작이 바뀐다.**
 * `strategySourceHash` 는 소스가 아니라 `id + version + 파라미터 스키마` 해시라
 * (strategy-source-hash.ts) 이 파일 변경을 감지하지 못한다 — 호출하는 전략들의
 * `version` 을 직접 올려야 과거 실행과 구분된다.
 */

export interface AtrState {
  atr: number | null;
  prevClose: number | null;
  barsSeen: number;
  /** 최초 `period`개 true range의 단순평균을 만들기 위한 합 */
  seedTrueRangeSum: number;
}

export function newAtr(): AtrState {
  return { atr: null, prevClose: null, barsSeen: 0, seedTrueRangeSum: 0 };
}

/** Wilder ATR — 첫 period개 TR의 단순평균으로 시드한 뒤 (prev×(n−1)+TR)/n */
export function updateAtr(
  state: AtrState,
  bar: { high: number; low: number; close: number },
  period: number,
): void {
  const trueRange =
    state.prevClose === null
      ? bar.high - bar.low
      : Math.max(
          bar.high - bar.low,
          Math.abs(bar.high - state.prevClose),
          Math.abs(bar.low - state.prevClose),
        );
  state.prevClose = bar.close;
  state.barsSeen += 1;
  if (state.atr === null) {
    state.seedTrueRangeSum += trueRange;
    if (state.barsSeen === period) state.atr = state.seedTrueRangeSum / period;
    return;
  }
  state.atr = (state.atr * (period - 1) + trueRange) / period;
}

/**
 * 자본변동 비율만큼 누적값을 내린다.
 *
 * `atr` 은 가격의 차이라 가격과 같은 단위다. 그래서 비율만큼 나눈다.
 * 시드 중인 true range 합도 가격 단위이므로 같이 나눈다.
 * `prevClose` 는 다음 봉의 진폭을 재는 기준 가격이라 함께 나눈다.
 * 특히 `prevClose` 를 두면 분할 봉의 진폭이 분할 낙폭 전체가 된다.
 * 그러면 `atr` 이 크게 튄다.
 * 그 값을 손절 폭으로 쓰는 주문 수량은 1주 밑으로 떨어져 진입 자체가 사라진다.
 *
 * `barsSeen` 은 봉 개수라 그대로 둔다.
 */
export function scaleAtr(state: AtrState, ratio: number): void {
  if (state.atr !== null) state.atr /= ratio;
  state.seedTrueRangeSum /= ratio;
  if (state.prevClose !== null) state.prevClose /= ratio;
}

