import type {
  CryptoBacktestRequest,
  CryptoCandle,
  CryptoSignalReason,
} from "../../../../shared/crypto.js";

export interface CryptoSignalDecision {
  entry: CryptoSignalReason | null;
  exit: CryptoSignalReason | null;
}

export interface CryptoSignalCheckpoint {
  /** 기존 모의계좌 체크포인트 JSON 호환을 위한 선택 필드. */
  recoveryRemaining?: number;
}

/** 전략 지표가 정상 판단을 시작하기 위해 필요한 최소 워밍업 봉 수. */
export function cryptoWarmupBars(request: CryptoBacktestRequest): number {
  const p = request.parameters;
  return Math.max(p.breakoutBars, p.exitChannelBars, p.volumeBars, p.trendEmaBars) + 2;
}

/**
 * 24/7 연속 시장용 시그널 모델.
 * 일별 초기화를 하지 않고 확정 봉을 순서대로 누적해 진입·청산 신호를 계산한다.
 */
export function createCryptoSignalModel(request: CryptoBacktestRequest) {
  let count = 0;
  let ema = 0;
  const highs: number[] = [];
  const lows: number[] = [];
  const turnovers: number[] = [];

  return {
    checkpoint(): CryptoSignalCheckpoint {
      return {};
    },
    restore(_saved: CryptoSignalCheckpoint): void {
      // 돈치안 전략은 recentCandles 재생으로 지표 상태를 복원한다.
    },
    onCandle(candle: CryptoCandle, allowEntry = true): CryptoSignalDecision {
      count++;
      const close = candle.close;
      const p = request.parameters;

      if (p.trendEmaBars > 0) {
        ema = count === 1 ? close : ema + (2 / (p.trendEmaBars + 1)) * (close - ema);
      }
      // 미래 정보 차단을 위해 현재 봉을 넣기 전 직전 N봉 채널과 거래대금 평균을 계산한다.
      const prevHigh = highs.length >= p.breakoutBars ? Math.max(...highs.slice(-p.breakoutBars)) : null;
      const prevLow = lows.length >= p.exitChannelBars ? Math.min(...lows.slice(-p.exitChannelBars)) : null;
      const meanTurnover =
        turnovers.length >= p.volumeBars
          ? turnovers.slice(-p.volumeBars).reduce((sum, v) => sum + v, 0) / p.volumeBars
          : null;
      const trendOk = p.trendEmaBars === 0 || (count >= p.trendEmaBars && close > ema);
      const threshold = prevHigh !== null ? prevHigh * (1 + p.breakoutBps / 10_000) : null;

      const entry: CryptoSignalReason | null =
        allowEntry &&
        threshold !== null &&
        meanTurnover !== null &&
        trendOk &&
        close > threshold &&
        candle.turnover > 0 &&
        candle.turnover >= meanTurnover * p.volumeMultiplier
          ? "DONCHIAN_BREAKOUT"
          : null;
      const exit: CryptoSignalReason | null =
        prevLow !== null && close < prevLow ? "DONCHIAN_EXIT" : null;

      highs.push(candle.high);
      if (highs.length > p.breakoutBars) highs.shift();
      lows.push(candle.low);
      if (lows.length > p.exitChannelBars) lows.shift();
      turnovers.push(candle.turnover);
      if (turnovers.length > p.volumeBars) turnovers.shift();
      return { entry, exit };
    },
  };
}
