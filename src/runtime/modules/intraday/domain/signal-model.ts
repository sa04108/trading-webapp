import {
  intradayDate,
  isLegacyIntradayStrategyId,
  type IntradayBar,
  type IntradayRequest,
  type IntradaySignal,
} from "../../../../shared/schemas/intraday.js";

const MAX_DAILY_BARS = 25;

export interface IntradayDailyProfile {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** 5분 단위 경과 시각(elapsed)별 당일 누적 거래량 스냅샷. */
  volumeByMinute: Record<number, number>;
  /** 5분 단위 경과 시각(elapsed)별 당일 누적 레인지%((고가-저가)/시가*100) 스냅샷. */
  rangePctByMinute: Record<number, number>;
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
  day?: string;
  rangeHigh?: number | null;
  rangeLow?: number | null;
  openingVolume?: number;
  openingCount?: number;
  previousClose?: number | null;
  previousVwap?: number | null;
  prevSignalDayHigh?: number | null;
  weightedPrice?: number;
  totalVolume?: number;
  dayOpen?: number | null;
  dayHigh?: number | null;
  dayLow?: number | null;
  dayLastClose?: number | null;
  dayVolume?: number;
  dayVolumeByMinute?: Record<number, number>;
  dayRangePctByMinute?: Record<number, number>;
  dailyBars?: IntradayDailyProfile[];
  // A1 (VWAP 눌림 회복) 상태
  a1Armed?: boolean;
  a1Invalidated?: boolean;
  a1Touched?: boolean;
  a1PullbackHigh?: number | null;
  a1PullbackLow?: number | null;
  a1ActiveStopLow?: number | null;
  // A3 (장중 급락 반등) 상태
  a3Armed?: boolean;
  a3DipTriggered?: boolean;
  a3DipLow?: number | null;
  a3ActiveStopLow?: number | null;
  // B1 (강세 마감 익일 지속) 당일 단일 평가 여부
  b1EvaluatedToday?: boolean;
}

/** 동일 경과 시각(elapsed) 또는 직전 스냅샷 값을 조회한다. */
function lookupMinuteMetric(
  map: Record<number, number>,
  elapsed: number,
): number | null {
  if (map[elapsed] !== undefined) return map[elapsed]!;
  let bestKey = -1;
  for (const rawKey of Object.keys(map)) {
    const key = Number(rawKey);
    if (key <= elapsed && key > bestKey) bestKey = key;
  }
  return bestKey >= 0 ? map[bestKey]! : null;
}

/**
 * 확정된 1분봉과 5분 신호 봉만 사용한다.
 * VWAP은 1분봉 대표가격((고가+저가+종가)/3) 거래량 가중 평균으로 계산하며,
 * 당일 상태는 매일 초기화하고 일별 프로파일(dailyBars)은 거래일 간 유지한다.
 */
export function createIntradaySignalModel(request: IntradayRequest) {
  if (isLegacyIntradayStrategyId(request.strategyId)) {
    throw new Error(`폐기된 분봉 전략은 실행할 수 없습니다: ${request.strategyId}`);
  }

  let day = "";
  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  let openingVolume = 0;
  let openingCount = 0;
  let fired = false;
  let previousClose: number | null = null;
  let previousVwap: number | null = null;
  let prevSignalDayHigh: number | null = null;
  let weightedPrice = 0;
  let totalVolume = 0;
  let dayOpen: number | null = null;
  let dayHigh: number | null = null;
  let dayLow: number | null = null;
  let dayLastClose: number | null = null;
  let dayVolume = 0;
  let dayVolumeByMinute: Record<number, number> = {};
  let dayRangePctByMinute: Record<number, number> = {};
  let dailyBars: IntradayDailyProfile[] = [];

  // A1 상태
  let a1Armed = false;
  let a1Invalidated = false;
  let a1Touched = false;
  let a1PullbackHigh: number | null = null;
  let a1PullbackLow: number | null = null;
  let a1ActiveStopLow: number | null = null;

  // A3 상태
  let a3Armed = false;
  let a3DipTriggered = false;
  let a3DipLow: number | null = null;
  let a3ActiveStopLow: number | null = null;

  // B1 당일 1회 평가 플래그
  let b1EvaluatedToday = false;

  /** 직전 거래일 일별 프로파일을 기록하고 당일 전용 상태를 초기화한다. */
  const rollDay = (nextDay: string) => {
    if (day && dayOpen !== null && dayLastClose !== null && dayOpen > 0) {
      dailyBars.push({
        open: dayOpen,
        high: dayHigh ?? Math.max(dayOpen, dayLastClose),
        low: dayLow ?? Math.min(dayOpen, dayLastClose),
        close: dayLastClose,
        volume: dayVolume,
        volumeByMinute: { ...dayVolumeByMinute },
        rangePctByMinute: { ...dayRangePctByMinute },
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
    dayVolume = 0;
    dayVolumeByMinute = {};
    dayRangePctByMinute = {};
    rangeHigh = -Infinity;
    rangeLow = Infinity;
    openingVolume = 0;
    openingCount = 0;
    fired = false;
    previousClose = null;
    previousVwap = null;
    prevSignalDayHigh = null;
    weightedPrice = 0;
    totalVolume = 0;
    a1Armed = false;
    a1Invalidated = false;
    a1Touched = false;
    a1PullbackHigh = null;
    a1PullbackLow = null;
    a1ActiveStopLow = null;
    a3Armed = false;
    a3DipTriggered = false;
    a3DipLow = null;
    a3ActiveStopLow = null;
    b1EvaluatedToday = false;
  };

  return {
    checkpoint(): IntradaySignalCheckpoint {
      return {
        orbFired: fired,
        recoveryRemaining: 0,
        day,
        rangeHigh: Number.isFinite(rangeHigh) ? rangeHigh : null,
        rangeLow: Number.isFinite(rangeLow) ? rangeLow : null,
        openingVolume,
        openingCount,
        previousClose,
        previousVwap,
        prevSignalDayHigh,
        weightedPrice,
        totalVolume,
        dayOpen,
        dayHigh,
        dayLow,
        dayLastClose,
        dayVolume,
        dayVolumeByMinute: { ...dayVolumeByMinute },
        dayRangePctByMinute: { ...dayRangePctByMinute },
        dailyBars: dailyBars.map((d) => ({
          ...d,
          volumeByMinute: { ...d.volumeByMinute },
          rangePctByMinute: { ...d.rangePctByMinute },
        })),
        a1Armed,
        a1Invalidated,
        a1Touched,
        a1PullbackHigh,
        a1PullbackLow,
        a1ActiveStopLow,
        a3Armed,
        a3DipTriggered,
        a3DipLow,
        a3ActiveStopLow,
        b1EvaluatedToday,
      };
    },

    restore(checkpoint: IntradaySignalCheckpoint) {
      fired = checkpoint.orbFired;
      if (checkpoint.day === undefined) return;
      day = checkpoint.day;
      rangeHigh = checkpoint.rangeHigh ?? -Infinity;
      rangeLow = checkpoint.rangeLow ?? Infinity;
      openingVolume = checkpoint.openingVolume ?? 0;
      openingCount = checkpoint.openingCount ?? 0;
      previousClose = checkpoint.previousClose ?? null;
      previousVwap = checkpoint.previousVwap ?? null;
      prevSignalDayHigh = checkpoint.prevSignalDayHigh ?? null;
      weightedPrice = checkpoint.weightedPrice ?? 0;
      totalVolume = checkpoint.totalVolume ?? 0;
      dayOpen = checkpoint.dayOpen ?? null;
      dayHigh = checkpoint.dayHigh ?? null;
      dayLow = checkpoint.dayLow ?? null;
      dayLastClose = checkpoint.dayLastClose ?? null;
      dayVolume = checkpoint.dayVolume ?? 0;
      dayVolumeByMinute = { ...(checkpoint.dayVolumeByMinute ?? {}) };
      dayRangePctByMinute = { ...(checkpoint.dayRangePctByMinute ?? {}) };
      dailyBars = (checkpoint.dailyBars ?? []).map((d) => ({
        open: d.open,
        high: d.high,
        low: d.low,
        close: d.close,
        volume: d.volume ?? 0,
        volumeByMinute: { ...(d.volumeByMinute ?? {}) },
        rangePctByMinute: { ...(d.rangePctByMinute ?? {}) },
      }));
      a1Armed = checkpoint.a1Armed ?? false;
      a1Invalidated = checkpoint.a1Invalidated ?? false;
      a1Touched = checkpoint.a1Touched ?? false;
      a1PullbackHigh = checkpoint.a1PullbackHigh ?? null;
      a1PullbackLow = checkpoint.a1PullbackLow ?? null;
      a1ActiveStopLow = checkpoint.a1ActiveStopLow ?? null;
      a3Armed = checkpoint.a3Armed ?? false;
      a3DipTriggered = checkpoint.a3DipTriggered ?? false;
      a3DipLow = checkpoint.a3DipLow ?? null;
      a3ActiveStopLow = checkpoint.a3ActiveStopLow ?? null;
      b1EvaluatedToday = checkpoint.b1EvaluatedToday ?? false;
    },

    /** 포지션 완전 청산 시 A1·A3의 눌림/급락 트리거 상태만 초기화해 쿨다운 후 당일 재진입을 허용한다. */
    onPositionClosed() {
      a1Touched = false;
      a1PullbackHigh = null;
      a1PullbackLow = null;
      a1ActiveStopLow = null;
      a3DipTriggered = false;
      a3DipLow = null;
      a3ActiveStopLow = null;
    },

    /** 자본변동(분할·병합) 비율에 맞춰 가격(/ratio)과 거래량(*ratio) 프로파일을 동일 단위로 보정한다. */
    onCorporateAction(ratio: number) {
      if (!(ratio > 0) || ratio === 1) return;
      if (Number.isFinite(rangeHigh)) rangeHigh /= ratio;
      if (Number.isFinite(rangeLow)) rangeLow /= ratio;
      openingVolume *= ratio;
      if (previousClose !== null) previousClose /= ratio;
      if (previousVwap !== null) previousVwap /= ratio;
      if (prevSignalDayHigh !== null) prevSignalDayHigh /= ratio;
      // weightedPrice = sum(price * volume)이므로 totalVolume만 * ratio 하면 VWAP이 자동으로 / ratio 보정된다.
      totalVolume *= ratio;
      if (dayOpen !== null) dayOpen /= ratio;
      if (dayHigh !== null) dayHigh /= ratio;
      if (dayLow !== null) dayLow /= ratio;
      if (dayLastClose !== null) dayLastClose /= ratio;
      dayVolume *= ratio;
      for (const key of Object.keys(dayVolumeByMinute)) {
        dayVolumeByMinute[Number(key)] = dayVolumeByMinute[Number(key)]! * ratio;
      }
      if (a1PullbackHigh !== null) a1PullbackHigh /= ratio;
      if (a1PullbackLow !== null) a1PullbackLow /= ratio;
      if (a1ActiveStopLow !== null) a1ActiveStopLow /= ratio;
      if (a3DipLow !== null) a3DipLow /= ratio;
      if (a3ActiveStopLow !== null) a3ActiveStopLow /= ratio;
      dailyBars = dailyBars.map((d) => {
        const scaledVol: Record<number, number> = {};
        for (const key of Object.keys(d.volumeByMinute)) {
          scaledVol[Number(key)] = d.volumeByMinute[Number(key)]! * ratio;
        }
        return {
          open: d.open / ratio,
          high: d.high / ratio,
          low: d.low / ratio,
          close: d.close / ratio,
          volume: d.volume * ratio,
          volumeByMinute: scaledVol,
          // rangePct = (high - low) / open * 100은 분할 비율에 불변이다.
          rangePctByMinute: { ...d.rangePctByMinute },
        };
      });
    },

    /** 누적된 완료 거래일 프로파일 수를 반환한다(워밍업 충족 여부 점검용). */
    completedDailyBarCount(): number {
      return dailyBars.length;
    },

    /** A2(오프닝 레인지 돌파)의 동적 익절 목표(%)를 반환한다. */
    a2TakeProfitPct(): number | null {
      if (request.strategyId !== "intraday-opening-range-breakout") return null;
      if (
        dayOpen === null ||
        dayOpen <= 0 ||
        !Number.isFinite(rangeHigh) ||
        !Number.isFinite(rangeLow)
      ) {
        return request.parameters.takeProfitPct;
      }
      const rangePct = ((rangeHigh - rangeLow) / dayOpen) * 100;
      return Math.min(
        request.parameters.takeProfitPct,
        rangePct * request.parameters.takeProfitRangeMultiple,
      );
    },

    /** 당일 A2 시초 범위 분봉이 누락되어 진입 판단이 불가능했는지 반환한다. */
    isOrbOpeningIncomplete(): boolean {
      return (
        request.strategyId === "intraday-opening-range-breakout" &&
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
      dayVolume += bar.volume;

      // 전 전략 공통 VWAP 산식: 1분봉 대표가격((고가+저가+종가)/3) 거래량 가중 평균
      weightedPrice += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
      totalVolume += bar.volume;

      const elapsed =
        ((((bar.endMs / 60_000 + 540) % 1440) + 1440) % 1440) - 540;

      if (elapsed > 0 && elapsed % 5 === 0) {
        dayVolumeByMinute[elapsed] = dayVolume;
        dayRangePctByMinute[elapsed] =
          dayOpen > 0 ? ((dayHigh - dayLow) / dayOpen) * 100 : 0;
      }

      // 전략별 1분봉 상태 갱신
      if (request.strategyId === "intraday-vwap-pullback-reclaim") {
        if (
          !a1Invalidated &&
          elapsed >= request.parameters.entryStartMinutes &&
          dayOpen > 0 &&
          dayHigh >= dayOpen * (1 + request.parameters.minExcursionPct / 100)
        ) {
          a1Armed = true;
        }
      } else if (request.strategyId === "intraday-opening-range-breakout") {
        if (elapsed <= request.parameters.openingMinutes) {
          rangeHigh = Math.max(rangeHigh, bar.high);
          rangeLow = Math.min(rangeLow, bar.low);
          openingVolume += bar.volume;
          openingCount++;
        }
      } else if (request.strategyId === "intraday-dip-reclaim") {
        if (
          dayOpen > 0 &&
          dayHigh >= dayOpen * (1 + request.parameters.minExcursionPct / 100)
        ) {
          a3Armed = true;
        }
        if (a3Armed && dayHigh > 0) {
          const dipPct = ((dayHigh - bar.low) / dayHigh) * 100;
          if (dipPct >= request.parameters.dipFromHighPct) {
            a3DipTriggered = true;
            a3DipLow = a3DipLow === null ? bar.low : Math.min(a3DipLow, bar.low);
          }
        }
      }

      if (!signalBar) return none();

      const close = signalBar.close;
      const vwap = totalVolume > 0 ? weightedPrice / totalVolume : close;
      const isNewDayHigh =
        prevSignalDayHigh !== null && signalBar.high > prevSignalDayHigh;

      let decision: IntradaySignalDecision = none();

      // A1. VWAP 눌림 회복
      if (request.strategyId === "intraday-vwap-pullback-reclaim") {
        const {
          entryStartMinutes,
          entryDeadlineMinutes,
          pullbackToleranceBps,
          maxDipFromHighPct,
        } = request.parameters;
        const exit: IntradaySignal["reason"] | null =
          a1ActiveStopLow !== null && close < a1ActiveStopLow
            ? "STOP_LOSS"
            : null;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        if (
          !a1Invalidated &&
          a1Armed &&
          elapsed >= entryStartMinutes &&
          elapsed <= entryDeadlineMinutes
        ) {
          if (close < dayOpen || (a1Touched && close < vwap * (1 - 0.005))) {
            a1Invalidated = true;
            a1Touched = false;
            a1PullbackHigh = null;
            a1PullbackLow = null;
          } else if (!a1Touched) {
            if (
              signalBar.low <= vwap * (1 + pullbackToleranceBps / 10_000) &&
              close >= dayOpen &&
              close >= vwap * (1 - 0.005)
            ) {
              a1Touched = true;
              a1PullbackHigh = signalBar.high;
              a1PullbackLow = signalBar.low;
            }
          } else {
            a1PullbackLow =
              a1PullbackLow === null
                ? signalBar.low
                : Math.min(a1PullbackLow, signalBar.low);
            if (
              close > vwap &&
              a1PullbackHigh !== null &&
              close > a1PullbackHigh
            ) {
              const dipPct =
                dayHigh > 0 && a1PullbackLow !== null
                  ? ((dayHigh - a1PullbackLow) / dayHigh) * 100
                  : 0;
              // A1은 maxDipFromHighPct 미만(<)으로 A3(>=)과 경계를 완전 배타 분리한다.
              if (allowEntry && dipPct < maxDipFromHighPct) {
                if (signalBar.volume > 0) {
                  a1ActiveStopLow = a1PullbackLow;
                  entry = "VWAP_PULLBACK";
                } else {
                  volumeRejected = true;
                }
              }
            }
          }
        }
        decision = { entry, exit, volumeRejected };
      }

      // A2. 오프닝 레인지 돌파
      else if (request.strategyId === "intraday-opening-range-breakout") {
        const {
          openingMinutes,
          breakoutBufferBps,
          minRangePct,
          maxRangePct,
          breakoutVolumeMultiple,
          entryDeadlineMinutes,
        } = request.parameters;
        const eligible =
          elapsed > openingMinutes &&
          openingCount === openingMinutes &&
          dayOpen > 0;
        const rangePct = eligible ? ((rangeHigh - rangeLow) / dayOpen) * 100 : 0;
        const rangeOk = rangePct >= minRangePct && rangePct <= maxRangePct;
        const threshold = rangeHigh * (1 + breakoutBufferBps / 10_000);
        const exit: IntradaySignal["reason"] | null =
          eligible && close < (rangeHigh + rangeLow) / 2 ? "ORB_V2" : null;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        if (
          eligible &&
          rangeOk &&
          elapsed <= entryDeadlineMinutes &&
          !fired &&
          close > threshold
        ) {
          // 첫 돌파 5분봉에서 거래량 성패와 무관하게 orbFired를 즉시 소모해 뒤늦은 추격 진입을 차단한다.
          fired = true;
          const openingAvgPerMin = openingVolume / openingCount;
          const barVolumePerMin = signalBar.volume / 5;
          const volumeOk =
            signalBar.volume > 0 &&
            openingAvgPerMin > 0 &&
            barVolumePerMin >= openingAvgPerMin * breakoutVolumeMultiple;
          if (allowEntry && volumeOk) {
            entry = "ORB_V2";
          } else if (allowEntry && !volumeOk) {
            volumeRejected = true;
          }
        }
        decision = { entry, exit, volumeRejected };
      }

      // A3. 장중 급락 반등
      else if (request.strategyId === "intraday-dip-reclaim") {
        const { entryDeadlineMinutes } = request.parameters;
        const exit: IntradaySignal["reason"] | null =
          a3ActiveStopLow !== null && close < a3ActiveStopLow
            ? "STOP_LOSS"
            : null;
        const crossedUpVwap =
          previousClose !== null &&
          previousVwap !== null &&
          previousClose <= previousVwap &&
          close > vwap;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        if (
          allowEntry &&
          a3Armed &&
          a3DipTriggered &&
          elapsed <= entryDeadlineMinutes &&
          crossedUpVwap &&
          close >= dayOpen
        ) {
          if (signalBar.volume > 0) {
            a3ActiveStopLow = a3DipLow;
            entry = "DIP_RECLAIM";
          } else {
            volumeRejected = true;
          }
        }
        decision = { entry, exit, volumeRejected };
      }

      // B1. 강세 마감 익일 지속
      else if (request.strategyId === "intraday-strong-close-continuation") {
        const {
          dayReturnMinPct,
          closePositionMin,
          volumeLookbackDays,
          volumeSurgeMultiple,
          entryStartMinutes,
        } = request.parameters;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        // entryStartMinutes 직후 확정되는 단일 5분봉 1회만 평가한다.
        if (elapsed >= entryStartMinutes + 5 && !b1EvaluatedToday) {
          b1EvaluatedToday = true;
          if (dailyBars.length >= volumeLookbackDays) {
            const prevClose = dailyBars.at(-1)!.close;
            const dayReturnPct =
              prevClose > 0 ? ((close - prevClose) / prevClose) * 100 : -Infinity;
            const isBullishDay = close > dayOpen;
            const dayRange = dayHigh - dayLow;
            const closePosition =
              dayRange > 0 ? (close - dayLow) / dayRange : 0;

            const priceReady =
              allowEntry &&
              dayReturnPct >= dayReturnMinPct &&
              isBullishDay &&
              closePosition >= closePositionMin;

            let volSum = 0;
            let volDays = 0;
            for (
              let i = dailyBars.length - volumeLookbackDays;
              i < dailyBars.length;
              i++
            ) {
              const v = lookupMinuteMetric(
                dailyBars[i]!.volumeByMinute,
                elapsed,
              );
              if (v !== null && v > 0) {
                volSum += v;
                volDays++;
              }
            }
            const avgCumVol =
              volDays === volumeLookbackDays ? volSum / volDays : null;
            const volumeOk =
              avgCumVol !== null &&
              avgCumVol > 0 &&
              dayVolume >= avgCumVol * volumeSurgeMultiple;

            if (priceReady && volumeOk) {
              entry = "STRONG_CLOSE";
            } else if (priceReady && !volumeOk) {
              volumeRejected = true;
            }
          }
        }
        decision = { entry, exit: null, volumeRejected };
      }

      // B2. 추세 눌림 스윙
      else if (request.strategyId === "intraday-trend-pullback-swing") {
        const {
          pullbackMinPct,
          pullbackMaxPct,
          entryStartMinutes,
          entryDeadlineMinutes,
        } = request.parameters;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        if (
          allowEntry &&
          dailyBars.length >= 5 &&
          elapsed >= entryStartMinutes &&
          elapsed <= entryDeadlineMinutes
        ) {
          let prev5dHigh = -Infinity;
          for (let i = dailyBars.length - 5; i < dailyBars.length; i++) {
            prev5dHigh = Math.max(prev5dHigh, dailyBars[i]!.high);
          }
          const dropPct =
            prev5dHigh > 0 ? ((prev5dHigh - close) / prev5dHigh) * 100 : -Infinity;
          const priceReady =
            dropPct >= pullbackMinPct &&
            dropPct <= pullbackMaxPct &&
            close > vwap &&
            isNewDayHigh;
          if (priceReady && signalBar.volume > 0) {
            entry = "TREND_PULLBACK";
          } else if (priceReady) {
            volumeRejected = true;
          }
        }
        decision = { entry, exit: null, volumeRejected };
      }

      // B3. 변동성 확장 추종 스윙
      else if (request.strategyId === "intraday-volatility-expansion-swing") {
        const {
          compressionRatio,
          rangeExpansionMultiple,
          entryStartMinutes,
          entryDeadlineMinutes,
        } = request.parameters;
        let entry: IntradaySignal["reason"] | null = null;
        let volumeRejected = false;

        if (
          allowEntry &&
          dailyBars.length >= 20 &&
          elapsed >= entryStartMinutes &&
          elapsed <= entryDeadlineMinutes
        ) {
          const dayRangePct = (d: IntradayDailyProfile) =>
            d.open > 0 ? ((d.high - d.low) / d.open) * 100 : 0;
          let sum5 = 0;
          for (let i = dailyBars.length - 5; i < dailyBars.length; i++) {
            sum5 += dayRangePct(dailyBars[i]!);
          }
          let sum20 = 0;
          for (let i = dailyBars.length - 20; i < dailyBars.length; i++) {
            sum20 += dayRangePct(dailyBars[i]!);
          }
          const avgRange5 = sum5 / 5;
          const avgRange20 = sum20 / 20;
          const compressed =
            avgRange20 > 0 && avgRange5 / avgRange20 <= compressionRatio;

          const todayRangePct =
            dayOpen > 0 ? ((dayHigh - dayLow) / dayOpen) * 100 : 0;
          let sameMinSum = 0;
          let sameMinDays = 0;
          for (let i = dailyBars.length - 5; i < dailyBars.length; i++) {
            const r = lookupMinuteMetric(
              dailyBars[i]!.rangePctByMinute,
              elapsed,
            );
            if (r !== null && r > 0) {
              sameMinSum += r;
              sameMinDays++;
            }
          }
          const avgSameMin5 = sameMinDays === 5 ? sameMinSum / 5 : null;
          const expanded =
            avgSameMin5 !== null &&
            avgSameMin5 > 0 &&
            todayRangePct >= avgSameMin5 * rangeExpansionMultiple;

          const bullish = close > dayOpen && close > vwap && isNewDayHigh;
          const priceReady = compressed && expanded && bullish;
          if (priceReady && signalBar.volume > 0) {
            entry = "VOL_EXPANSION";
          } else if (priceReady) {
            volumeRejected = true;
          }
        }
        decision = { entry, exit: null, volumeRejected };
      }

      previousClose = close;
      previousVwap = vwap;
      prevSignalDayHigh = dayHigh;
      return decision;
    },
  };
}
