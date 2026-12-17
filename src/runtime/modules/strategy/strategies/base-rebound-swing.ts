import { z } from "zod";
import type { OrderIntent } from "../../backtest/domain/types.js";
import type {
  StrategyBarContext,
  StrategyDecision,
  TradingStrategy,
} from "../domain/strategy.js";
import {
  entryAllowed,
  entryFilterParameters,
  newEntryFilter,
  scaleEntryFilter,
  updateEntryFilter,
  type EntryFilterState,
} from "./shared/entry-filters.js";
import {
  newAtr,
  scaleAtr,
  updateAtr,
  type AtrState,
} from "./shared/indicators.js";
import { weightCappedQuantity } from "./shared/position-sizing.js";
import {
  holdLimitReached,
  newHolding,
  scaleHoldingPrices,
  type HoldingState,
} from "./shared/trailing-stop.js";

/**
 * 바닥 다지기 반등 스윙 전략.
 *
 * 고점 대비 일정 폭 이상 하락한 뒤 1차 저점보다 높은 2차 저점 구간에서
 * 좁은 박스권으로 바닥을 다지고, 종가가 바닥 종가 최고치를 양봉으로 돌파할 때
 * 진입한다. 동시 매수 신호는 시가총액(누락 시 최근 평균 추정 거래대금) 높은 순으로
 * 선별하며, 초기 고정 손절 후 수익권에서는 추적 손절과 최대 보유 봉 수로 청산한다.
 */
export const baseReboundSwingParameters = z
  .object({
    ...entryFilterParameters,
    trendSmaBars: z
      .number()
      .int()
      .refine((n) => n === 0 || (n >= 2 && n <= 400))
      .default(0)
      .meta({
        title: "추세 이동평균 봉 수",
        description:
          "종가가 이 단순이동평균 위일 때만 진입합니다. 바닥 반등 전략 기본값은 0(필터 끔)입니다.",
      }),
    dropLookbackBars: z.number().int().min(10).max(250).default(40).meta({
      title: "하락·바닥 탐색 봉 수",
      description:
        "직전 고점, 1차 저점, 중간 반등과 바닥 구간을 탐색할 최근 거래일 수입니다.",
    }),
    minDropPercent: z.number().min(3).max(80).default(12).meta({
      title: "최소 하락률 (%)",
      description:
        "탐색 구간 최고가 대비 바닥 최저가가 최소 이 비율(%) 이상 하락해야 합니다.",
    }),
    maxDropPercent: z.number().min(0).max(95).default(50).meta({
      title: "최대 하락률 (%)",
      description:
        "탐색 구간 최고가 대비 과도한 폭락 종목을 제외하는 상한(%)입니다. 0이면 상한을 끕니다.",
    }),
    minBouncePercent: z.number().min(0).max(50).default(5).meta({
      title: "중간 반등 최소폭 (%)",
      description:
        "1차 저점 이후 바닥 구간 전까지 최소 이 비율(%) 이상 반등한 뒤 더 높은 2차 저점에서 바닥을 다져야 합니다. 0이면 2차 저점 조건을 끕니다.",
    }),
    lowTolerancePercent: z.number().min(0).max(10).default(0).meta({
      title: "2차 저점 허용 오차 (%)",
      description:
        "바닥 최저가가 1차 저점보다 이 비율(%) 이내로 낮아도 2차 저점으로 인정합니다. 0이면 1차 저점 이상을 유지해야 합니다.",
    }),
    baseBars: z.number().int().min(3).max(20).default(3).meta({
      title: "바닥 다지기 봉 수",
      description:
        "돌파 직전 가격 변동이 수축된 상태로 버텨야 하는 최소 연속 거래일 수입니다.",
    }),
    maxBaseRangePercent: z.number().min(1).max(30).default(7).meta({
      title: "바닥 누적 박스폭 상한 (%)",
      description:
        "바닥 다지기 기간 전체의 (최고가 − 최저가) ÷ 최저가 비율 상한(%)입니다.",
    }),
    maxDailyMovePercent: z.number().min(0.5).max(20).default(5).meta({
      title: "바닥 일간 등락률 상한 (%)",
      description:
        "바닥 다지기 기간 내 매 거래일 종가 등락률의 절댓값 상한(%)입니다.",
    }),
    atrPeriod: z.number().int().min(2).max(100).default(14).meta({
      title: "변동성(ATR) 계산 기간",
      description:
        "바닥 변동성 수축 여부를 판정할 기준 ATR 계산 봉 수입니다.",
    }),
    maxBaseVolatilityRatio: z.number().min(0).max(5).default(0.85).meta({
      title: "바닥 변동성 수축 비율 (ATR 배수)",
      description:
        "바닥 구간 평균 일중 진폭(고가 − 저가)이 직전 ATR의 이 배수 이하일 때만 진입합니다. 0이면 수축 조건을 끕니다.",
    }),
    maxBreakoutReturnPercent: z.number().min(1).max(30).default(8).meta({
      title: "돌파 당일 최대 상승률 (%)",
      description:
        "바닥 종가 최고치 돌파 당일 상승률이 이 비율(%)을 넘으면 과열 추격을 피하기 위해 진입하지 않습니다.",
    }),
    stopLossPercent: z.number().min(1).max(30).default(5).meta({
      title: "초기 손절 폭 (%)",
      description:
        "실제 평균 진입가 대비 종가가 이 비율(%) 이상 하락하면 손절합니다.",
    }),
    trailActivationPercent: z.number().min(0).max(50).default(6).meta({
      title: "추적 손절 활성화 수익률 (%)",
      description:
        "보유 중 최고 종가가 평균 진입가 대비 이 비율(%) 이상 오르면 추적 손절을 활성화합니다. 0이면 진입 직후부터 추적합니다.",
    }),
    trailStopPercent: z.number().min(1).max(30).default(7).meta({
      title: "추적 손절 폭 (%)",
      description:
        "추적 손절 활성화 후 보유 중 최고 종가 대비 이 비율(%) 이상 하락하면 이익을 확정합니다.",
    }),
    maxHoldBars: z.number().int().min(1).max(10_000).default(40).meta({
      title: "최대 보유 봉 수",
      description:
        "이 거래일 수를 채우면 신호와 무관하게 청산합니다. 일봉 기준 40은 약 2달입니다.",
    }),
    maxConcurrentPositions: z.number().int().min(1).max(200).default(10).meta({
      title: "전략 최대 동시 보유 종목 수",
      description:
        "동시 진입 신호가 많을 때 시가총액 우선순위로 선별해 유지할 최대 종목 수입니다.",
    }),
    maxPositionWeightPercent: z.number().min(1).max(100).default(10).meta({
      title: "종목당 비중 상한 (%)",
      description: "신호봉 종가 기준 종목당 자본 비중 상한(%)입니다.",
    }),
  })
  .superRefine((value, ctx) => {
    if (value.maxDropPercent > 0 && value.maxDropPercent <= value.minDropPercent) {
      ctx.addIssue({
        code: "custom",
        path: ["maxDropPercent"],
        message: "최대 하락률은 최소 하락률보다 커야 합니다",
      });
    }
    const minWindow = value.baseBars + (value.minBouncePercent > 0 ? 4 : 2);
    if (value.dropLookbackBars < minWindow) {
      ctx.addIssue({
        code: "custom",
        path: ["dropLookbackBars"],
        message: `하락·바닥 탐색 봉 수는 최소 ${minWindow} 이상이어야 합니다`,
      });
    }
  });

export type BaseReboundSwingParameters = z.infer<
  typeof baseReboundSwingParameters
>;

/** 최근 봉 가격 이력 항목 — 자본변동 시 비율 보정 대상 */
interface PriceBarSnapshot {
  open: number;
  high: number;
  low: number;
  close: number;
}

interface SymbolState {
  recentBars: PriceBarSnapshot[];
  atr: AtrState;
  holding: HoldingState;
  entryFilter: EntryFilterState;
}

export interface BaseReboundSwingState {
  readonly bySymbol: Map<string, SymbolState>;
}

const CASH_UTILIZATION_BUFFER = 0.95;

function getSymbolState(
  state: BaseReboundSwingState,
  symbol: string,
): SymbolState {
  let symbolState = state.bySymbol.get(symbol);
  if (!symbolState) {
    symbolState = {
      recentBars: [],
      atr: newAtr(),
      holding: newHolding(),
      entryFilter: newEntryFilter(),
    };
    state.bySymbol.set(symbol, symbolState);
  }
  return symbolState;
}

/** 시가총액 문자열을 양의 BigInt로 파싱한다. 누락·비정상 값은 null. */
function parsePositiveMarketCap(raw: string | null | undefined): bigint | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = BigInt(raw);
  return value > 0n ? value : null;
}

/** 최근 평균 추정 거래대금(원) — 시가총액 누락·동률 시 보조 우선순위로 사용한다. */
function averageTurnover(filter: EntryFilterState): number {
  if (filter.turnovers.length === 0 || filter.missing > 0) return 0;
  return filter.turnoverSum / filter.turnovers.length;
}

/**
 * 직전 확정 봉 이력(`priorBars`)과 오늘 봉(`bar`)으로 바닥 다지기·2차 저점·종가 돌파를 판정한다.
 * `priorBars`에는 오늘 봉이 포함되지 않으므로 look-ahead가 구조적으로 불가능하다.
 */
function matchesBaseReboundSetup(
  priorBars: readonly PriceBarSnapshot[],
  priorAtr: number | null,
  bar: PriceBarSnapshot,
  parameters: BaseReboundSwingParameters,
): boolean {
  if (priorBars.length < parameters.dropLookbackBars) return false;
  const window = priorBars.slice(-parameters.dropLookbackBars);
  const baseStart = window.length - parameters.baseBars;
  if (baseStart < 1) return false;

  // 1) 바닥 구간 통계 및 개별 일간 등락률 검사
  let baseHigh = -Infinity;
  let baseLow = Infinity;
  let baseCloseHigh = -Infinity;
  let baseRangeSum = 0;
  for (let i = baseStart; i < window.length; i += 1) {
    const current = window[i]!;
    const prev = window[i - 1]!;
    if (!(prev.close > 0)) return false;
    const dailyMovePct = (Math.abs(current.close - prev.close) / prev.close) * 100;
    if (dailyMovePct > parameters.maxDailyMovePercent) return false;

    if (current.high > baseHigh) baseHigh = current.high;
    if (current.low < baseLow) baseLow = current.low;
    if (current.close > baseCloseHigh) baseCloseHigh = current.close;
    baseRangeSum += current.high - current.low;
  }
  if (!(baseLow > 0)) return false;

  // 바닥 누적 박스폭 제한 — 3일 연속 소폭 하락 같은 누적 하락을 차단한다
  const baseRangePct = ((baseHigh - baseLow) / baseLow) * 100;
  if (baseRangePct > parameters.maxBaseRangePercent) return false;

  // 상대 변동성 수축 필터 (0이면 끔)
  if (parameters.maxBaseVolatilityRatio > 0) {
    if (priorAtr === null || !(priorAtr > 0)) return false;
    const avgBaseRange = baseRangeSum / parameters.baseBars;
    if (avgBaseRange > priorAtr * parameters.maxBaseVolatilityRatio) {
      return false;
    }
  }

  // 2) 선행 하락 폭 검사 (바닥 구간 이전의 최고가 기준)
  let peakHigh = -Infinity;
  let peakIdx = -1;
  for (let i = 0; i < baseStart; i += 1) {
    const candidateHigh = window[i]!.high;
    if (candidateHigh > peakHigh) {
      peakHigh = candidateHigh;
      peakIdx = i;
    }
  }
  if (!(peakHigh > 0) || peakIdx < 0) return false;
  const dropPct = ((peakHigh - baseLow) / peakHigh) * 100;
  if (dropPct < parameters.minDropPercent) return false;
  if (parameters.maxDropPercent > 0 && dropPct > parameters.maxDropPercent) {
    return false;
  }

  // 3) 방향 B: 1차 저점 → 중간 반등 → 더 높은 2차 저점(오른쪽 어깨) 확인
  if (parameters.minBouncePercent > 0) {
    // 고점 이후 바닥 직전까지 최소 2봉(1차 저점 + 중간 반등)이 있어야 한다
    if (peakIdx + 2 >= baseStart) return false;

    let firstLow = Infinity;
    let firstLowIdx = -1;
    for (let i = peakIdx + 1; i < baseStart - 1; i += 1) {
      const candidateLow = window[i]!.low;
      if (candidateLow < firstLow) {
        firstLow = candidateLow;
        firstLowIdx = i;
      }
    }
    if (!(firstLow > 0) || firstLowIdx < 0) return false;

    let bounceHigh = -Infinity;
    for (let i = firstLowIdx + 1; i < baseStart; i += 1) {
      const candidateHigh = window[i]!.high;
      if (candidateHigh > bounceHigh) bounceHigh = candidateHigh;
    }
    if (bounceHigh < firstLow * (1 + parameters.minBouncePercent / 100)) {
      return false;
    }
    if (baseLow < firstLow * (1 - parameters.lowTolerancePercent / 100)) {
      return false;
    }
    // 이미 중간 반등 고점을 넘어선 추격 구간은 바닥 눌림목이 아니다
    if (baseCloseHigh >= bounceHigh) return false;
  }

  // 4) 진입 B: 바닥 종가 최고치 양봉 돌파 + 과열 추격 차단
  if (bar.close <= baseCloseHigh) return false;
  if (bar.close <= bar.open) return false;
  const lastBaseClose = window[window.length - 1]!.close;
  if (!(lastBaseClose > 0)) return false;
  const breakoutReturnPct = ((bar.close - lastBaseClose) / lastBaseClose) * 100;
  if (breakoutReturnPct > parameters.maxBreakoutReturnPercent) return false;

  return true;
}

export const baseReboundSwingStrategy: TradingStrategy<
  BaseReboundSwingParameters,
  BaseReboundSwingState
> = {
  id: "base-rebound-swing",
  version: "1.0.0",
  name: "바닥 다지기 반등 스윙",
  description:
    "고점 대비 하락 후 1차 저점보다 높은 2차 저점에서 바닥을 다지고 종가가 바닥 종가 최고치를 양봉 돌파할 때 진입합니다. " +
    "동시 신호는 시가총액 높은 종목을 우선 선별하며, 초기 고정 손절 후 수익 구간에서는 추적 손절과 최대 보유 기간으로 청산합니다.",
  parameterSchema: baseReboundSwingParameters,
  historyLookbackBars: () => 1,
  dataRequirements: {
    priceWarmupBars: (parameters) =>
      Math.max(
        parameters.dropLookbackBars + 1,
        parameters.atrPeriod,
        parameters.trendSmaBars,
        parameters.minAverageTradingValueKrw > 0
          ? parameters.liquidityLookbackBars
          : 0,
      ),
    requiresCorporateActions: true,
  },

  initialize(): BaseReboundSwingState {
    return { bySymbol: new Map() };
  },

  onBars(
    context: StrategyBarContext,
    state: BaseReboundSwingState,
    parameters: BaseReboundSwingParameters,
  ): StrategyDecision {
    const orders: OrderIntent[] = [];
    // 심볼 사전순 고정 — 동률·재현성 기준을 일관되게 유지한다
    const sortedBars = [...context.bars.entries()].sort(([a], [b]) =>
      a < b ? -1 : 1,
    );

    // 1) 오늘 봉 반영 전 직전 ATR 스냅샷을 확보한 뒤 진입 필터·ATR 갱신
    const priorAtrBySymbol = new Map<string, number | null>();
    for (const [symbol, bar] of sortedBars) {
      const symbolState = getSymbolState(state, symbol);
      priorAtrBySymbol.set(symbol, symbolState.atr.atr);
      const held = (context.portfolio.positions.get(symbol)?.quantity ?? 0) > 0;
      updateEntryFilter(
        symbolState.entryFilter,
        bar.close,
        bar.volume,
        held,
        parameters,
      );
      updateAtr(symbolState.atr, bar, parameters.atrPeriod);
    }

    if (context.activeUniverseSymbols !== null) {
      for (const [symbol, symbolState] of state.bySymbol) {
        if (!context.activeUniverseSymbols.has(symbol)) {
          symbolState.holding.pendingEntry = false;
        }
      }
    }

    // 2) 청산 — 보유 종목의 초기 손절·추적 손절·보유 기간 만료 판정
    for (const [symbol, bar] of sortedBars) {
      const symbolState = getSymbolState(state, symbol);
      const position = context.portfolio.positions.get(symbol);

      if (!position || position.quantity <= 0) {
        symbolState.holding.exitPending = false;
        continue;
      }

      symbolState.holding.pendingEntry = false;
      symbolState.holding.barsHeld += 1;
      if (symbolState.holding.exitPending) continue;

      // 체결 확인 첫 봉에 실제 평균 진입가 기준으로 초기 손절선을 고정한다
      if (symbolState.holding.stopLevel === null) {
        symbolState.holding.stopLevel =
          position.avgEntryPrice * (1 - parameters.stopLossPercent / 100);
        symbolState.holding.highestClose = position.avgEntryPrice;
      }

      if (
        symbolState.holding.highestClose === null ||
        bar.close > symbolState.holding.highestClose
      ) {
        symbolState.holding.highestClose = bar.close;
      }

      // 수익이 활성화 기준 이상이면 고점 대비 추적 손절선을 위로만 끌어올린다
      const activationPrice =
        position.avgEntryPrice * (1 + parameters.trailActivationPercent / 100);
      if (symbolState.holding.highestClose >= activationPrice) {
        const trailingLevel =
          symbolState.holding.highestClose *
          (1 - parameters.trailStopPercent / 100);
        symbolState.holding.stopLevel = Math.max(
          symbolState.holding.stopLevel,
          trailingLevel,
        );
      }

      const stop = symbolState.holding.stopLevel;
      const reason =
        bar.close < stop
          ? bar.close > position.avgEntryPrice
            ? "TRAIL_STOP"
            : "STOP"
          : holdLimitReached(symbolState.holding, parameters.maxHoldBars)
            ? "TIME"
            : null;
      if (reason !== null) {
        orders.push({
          symbol,
          side: "SELL",
          quantity: position.quantity,
          reason,
        });
        symbolState.holding.exitPending = true;
      }
    }

    // 3) 진입 후보 수집 (오늘 봉을 recentBars에 넣기 전에 판정)
    let occupiedPositions = 0;
    for (const position of context.portfolio.positions.values()) {
      if (position.quantity > 0) occupiedPositions += 1;
    }

    interface EntryCandidate {
      readonly symbol: string;
      readonly close: number;
      readonly marketCap: bigint | null;
      readonly turnover: number;
      readonly entryAtr: number | null;
    }
    const candidates: EntryCandidate[] = [];

    for (const [symbol, bar] of sortedBars) {
      const symbolState = getSymbolState(state, symbol);
      if (
        context.tradableSymbols !== null &&
        !context.tradableSymbols.has(symbol)
      ) {
        symbolState.holding.pendingEntry = false;
        continue;
      }

      const position = context.portfolio.positions.get(symbol);
      if (position && position.quantity > 0) continue;

      if (symbolState.holding.pendingEntry) {
        symbolState.holding.pendingEntry = false;
      }

      if (!entryAllowed(symbolState.entryFilter, bar.close, parameters)) {
        continue;
      }

      const priorAtr = priorAtrBySymbol.get(symbol) ?? null;
      if (!matchesBaseReboundSetup(symbolState.recentBars, priorAtr, bar, parameters)) {
        continue;
      }

      candidates.push({
        symbol,
        close: bar.close,
        marketCap: parsePositiveMarketCap(
          context.selectionMetric(symbol)?.marketCapKrw,
        ),
        turnover: averageTurnover(symbolState.entryFilter),
        entryAtr: priorAtr ?? symbolState.atr.atr,
      });
    }

    // 4) 시가총액 높은 순(누락·동률 시 최근 평균 거래대금 순)으로 남은 슬롯·현금 내 선별
    let remainingSlots = Math.max(
      0,
      parameters.maxConcurrentPositions - occupiedPositions,
    );
    if (candidates.length > 0 && remainingSlots > 0) {
      candidates.sort((a, b) => {
        if (a.marketCap !== null && b.marketCap !== null) {
          if (a.marketCap !== b.marketCap) return a.marketCap > b.marketCap ? -1 : 1;
        } else if (a.marketCap !== null) {
          return -1;
        } else if (b.marketCap !== null) {
          return 1;
        }
        if (a.turnover !== b.turnover) return b.turnover - a.turnover;
        return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
      });

      let availableCash = Math.max(
        0,
        context.portfolio.cash * CASH_UTILIZATION_BUFFER,
      );
      for (const candidate of candidates) {
        if (remainingSlots <= 0) break;
        const capped = weightCappedQuantity(
          context.portfolio.equity,
          parameters.maxPositionWeightPercent,
          candidate.close,
        );
        const affordable =
          candidate.close > 0
            ? Math.floor(availableCash / candidate.close)
            : 0;
        const quantity = Math.min(capped, affordable);
        if (quantity < 1) continue;

        orders.push({
          symbol: candidate.symbol,
          side: "BUY",
          quantity,
          reason: "BASE_REBOUND",
        });
        availableCash -= quantity * candidate.close;
        remainingSlots -= 1;

        const symbolState = getSymbolState(state, candidate.symbol);
        symbolState.holding = newHolding();
        symbolState.holding.pendingEntry = true;
        symbolState.holding.entryAtr = candidate.entryAtr;
      }
    }

    // 5) 판정이 끝난 뒤 오늘 봉을 최근 가격 창에 적재한다
    const maxHistoryLength = parameters.dropLookbackBars + 1;
    for (const [symbol, bar] of sortedBars) {
      const symbolState = getSymbolState(state, symbol);
      symbolState.recentBars.push({
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      });
      while (symbolState.recentBars.length > maxHistoryLength) {
        symbolState.recentBars.shift();
      }
    }

    return { orders };
  },

  // 분할·병합 등 자본변동 시 누적 가격 창과 지표·손절선을 같은 비율로 조정한다.
  onCorporateAction(symbol, ratio, state) {
    const symbolState = state.bySymbol.get(symbol);
    if (symbolState === undefined) return;
    for (const bar of symbolState.recentBars) {
      bar.open /= ratio;
      bar.high /= ratio;
      bar.low /= ratio;
      bar.close /= ratio;
    }
    scaleAtr(symbolState.atr, ratio);
    scaleEntryFilter(symbolState.entryFilter, ratio);
    scaleHoldingPrices(symbolState.holding, ratio);
  },

  onForcedExit(symbol, state) {
    const symbolState = state.bySymbol.get(symbol);
    if (symbolState === undefined) return;
    symbolState.holding = newHolding();
  },
};
