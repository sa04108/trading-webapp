import {
  CRYPTO_TIMEFRAME_MINUTES,
  type CryptoBacktestRequest,
  type CryptoCandle,
  type CryptoSignalReason,
} from "../../../../shared/crypto.js";

export interface CryptoSignalDecision {
  entry: CryptoSignalReason | null;
  exit: CryptoSignalReason | null;
  /** 변동성 타깃 등 동적 비중 전략이 산출한 회당 매수 비중(%). 생략 시 요청의 allocationPct를 사용한다. */
  allocationPctOverride?: number;
}

export interface CryptoSignalContext {
  /** BTC 상대강도 전략에서 사용하는 동일 시점(<= bar.endMs) KRW-BTC 확정 종가. */
  btcClose?: number | null;
}

export interface CryptoSignalCheckpoint {
  /** 기존 모의계좌 체크포인트 JSON 호환을 위한 선택 필드. */
  recoveryRemaining?: number;
  /** 증분 모의매매에서 EMA·Wilder RSI 등 재귀 지표의 일괄 백테스트 동등성을 보존하기 위한 상태. */
  count?: number;
  ema?: number;
  fastEma?: number;
  slowEma?: number;
  btcCount?: number;
  btcEma?: number;
  rsiChanges?: number;
  avgGain?: number;
  avgLoss?: number;
  prevRsi?: number | null;
  prevClose?: number | null;
  oversoldRemaining?: number;
}

/** 전략 지표가 정상 판단을 시작하기 위해 필요한 최소 워밍업 봉 수. */
export function cryptoWarmupBars(request: CryptoBacktestRequest): number {
  if (request.strategyId === "crypto-donchian-breakout") {
    const p = request.parameters;
    return Math.max(p.breakoutBars, p.exitChannelBars, p.volumeBars, p.trendEmaBars) + 2;
  }
  if (request.strategyId === "crypto-vol-target-trend") {
    const p = request.parameters;
    return Math.max(p.slowEmaBars, p.atrBars) + 2;
  }
  if (request.strategyId === "crypto-squeeze-breakout") {
    const p = request.parameters;
    return Math.max(p.bandBars + p.squeezeLookbackBars, p.volumeBars, p.trendEmaBars) + 2;
  }
  if (request.strategyId === "crypto-oversold-rebound") {
    const p = request.parameters;
    return Math.max(p.bandBars, p.rsiPeriod + 1, p.trendEmaBars) + p.reboundWindowBars + 2;
  }
  const p = request.parameters;
  return Math.max(p.rsBreakoutBars, p.rsExitBars, p.volumeBars, p.btcTrendEmaBars) + 2;
}

function calcTrueRange(candle: CryptoCandle, prevClose: number | null): number {
  if (prevClose === null) return candle.high - candle.low;
  return Math.max(
    candle.high - candle.low,
    Math.abs(candle.high - prevClose),
    Math.abs(candle.low - prevClose),
  );
}

/**
 * 24/7 연속 시장용 시그널 모델.
 * 일별 초기화를 하지 않고 확정 봉을 순서대로 누적해 진입·청산 신호를 계산한다.
 */
export function createCryptoSignalModel(request: CryptoBacktestRequest) {
  let count = 0;
  let ema = 0;
  let fastEma = 0;
  let slowEma = 0;
  let btcCount = 0;
  let btcEma = 0;
  let prevClose: number | null = null;
  let rsiChanges = 0;
  let avgGain = 0;
  let avgLoss = 0;
  let prevRsi: number | null = null;
  let oversoldRemaining = 0;

  const highs: number[] = [];
  const lows: number[] = [];
  const closes: number[] = [];
  const trueRanges: number[] = [];
  const turnovers: number[] = [];
  const squeezeFlags: boolean[] = [];
  const rsHighs: number[] = [];
  const rsLows: number[] = [];

  const barsPerDay = 1440 / CRYPTO_TIMEFRAME_MINUTES[request.timeframe];

  return {
    checkpoint(): CryptoSignalCheckpoint {
      return {
        count,
        ema,
        fastEma,
        slowEma,
        btcCount,
        btcEma,
        rsiChanges,
        avgGain,
        avgLoss,
        prevRsi,
        prevClose,
        oversoldRemaining,
      };
    },
    restore(saved: CryptoSignalCheckpoint): void {
      if (typeof saved.count === "number") count = saved.count;
      if (typeof saved.ema === "number") ema = saved.ema;
      if (typeof saved.fastEma === "number") fastEma = saved.fastEma;
      if (typeof saved.slowEma === "number") slowEma = saved.slowEma;
      if (typeof saved.btcCount === "number") btcCount = saved.btcCount;
      if (typeof saved.btcEma === "number") btcEma = saved.btcEma;
      if (typeof saved.rsiChanges === "number") rsiChanges = saved.rsiChanges;
      if (typeof saved.avgGain === "number") avgGain = saved.avgGain;
      if (typeof saved.avgLoss === "number") avgLoss = saved.avgLoss;
      if (saved.prevRsi !== undefined) prevRsi = saved.prevRsi;
      if (saved.prevClose !== undefined) prevClose = saved.prevClose;
      if (typeof saved.oversoldRemaining === "number") oversoldRemaining = saved.oversoldRemaining;
    },
    onCandle(
      candle: CryptoCandle,
      allowEntry = true,
      context: CryptoSignalContext = {},
    ): CryptoSignalDecision {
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
        prevClose = close;
        return { entry, exit };
      }

      if (request.strategyId === "crypto-vol-target-trend") {
        const p = request.parameters;
        const prevFastEma = count > 1 ? fastEma : null;
        fastEma = count === 1 ? close : fastEma + (2 / (p.fastEmaBars + 1)) * (close - fastEma);
        slowEma = count === 1 ? close : slowEma + (2 / (p.slowEmaBars + 1)) * (close - slowEma);

        const tr = calcTrueRange(candle, prevClose);
        trueRanges.push(tr);
        if (trueRanges.length > p.atrBars) trueRanges.shift();

        const ready = count >= p.slowEmaBars && trueRanges.length >= p.atrBars;
        const atr =
          trueRanges.length >= p.atrBars
            ? trueRanges.reduce((sum, v) => sum + v, 0) / trueRanges.length
            : null;
        const estDailyVolPct =
          atr !== null && atr > 0 && close > 0 ? (atr / close) * 100 * Math.sqrt(barsPerDay) : null;
        const rawAlloc =
          estDailyVolPct !== null ? (p.targetDailyVolPct / estDailyVolPct) * 100 : p.allocationPct;
        const allocationPctOverride = Math.min(
          p.allocationPct,
          Math.max(p.minAllocationPct, rawAlloc),
        );

        const entry: CryptoSignalReason | null =
          allowEntry &&
          ready &&
          prevFastEma !== null &&
          fastEma > slowEma &&
          fastEma > prevFastEma &&
          close > slowEma &&
          candle.turnover > 0
            ? "TREND_EMA_ENTRY"
            : null;
        const exit: CryptoSignalReason | null =
          count >= p.slowEmaBars && fastEma < slowEma ? "TREND_EMA_EXIT" : null;

        prevClose = close;
        return { entry, exit, allocationPctOverride };
      }

      if (request.strategyId === "crypto-squeeze-breakout") {
        const p = request.parameters;
        if (p.trendEmaBars > 0) {
          ema = count === 1 ? close : ema + (2 / (p.trendEmaBars + 1)) * (close - ema);
        }

        // 직전 N봉 기준 볼린저 중심·상단선과 최근 스퀴즈 이력으로 현재 봉 돌파를 판정한다.
        const prevMid =
          closes.length >= p.bandBars
            ? closes.reduce((sum, v) => sum + v, 0) / closes.length
            : null;
        const prevStd =
          prevMid !== null
            ? Math.sqrt(
                closes.reduce((sum, v) => sum + (v - prevMid) ** 2, 0) / closes.length,
              )
            : null;
        const prevBbUpper =
          prevMid !== null && prevStd !== null ? prevMid + p.bbStdDev * prevStd : null;
        const meanTurnover =
          turnovers.length >= p.volumeBars
            ? turnovers.slice(-p.volumeBars).reduce((sum, v) => sum + v, 0) / p.volumeBars
            : null;
        const trendOk = p.trendEmaBars === 0 || (count >= p.trendEmaBars && close > ema);
        const hadRecentSqueeze = squeezeFlags.some(Boolean);

        const entry: CryptoSignalReason | null =
          allowEntry &&
          hadRecentSqueeze &&
          prevBbUpper !== null &&
          meanTurnover !== null &&
          trendOk &&
          close > prevBbUpper &&
          candle.turnover > 0 &&
          candle.turnover >= meanTurnover * p.volumeMultiplier
            ? "SQUEEZE_BREAKOUT"
            : null;
        const exit: CryptoSignalReason | null =
          prevMid !== null && close < prevMid ? "SQUEEZE_EXIT" : null;

        const tr = calcTrueRange(candle, prevClose);
        closes.push(close);
        if (closes.length > p.bandBars) closes.shift();
        trueRanges.push(tr);
        if (trueRanges.length > p.bandBars) trueRanges.shift();
        turnovers.push(candle.turnover);
        if (turnovers.length > p.volumeBars) turnovers.shift();

        if (closes.length >= p.bandBars && trueRanges.length >= p.bandBars) {
          const curMid = closes.reduce((sum, v) => sum + v, 0) / closes.length;
          const curStd = Math.sqrt(
            closes.reduce((sum, v) => sum + (v - curMid) ** 2, 0) / closes.length,
          );
          const curAtr = trueRanges.reduce((sum, v) => sum + v, 0) / trueRanges.length;
          const isSqueezed = curAtr > 0 ? p.bbStdDev * curStd < p.kcAtrMult * curAtr : curStd === 0;
          squeezeFlags.push(isSqueezed);
          if (squeezeFlags.length > p.squeezeLookbackBars) squeezeFlags.shift();
        }
        prevClose = close;
        return { entry, exit };
      }

      if (request.strategyId === "crypto-oversold-rebound") {
        const p = request.parameters;
        if (p.trendEmaBars > 0) {
          ema = count === 1 ? close : ema + (2 / (p.trendEmaBars + 1)) * (close - ema);
        }
        if (prevClose !== null) {
          const diff = close - prevClose;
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

        // 미래 정보 차단을 위해 현재 봉 추가 전 직전 N봉 평균·표준편차로 과매도 하단과 회귀 중심선을 판정한다.
        const prevMid =
          closes.length >= p.bandBars
            ? closes.reduce((sum, v) => sum + v, 0) / closes.length
            : null;
        const prevStd =
          prevMid !== null
            ? Math.sqrt(closes.reduce((sum, v) => sum + (v - prevMid) ** 2, 0) / closes.length)
            : null;
        const prevLower =
          prevMid !== null && prevStd !== null && prevStd > 0
            ? prevMid - p.zScoreEntry * prevStd
            : null;
        const trendFilterOk =
          p.trendEmaBars === 0 ||
          (count >= p.trendEmaBars && close >= ema * (1 - p.maxBelowEmaPct / 100));

        const entry: CryptoSignalReason | null =
          allowEntry &&
          trendFilterOk &&
          candle.turnover > 0 &&
          prevClose !== null &&
          prevMid !== null &&
          prevRsi !== null &&
          rsi !== null &&
          oversoldRemaining > 0 &&
          close > candle.open &&
          close > prevClose &&
          close < prevMid &&
          rsi > prevRsi
            ? "OVERSOLD_REBOUND_ENTRY"
            : null;
        const exit: CryptoSignalReason | null =
          (prevMid !== null && close >= prevMid) || (rsi !== null && rsi >= p.rsiExit)
            ? "OVERSOLD_REBOUND_EXIT"
            : null;

        if (entry || exit) {
          oversoldRemaining = 0;
        } else if (prevLower !== null && rsi !== null && close <= prevLower && rsi <= p.rsiOversold) {
          oversoldRemaining = p.reboundWindowBars;
        } else if (oversoldRemaining > 0) {
          oversoldRemaining--;
        }

        closes.push(close);
        if (closes.length > p.bandBars) closes.shift();
        prevClose = close;
        prevRsi = rsi;
        return { entry, exit };
      }

      // crypto-btc-rs-breakout
      const p = request.parameters;
      const btcClose = context.btcClose;
      if (btcClose == null || !Number.isFinite(btcClose) || btcClose <= 0) {
        prevClose = close;
        return { entry: null, exit: null };
      }
      btcCount++;
      if (p.btcTrendEmaBars > 0) {
        btcEma =
          btcCount === 1 ? btcClose : btcEma + (2 / (p.btcTrendEmaBars + 1)) * (btcClose - btcEma);
      }

      const rs = close / btcClose;
      const prevMaxRs =
        rsHighs.length >= p.rsBreakoutBars ? Math.max(...rsHighs.slice(-p.rsBreakoutBars)) : null;
      const prevMinRs =
        rsLows.length >= p.rsExitBars ? Math.min(...rsLows.slice(-p.rsExitBars)) : null;
      const meanTurnover =
        turnovers.length >= p.volumeBars
          ? turnovers.slice(-p.volumeBars).reduce((sum, v) => sum + v, 0) / p.volumeBars
          : null;
      const btcTrendOk =
        p.btcTrendEmaBars === 0 || (btcCount >= p.btcTrendEmaBars && btcClose > btcEma);
      const rsThreshold = prevMaxRs !== null ? prevMaxRs * (1 + p.rsBreakoutBps / 10_000) : null;

      const entry: CryptoSignalReason | null =
        allowEntry &&
        rsThreshold !== null &&
        meanTurnover !== null &&
        btcTrendOk &&
        rs > rsThreshold &&
        candle.turnover > 0 &&
        candle.turnover >= meanTurnover * p.volumeMultiplier
          ? "BTC_RS_BREAKOUT"
          : null;
      const exit: CryptoSignalReason | null =
        prevMinRs !== null && rs < prevMinRs ? "BTC_RS_EXIT" : null;

      rsHighs.push(rs);
      if (rsHighs.length > p.rsBreakoutBars) rsHighs.shift();
      rsLows.push(rs);
      if (rsLows.length > p.rsExitBars) rsLows.shift();
      turnovers.push(candle.turnover);
      if (turnovers.length > p.volumeBars) turnovers.shift();
      prevClose = close;
      return { entry, exit };
    },
  };
}
