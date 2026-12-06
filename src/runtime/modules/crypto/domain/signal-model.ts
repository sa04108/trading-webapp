import type {
  CryptoBacktestRequest,
  CryptoCandle,
  CryptoSignalReason,
} from "../../../../shared/crypto-short-term.js";

export interface CryptoSignalDecision {
  entry: CryptoSignalReason | null;
  exit: CryptoSignalReason | null;
}

export interface CryptoSignalCheckpoint {
  recoveryRemaining: number;
}

/** 전략 지표가 정상 판단을 시작하기 위해 필요한 최소 워밍업 봉 수. */
export function cryptoWarmupBars(request: CryptoBacktestRequest): number {
  if (request.strategyId === "crypto-donchian-breakout") {
    const p = request.parameters;
    return Math.max(p.breakoutBars, p.exitChannelBars, p.volumeBars, p.trendEmaBars) + 2;
  }
  if (request.strategyId === "crypto-rolling-vwap") {
    const p = request.parameters;
    return Math.max(p.vwapBars, p.trendEmaBars, p.volumeBars) + 2;
  }
  const p = request.parameters;
  return Math.max(p.bandPeriod, p.rsiPeriod + 1, p.trendEmaBars) + p.recoveryBars + 2;
}

/**
 * 24/7 연속 시장용 단기 시그널 모델.
 * 일별 초기화를 하지 않고 확정 봉을 순서대로 누적해 진입·청산 신호를 계산한다.
 */
export function createCryptoSignalModel(request: CryptoBacktestRequest) {
  let count = 0;
  let ema = 0;
  let previousClose: number | null = null;
  let previousVwap: number | null = null;
  let previousRsi: number | null = null;
  let previousLower: number | null = null;

  const highs: number[] = [];
  const lows: number[] = [];
  const turnovers: number[] = [];
  const closes: number[] = [];
  const vwapWindow: { pv: number; v: number }[] = [];
  let vwapPvSum = 0;
  let vwapVolSum = 0;

  // Wilder RSI 누적 상태
  let rsiChanges = 0;
  let avgGain = 0;
  let avgLoss = 0;
  let recoveryRemaining = 0;

  return {
    checkpoint(): CryptoSignalCheckpoint {
      return { recoveryRemaining };
    },
    restore(saved: CryptoSignalCheckpoint): void {
      recoveryRemaining = saved.recoveryRemaining;
    },
    onCandle(candle: CryptoCandle, allowEntry = true): CryptoSignalDecision {
      count++;
      const close = candle.close;

      if (request.strategyId === "crypto-donchian-breakout") {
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
        previousClose = close;
        return { entry, exit };
      }

      if (request.strategyId === "crypto-rolling-vwap") {
        const p = request.parameters;
        const prevEma = ema;
        ema = count === 1 ? close : ema + (2 / (p.trendEmaBars + 1)) * (close - ema);

        const typical = (candle.high + candle.low + close) / 3;
        const weight = candle.volume > 0 ? candle.volume : 0;
        const pv = typical * weight;
        vwapWindow.push({ pv, v: weight });
        vwapPvSum += pv;
        vwapVolSum += weight;
        if (vwapWindow.length > p.vwapBars) {
          const removed = vwapWindow.shift()!;
          vwapPvSum -= removed.pv;
          vwapVolSum -= removed.v;
        }
        const vwap = vwapWindow.length >= p.vwapBars && vwapVolSum > 0 ? vwapPvSum / vwapVolSum : null;
        const meanTurnover =
          turnovers.length >= p.volumeBars
            ? turnovers.slice(-p.volumeBars).reduce((sum, v) => sum + v, 0) / p.volumeBars
            : null;

        const entry: CryptoSignalReason | null =
          allowEntry &&
          count >= p.trendEmaBars &&
          vwap !== null &&
          previousVwap !== null &&
          previousClose !== null &&
          meanTurnover !== null &&
          previousClose <= previousVwap &&
          close > vwap &&
          close > ema &&
          ema > prevEma &&
          candle.turnover > 0 &&
          candle.turnover >= meanTurnover * p.volumeMultiplier
            ? "VWAP_RECLAIM"
            : null;
        const exit: CryptoSignalReason | null =
          vwap !== null && close < vwap ? "VWAP_EXIT" : null;

        turnovers.push(candle.turnover);
        if (turnovers.length > p.volumeBars) turnovers.shift();
        previousClose = close;
        previousVwap = vwap;
        return { entry, exit };
      }

      // crypto-bollinger-rsi
      const p = request.parameters;
      if (p.trendEmaBars > 0) {
        ema = count === 1 ? close : ema + (2 / (p.trendEmaBars + 1)) * (close - ema);
      }
      if (previousClose !== null) {
        const diff = close - previousClose;
        const gain = Math.max(diff, 0);
        const loss = Math.max(-diff, 0);
        rsiChanges++;
        if (rsiChanges <= p.rsiPeriod) {
          avgGain += gain;
          avgLoss += loss;
          if (rsiChanges === p.rsiPeriod) {
            avgGain /= p.rsiPeriod;
            avgLoss /= p.rsiPeriod;
          }
        } else {
          avgGain = (avgGain * (p.rsiPeriod - 1) + gain) / p.rsiPeriod;
          avgLoss = (avgLoss * (p.rsiPeriod - 1) + loss) / p.rsiPeriod;
        }
      }
      const rsi =
        rsiChanges < p.rsiPeriod
          ? null
          : avgGain === 0 && avgLoss === 0
            ? 50
            : avgLoss === 0
              ? 100
              : 100 - 100 / (1 + avgGain / avgLoss);

      closes.push(close);
      if (closes.length > p.bandPeriod) closes.shift();
      const middle =
        closes.length === p.bandPeriod
          ? closes.reduce((sum, v) => sum + v, 0) / p.bandPeriod
          : null;
      const lower =
        middle === null
          ? null
          : middle -
            p.bandStdDev *
              Math.sqrt(closes.reduce((sum, v) => sum + (v - middle) ** 2, 0) / p.bandPeriod);

      const trendFilterOk =
        p.trendEmaBars === 0 ||
        (count >= p.trendEmaBars && close >= ema * (1 - p.maxBelowEmaPct / 100));

      const entry: CryptoSignalReason | null =
        allowEntry &&
        trendFilterOk &&
        candle.turnover > 0 &&
        previousClose !== null &&
        previousLower !== null &&
        previousRsi !== null &&
        lower !== null &&
        middle !== null &&
        rsi !== null &&
        recoveryRemaining > 0 &&
        close > lower &&
        close < middle &&
        rsi > previousRsi
          ? "BOLLINGER_RSI_ENTRY"
          : null;
      const exit: CryptoSignalReason | null =
        middle !== null && close >= middle ? "BOLLINGER_EXIT" : null;

      if (entry || exit) {
        recoveryRemaining = 0;
      } else if (lower !== null && rsi !== null && close <= lower && rsi <= p.oversold) {
        recoveryRemaining = p.recoveryBars;
      } else if (recoveryRemaining > 0) {
        recoveryRemaining--;
      }

      previousClose = close;
      previousLower = lower;
      previousRsi = rsi;
      return { entry, exit };
    },
  };
}
