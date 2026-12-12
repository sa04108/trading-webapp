import {
  intradayDate,
  type IntradayBar,
  type IntradayRequest,
  type IntradaySignal,
} from "../../../../shared/schemas/intraday.js";

const MAX_DRIFT_LOOKBACK_DAYS = 60;
const MAX_DAILY_BARS = 125;

export interface IntradayDailyOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

export type IntradaySignalDecision = {
  entry: IntradaySignal["reason"] | null;
  exit: IntradaySignal["reason"] | null;
  volumeRejected: boolean;
};
const none = (): IntradaySignalDecision => ({
  entry: null,
  exit: null,
  volumeRejected: false,
});

export interface IntradaySignalCheckpoint {
  orbFired: boolean;
  recoveryRemaining: number;
  // v3.0.0+ 다일 지표·장중 수익률·일별 OHLC 상태 보존 필드다. 이전 체크포인트 호환을 위해 선택 항목으로 둔다.
  day?: string;
  count?: number;
  fast?: number;
  slow?: number;
  previousDifference?: number | null;
  rangeHigh?: number | null;
  rangeLow?: number | null;
  openingVolume?: number;
  openingCount?: number;
  previousClose?: number | null;
  previousVwap?: number | null;
  weightedPrice?: number;
  totalVolume?: number;
  trend?: number;
  volumes?: number[];
  closes?: number[];
  previousLower?: number | null;
  previousRsi?: number | null;
  gains?: number;
  losses?: number;
  changes?: number;
  dayOpen?: number | null;
  dayHigh?: number | null;
  dayLow?: number | null;
  dayLastClose?: number | null;
  dailyIntradayReturns?: number[];
  dailyBars?: IntradayDailyOhlc[];
}

/** 확정된 분봉과 신호 봉만 사용한다. 연속 지표는 거래일 간 유지하고 당일 기준 상태(VWAP·ORB 시초 범위)만 매일 초기화한다. */
export function createIntradaySignalModel(request: IntradayRequest) {
  let day = "";
  let count = 0,
    fast = 0,
    slow = 0,
    previousDifference: number | null = null;
  let rangeHigh = -Infinity,
    rangeLow = Infinity,
    openingVolume = 0,
    openingCount = 0,
    fired = false;
  let previousClose: number | null = null,
    previousVwap: number | null = null;
  let weightedPrice = 0,
    totalVolume = 0,
    trend = 0;
  let volumes: number[] = [],
    closes: number[] = [];
  let previousLower: number | null = null,
    previousRsi: number | null = null;
  let gains = 0,
    losses = 0,
    changes = 0;
  let recoveryRemaining = 0;
  let dayOpen: number | null = null,
    dayHigh: number | null = null,
    dayLow: number | null = null,
    dayLastClose: number | null = null;
  let dailyIntradayReturns: number[] = [];
  let dailyBars: IntradayDailyOhlc[] = [];

  /** 직전 거래일의 장중 수익률(시가→종가)과 일별 OHLC를 누적 기록하고 당일 전용 상태를 초기화한다. */
  const rollDay = (nextDay: string) => {
    if (day && dayOpen !== null && dayLastClose !== null && dayOpen > 0) {
      dailyIntradayReturns.push(dayLastClose / dayOpen - 1);
      if (dailyIntradayReturns.length > MAX_DRIFT_LOOKBACK_DAYS) {
        dailyIntradayReturns.shift();
      }
      dailyBars.push({
        open: dayOpen,
        high: dayHigh ?? Math.max(dayOpen, dayLastClose),
        low: dayLow ?? Math.min(dayOpen, dayLastClose),
        close: dayLastClose,
      });
      if (dailyBars.length > MAX_DAILY_BARS) {
        dailyBars.shift();
      }
    }
    day = nextDay;
    dayOpen = null;
    dayHigh = null;
    dayLow = null;
    dayLastClose = null;
    rangeHigh = -Infinity;
    rangeLow = Infinity;
    openingVolume = 0;
    openingCount = 0;
    fired = false;
    previousVwap = null;
    weightedPrice = 0;
    totalVolume = 0;
    recoveryRemaining = 0;
    // ORB는 당일 시초 범위 직후 종가부터 돌파를 판정하므로 전일 종가를 이월하지 않는다.
    if (request.strategyId === "intraday-orb") {
      previousClose = null;
    }
  };

  return {
    checkpoint(): IntradaySignalCheckpoint {
      return {
        orbFired: fired,
        recoveryRemaining,
        day,
        count,
        fast,
        slow,
        previousDifference,
        rangeHigh: Number.isFinite(rangeHigh) ? rangeHigh : null,
        rangeLow: Number.isFinite(rangeLow) ? rangeLow : null,
        openingVolume,
        openingCount,
        previousClose,
        previousVwap,
        weightedPrice,
        totalVolume,
        trend,
        volumes: [...volumes],
        closes: [...closes],
        previousLower,
        previousRsi,
        gains,
        losses,
        changes,
        dayOpen,
        dayHigh,
        dayLow,
        dayLastClose,
        dailyIntradayReturns: [...dailyIntradayReturns],
        dailyBars: dailyBars.map((d) => ({ ...d })),
      };
    },
    restore(checkpoint: IntradaySignalCheckpoint) {
      fired = checkpoint.orbFired;
      recoveryRemaining = checkpoint.recoveryRemaining;
      if (checkpoint.day === undefined) return;
      day = checkpoint.day;
      count = checkpoint.count ?? 0;
      fast = checkpoint.fast ?? 0;
      slow = checkpoint.slow ?? 0;
      previousDifference = checkpoint.previousDifference ?? null;
      rangeHigh = checkpoint.rangeHigh ?? -Infinity;
      rangeLow = checkpoint.rangeLow ?? Infinity;
      openingVolume = checkpoint.openingVolume ?? 0;
      openingCount = checkpoint.openingCount ?? 0;
      previousClose = checkpoint.previousClose ?? null;
      previousVwap = checkpoint.previousVwap ?? null;
      weightedPrice = checkpoint.weightedPrice ?? 0;
      totalVolume = checkpoint.totalVolume ?? 0;
      trend = checkpoint.trend ?? 0;
      volumes = [...(checkpoint.volumes ?? [])];
      closes = [...(checkpoint.closes ?? [])];
      previousLower = checkpoint.previousLower ?? null;
      previousRsi = checkpoint.previousRsi ?? null;
      gains = checkpoint.gains ?? 0;
      losses = checkpoint.losses ?? 0;
      changes = checkpoint.changes ?? 0;
      dayOpen = checkpoint.dayOpen ?? null;
      dayHigh = checkpoint.dayHigh ?? null;
      dayLow = checkpoint.dayLow ?? null;
      dayLastClose = checkpoint.dayLastClose ?? null;
      dailyIntradayReturns = [...(checkpoint.dailyIntradayReturns ?? [])];
      dailyBars = (checkpoint.dailyBars ?? []).map((d) => ({ ...d }));
    },
    /** 자본변동(분할·병합) 비율에 맞춰 가격·거래량 누적 상태를 동일한 단위로 환산한다. */
    onCorporateAction(ratio: number) {
      if (!(ratio > 0) || ratio === 1) return;
      fast /= ratio;
      slow /= ratio;
      if (previousDifference !== null) previousDifference /= ratio;
      if (Number.isFinite(rangeHigh)) rangeHigh /= ratio;
      if (Number.isFinite(rangeLow)) rangeLow /= ratio;
      openingVolume *= ratio;
      if (previousClose !== null) previousClose /= ratio;
      if (previousVwap !== null) previousVwap /= ratio;
      totalVolume *= ratio;
      trend /= ratio;
      volumes = volumes.map((v) => v * ratio);
      closes = closes.map((c) => c / ratio);
      if (previousLower !== null) previousLower /= ratio;
      gains /= ratio;
      losses /= ratio;
      if (dayOpen !== null) dayOpen /= ratio;
      if (dayHigh !== null) dayHigh /= ratio;
      if (dayLow !== null) dayLow /= ratio;
      if (dayLastClose !== null) dayLastClose /= ratio;
      dailyBars = dailyBars.map((d) => ({
        open: d.open / ratio,
        high: d.high / ratio,
        low: d.low / ratio,
        close: d.close / ratio,
      }));
    },
    /** 직전 N거래일 일별 OHLC로부터 단순 평균 True Range(ATR)를 계산한다. */
    currentDailyAtr(atrDays: number): number | null {
      if (atrDays < 1 || dailyBars.length < atrDays) return null;
      const start = dailyBars.length - atrDays;
      let sum = 0;
      for (let i = start; i < dailyBars.length; i++) {
        const cur = dailyBars[i]!;
        const prevClose = i > 0 ? dailyBars[i - 1]!.close : cur.open;
        const tr = Math.max(
          cur.high - cur.low,
          Math.abs(cur.high - prevClose),
          Math.abs(cur.low - prevClose),
        );
        sum += tr;
      }
      return sum / atrDays;
    },
    /** 최근 N거래일 장중 수익률 합이 0 이상인지 확인한다. 0이면 필터를 적용하지 않는다. */
    isDriftFilterPassed(lookbackDays: number): boolean {
      if (lookbackDays <= 0) return true;
      if (dailyIntradayReturns.length < lookbackDays) return false;
      let sum = 0;
      for (
        let i = dailyIntradayReturns.length - lookbackDays;
        i < dailyIntradayReturns.length;
        i++
      ) {
        sum += dailyIntradayReturns[i]!;
      }
      return sum >= 0;
    },
    /** 당일 ORB 시초 범위 분봉이 누락되어 진입 판단이 불가능했는지 반환한다. */
    isOrbOpeningIncomplete(): boolean {
      return (
        request.strategyId === "intraday-orb" &&
        day !== "" &&
        openingCount < request.parameters.openingMinutes
      );
    },
    onMinute(
      bar: IntradayBar,
      signalBar?: IntradayBar,
      allowEntry = true,
    ): IntradaySignalDecision {
      const nextDay = intradayDate(bar.endMs);
      if (nextDay !== day) {
        rollDay(nextDay);
      }
      if (dayOpen === null) dayOpen = bar.open;
      dayHigh = dayHigh === null ? bar.high : Math.max(dayHigh, bar.high);
      dayLow = dayLow === null ? bar.low : Math.min(dayLow, bar.low);
      dayLastClose = bar.close;

      const elapsed =
        ((((bar.endMs / 60_000 + 540) % 1440) + 1440) % 1440) - 540;
      if (
        request.strategyId === "intraday-orb" &&
        elapsed <= request.parameters.openingMinutes
      ) {
        rangeHigh = Math.max(rangeHigh, bar.high);
        rangeLow = Math.min(rangeLow, bar.low);
        openingVolume += bar.volume;
        openingCount++;
        if (
          elapsed === request.parameters.openingMinutes &&
          previousClose === null
        )
          previousClose = bar.close;
      }
      if (request.strategyId === "intraday-vwap-reclaim") {
        // 분봉의 대표 가격으로 체결 가격을 근사한다.
        weightedPrice += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
        totalVolume += bar.volume;
      }
      if (!signalBar) return none();
      const close = signalBar.close;
      count++;
      if (request.strategyId === "intraday-breakout-swing") {
        const { breakoutDays, atrDays, trendMaDays } = request.parameters;
        const requiredDays = Math.max(breakoutDays, atrDays, trendMaDays);
        if (dailyBars.length < requiredDays) {
          previousClose = close;
          return none();
        }
        let priorHigh = -Infinity;
        for (let i = dailyBars.length - breakoutDays; i < dailyBars.length; i++) {
          priorHigh = Math.max(priorHigh, dailyBars[i]!.high);
        }
        let trendOk = true;
        if (trendMaDays > 0) {
          let maSum = 0;
          for (let i = dailyBars.length - trendMaDays; i < dailyBars.length; i++) {
            maSum += dailyBars[i]!.close;
          }
          trendOk = dailyBars.at(-1)!.close > maSum / trendMaDays;
        }
        const priceReady = allowEntry && !fired && trendOk && close > priorHigh;
        const volumeOk = signalBar.volume > 0;
        const entry = priceReady && volumeOk ? "BREAKOUT_SWING" : null;
        const volumeRejected = priceReady && !volumeOk;
        if (entry) fired = true;
        previousClose = close;
        return { entry, exit: null, volumeRejected };
      }
      if (request.strategyId === "intraday-ema") {
        const {
          fast: fastPeriod,
          slow: slowPeriod,
          volumePeriod = 4,
          volumeMultiplier = 1.3,
        } = request.parameters;
        const previousSlow = slow;
        const meanVolume =
          volumes.reduce((sum, value) => sum + value, 0) / volumePeriod;
        fast =
          count === 1 ? close : fast + (2 / (fastPeriod + 1)) * (close - fast);
        slow =
          count === 1 ? close : slow + (2 / (slowPeriod + 1)) * (close - slow);
        const difference = fast - slow;
        const priceReady =
          count >= slowPeriod &&
          previousDifference !== null &&
          previousDifference <= 0 &&
          difference > 0 &&
          slow > previousSlow &&
          volumes.length === volumePeriod;
        const volumeOk =
          signalBar.volume > 0 &&
          signalBar.volume >= meanVolume * volumeMultiplier;
        const entry = priceReady && volumeOk ? "EMA" : null;
        const volumeRejected = allowEntry && priceReady && !volumeOk;
        const exit = count >= slowPeriod && difference < 0 ? "EMA" : null;
        previousDifference = difference;
        volumes.push(signalBar.volume);
        if (volumes.length > volumePeriod) volumes.shift();
        return { entry, exit, volumeRejected };
      }
      if (request.strategyId === "intraday-orb") {
        const {
          openingMinutes,
          entryWindowMinutes,
          breakoutBps,
          volumeMultiplier,
        } = request.parameters;
        const threshold = rangeHigh * (1 + breakoutBps / 10_000);
        const eligible =
          elapsed > openingMinutes && openingCount === openingMinutes;
        const priceReady =
          eligible &&
          elapsed <= entryWindowMinutes &&
          allowEntry &&
          !fired &&
          previousClose !== null &&
          previousClose <= threshold &&
          close > threshold;
        const volumeOk =
          signalBar.volume > 0 &&
          signalBar.volume >=
            (openingVolume / openingCount) *
              Number.parseInt(request.timeframe, 10) *
              volumeMultiplier;
        const entry = priceReady && volumeOk ? "ORB" : null;
        const volumeRejected = priceReady && !volumeOk;
        const exit =
          eligible && close < (rangeHigh + rangeLow) / 2 ? "ORB" : null;
        if (entry) fired = true;
        previousClose = close;
        return { entry, exit, volumeRejected };
      }
      if (request.strategyId === "intraday-vwap-reclaim") {
        const { trendPeriod, volumePeriod, volumeMultiplier } =
          request.parameters;
        const previousTrend = trend;
        trend =
          count === 1
            ? close
            : trend + (2 / (trendPeriod + 1)) * (close - trend);
        const vwap = totalVolume > 0 ? weightedPrice / totalVolume : null;
        const meanVolume =
          volumes.reduce((sum, value) => sum + value, 0) / volumePeriod;
        const priceReady =
          count >= trendPeriod &&
          volumes.length === volumePeriod &&
          previousClose !== null &&
          previousVwap !== null &&
          vwap !== null &&
          previousClose <= previousVwap &&
          close > vwap &&
          close > trend &&
          trend > previousTrend;
        const volumeOk =
          signalBar.volume > 0 &&
          signalBar.volume >= meanVolume * volumeMultiplier;
        const entry = priceReady && volumeOk ? "VWAP" : null;
        const volumeRejected = allowEntry && priceReady && !volumeOk;
        const exit = vwap !== null && close < vwap ? "VWAP" : null;
        volumes.push(signalBar.volume);
        if (volumes.length > volumePeriod) volumes.shift();
        previousClose = close;
        previousVwap = vwap;
        return { entry, exit, volumeRejected };
      }
      const {
        bandPeriod,
        bandStdDev,
        rsiPeriod,
        oversold,
        recoveryBars = 3,
      } = request.parameters;
      if (previousClose !== null) {
        const change = close - previousClose;
        const gain = Math.max(change, 0),
          loss = Math.max(-change, 0);
        changes++;
        if (changes <= rsiPeriod) {
          gains += gain;
          losses += loss;
        } else {
          gains = (gains * (rsiPeriod - 1) + gain) / rsiPeriod;
          losses = (losses * (rsiPeriod - 1) + loss) / rsiPeriod;
        }
        if (changes === rsiPeriod) {
          gains /= rsiPeriod;
          losses /= rsiPeriod;
        }
      }
      const rsi =
        changes < rsiPeriod
          ? null
          : gains === 0 && losses === 0
            ? 50
            : losses === 0
              ? 100
              : 100 - 100 / (1 + gains / losses);
      closes.push(close);
      if (closes.length > bandPeriod) closes.shift();
      const middle =
        closes.length === bandPeriod
          ? closes.reduce((sum, value) => sum + value, 0) / bandPeriod
          : null;
      const lower =
        middle === null
          ? null
          : middle -
            bandStdDev *
              Math.sqrt(
                closes.reduce((sum, value) => sum + (value - middle) ** 2, 0) /
                  bandPeriod,
              );
      const priceReady =
        allowEntry &&
        previousClose !== null &&
        previousLower !== null &&
        previousRsi !== null &&
        lower !== null &&
        middle !== null &&
        close < middle &&
        rsi !== null &&
        recoveryRemaining > 0 &&
        close > lower &&
        rsi > previousRsi;
      const volumeOk = signalBar.volume > 0;
      const entry = priceReady && volumeOk ? "BOLLINGER_RSI" : null;
      const volumeRejected = priceReady && !volumeOk;
      const exit = middle !== null && close >= middle ? "BOLLINGER_RSI" : null;
      // 과매도 확인 봉 이후 N개 신호 봉을 허용하며, 조건이 지속되면 매 봉 기한을 갱신한다.
      if (entry || exit) recoveryRemaining = 0;
      else if (lower !== null && rsi !== null && close <= lower && rsi <= oversold)
        recoveryRemaining = recoveryBars;
      else if (recoveryRemaining > 0) recoveryRemaining--;
      previousClose = close;
      previousLower = lower;
      previousRsi = rsi;
      return { entry, exit, volumeRejected };
    },
  };
}
