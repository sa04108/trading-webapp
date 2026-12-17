/**
 * 명목 비중 상한: floor(equity × maxWeightPct% ÷ price).
 *
 * `price` 는 신호봉 종가다. 실제 체결은 다음 봉 시가이므로 갭이 크면 결과 비중이
 * 상한을 넘을 수 있다 — 주문 시점 기준의 상한이며 사후 보정하지 않는다.
 */
export function weightCappedQuantity(
  equity: number,
  maxPositionWeightPercent: number,
  price: number,
): number {
  if (!(equity > 0) || !(price > 0)) return 0;
  return Math.floor((equity * (maxPositionWeightPercent / 100)) / price);
}
