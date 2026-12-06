/** 업비트 원화 마켓 최소 주문 금액(원). */
export const UPBIT_MIN_ORDER_KRW = 5_000;

/**
 * 업비트 원화(KRW) 마켓 가격대별 호가 단위.
 * 실제 거래소 호가 정책을 보수적으로 반영해 백테스트와 모의매매에 동일 적용한다.
 */
export function upbitKrwTickSize(price: number): number {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("유효하지 않은 가격입니다");
  }
  if (price >= 2_000_000) return 1_000;
  if (price >= 1_000_000) return 500;
  if (price >= 500_000) return 100;
  if (price >= 100_000) return 50;
  if (price >= 10_000) return 10;
  if (price >= 1_000) return 1;
  if (price >= 100) return 0.1;
  if (price >= 10) return 0.01;
  if (price >= 1) return 0.001;
  if (price >= 0.1) return 0.0001;
  return 0.00001;
}

/**
 * 업비트 호가 단위에 맞춰 보수적으로 가격을 반올림한다.
 * 매수는 불리한 방향(올림), 매도는 불리한 방향(내림)으로 맞춘다.
 */
export function roundToUpbitTick(price: number, side: "BUY" | "SELL"): number {
  const tick = upbitKrwTickSize(price);
  const scale = tick < 1 ? Math.round(1 / tick) : 1;
  const scaledTick = Math.round(tick * scale);
  const scaledPrice = price * scale;
  const epsilon = 1e-9;
  const units =
    side === "BUY"
      ? Math.ceil(scaledPrice / scaledTick - epsilon)
      : Math.floor(scaledPrice / scaledTick + epsilon);
  return Math.max(tick, (units * scaledTick) / scale);
}

/** 업비트 디지털 자산 주문 수량 정밀도(소수 8자리 내림). */
export function floorCryptoQuantity(quantity: number): number {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  return Math.floor((quantity + 1e-12) * 1e8) / 1e8;
}
