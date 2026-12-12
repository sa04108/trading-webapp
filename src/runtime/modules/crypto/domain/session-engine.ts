import {
  cryptoBacktestRequestSchema,
  cryptoCandleSchema,
  cryptoRequestMarkets,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoBacktestResult,
  type CryptoCandle,
  type CryptoPaperHolding,
  type CryptoSignalReason,
  type CryptoTrade,
} from "../../../../shared/crypto.js";
import {
  createCryptoSignalModel,
  cryptoWarmupBars,
  type CryptoSignalCheckpoint,
} from "./signal-model.js";
import { floorCryptoQuantity, roundToUpbitTick, UPBIT_MIN_ORDER_KRW } from "./upbit-rules.js";

const utcDateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface CryptoPendingOrder {
  id: string;
  side: "BUY" | "SELL";
  reason: CryptoSignalReason;
  signalAtMs: number;
  /** 직전 확정 봉의 거래대금(KRW). 다음 봉 체결 시 참여율 상한 산정에 참고한다. */
  referenceTurnover: number;
  /** 변동성 타깃 등 동적 비중 전략이 산출한 매수 비중(%). 생략 시 요청의 allocationPct를 사용한다. */
  allocationPct?: number;
}

/**
 * 백테스트와 모의매매가 동일하게 사용하는 종목 단위 실행 상태.
 * 향후 2단계 하이브리드(다종목 슬롯) 확장 시 종목별 상태로 그대로 감쌀 수 있다.
 */
export interface CryptoSessionState {
  cash: number;
  holding: CryptoPaperHolding | null;
  pending: CryptoPendingOrder | null;
  lastBarMs: number | null;
  nextTradeSeq: number;
  lastExitAtMs: number | null;
  utcDay: string;
  dayStartEquity: number;
  dailyLossLocked: boolean;
  peakEquity: number;
  maxDrawdown: number;
  realizedPnl: number;
  totalFees: number;
  completedTrades: number;
  winningTrades: number;
  processedBars: number;
  /** 모의매매 재시작 시 지표 복원을 위해 유지하는 최근 확정 봉 슬라이스. */
  recentCandles: CryptoCandle[];
  signalCheckpoint?: CryptoSignalCheckpoint;
  // 다종목 포트폴리오 모드 상태다. 기존 단일 종목 체크포인트 호환을 위해 선택 항목으로 둔다.
  holdings?: Record<string, CryptoPaperHolding>;
  pendings?: Record<string, CryptoPendingOrder>;
  lastExitAtMsByMarket?: Record<string, number>;
  lastBarMsByMarket?: Record<string, number>;
  recentCandlesByMarket?: Record<string, CryptoCandle[]>;
  signalCheckpointsByMarket?: Record<string, CryptoSignalCheckpoint>;
}

export function initialCryptoSessionState(
  request: CryptoBacktestRequest,
  initialCash = request.initialCash,
): CryptoSessionState {
  return {
    cash: initialCash,
    holding: null,
    pending: null,
    lastBarMs: null,
    nextTradeSeq: 0,
    lastExitAtMs: null,
    utcDay: "",
    dayStartEquity: initialCash,
    dailyLossLocked: false,
    peakEquity: initialCash,
    maxDrawdown: 0,
    realizedPnl: 0,
    totalFees: 0,
    completedTrades: 0,
    winningTrades: 0,
    processedBars: 0,
    recentCandles: [],
  };
}

const DAY_MS = 86_400_000;

export interface AdvanceCryptoOptions {
  /** 이 시각(ms) 이하로 끝난 확정 봉만 처리한다. */
  throughMs?: number;
  /** 이 시각(ms) 이후 확정된 봉에서만 매매 신호를 만든다(이전 봉은 워밍업 전용). */
  signalAfterMs?: number;
  /** 자산 곡선 포인트를 수집할지 여부(백테스트 true, 모의매매 증분 false). */
  recordEquityCurve?: boolean;
  /** BTC 일봉 레짐 게이트(btcRegimeEmaDays > 0) 평가에 사용할 KRW-BTC 확정 일봉 목록. */
  btcDailyCandles?: readonly CryptoCandle[];
  /** BTC 상대강도 전략(crypto-btc-rs-breakout) 평가에 사용할 동일 타임프레임 KRW-BTC 확정 봉 목록. */
  btcCandles?: readonly CryptoCandle[];
}

export interface AdvanceCryptoOutput {
  state: CryptoSessionState;
  trades: CryptoTrade[];
  equityCurve: { tsMs: number; equity: number }[];
  warnings: string[];
}

/**
 * 대상 봉 종료 시각(barEndMs) 이하로 확정된 가장 최근 KRW-BTC 종가를 이진 탐색으로 반환한다.
 * 미래 봉을 참조하지 않으며 recentCandles 재생과 신규 봉 처리 양쪽에서 동일하게 동작한다.
 */
function buildBtcCloseLookup(
  btcCandles: readonly CryptoCandle[] | undefined,
): (barEndMs: number) => number | null {
  if (!btcCandles || btcCandles.length === 0) return () => null;
  const sorted = [...btcCandles]
    .filter((bar) => bar.market === "KRW-BTC")
    .sort((a, b) => a.endMs - b.endMs);
  if (sorted.length === 0) return () => null;
  return (barEndMs: number): number | null => {
    let lo = 0;
    let hi = sorted.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]!.endMs <= barEndMs) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found >= 0 ? sorted[found]!.close : null;
  };
}

/**
 * 직전 확정 UTC 일봉까지의 KRW-BTC 종가와 N일 EMA를 비교해 롱 진입 허용 여부를 반환한다.
 * 현재 봉이 속한 UTC 일자의 미확정 일봉은 절대 참조하지 않아 미래 정보 유출을 차단한다.
 */
function buildBtcDailyRegimeEvaluator(
  btcDailyCandles: readonly CryptoCandle[] | undefined,
  emaDays: number,
): (barStartMs: number) => boolean {
  if (emaDays <= 0) return () => true;
  if (!btcDailyCandles || btcDailyCandles.length === 0) return () => false;

  const sorted = [...btcDailyCandles].sort((a, b) => a.endMs - b.endMs);
  const checkpoints: { finalizedAtMs: number; bullish: boolean }[] = [];
  const k = 2 / (emaDays + 1);
  let ema = 0;
  let count = 0;
  for (const dayBar of sorted) {
    count++;
    ema = count === 1 ? dayBar.close : ema + k * (dayBar.close - ema);
    if (count >= emaDays) {
      checkpoints.push({ finalizedAtMs: dayBar.endMs, bullish: dayBar.close > ema });
    }
  }
  if (checkpoints.length === 0) return () => false;

  let cursor = -1;
  return (barStartMs: number): boolean => {
    const dayStartMs = Math.floor(barStartMs / DAY_MS) * DAY_MS;
    while (cursor + 1 < checkpoints.length && checkpoints[cursor + 1]!.finalizedAtMs <= dayStartMs) {
      cursor++;
    }
    return cursor >= 0 ? checkpoints[cursor]!.bullish : false;
  };
}

/**
 * 확정된 캔들 시퀀스를 상태에 순서대로 반영한다.
 * 백테스트와 모의매매가 정확히 같은 진입·청산·체결·비용·리스크 규칙을 공유한다.
 */
export function advanceCryptoSession(
  rawRequest: CryptoBacktestRequest,
  inputState: CryptoSessionState,
  inputCandles: readonly CryptoCandle[],
  options: AdvanceCryptoOptions = {},
): AdvanceCryptoOutput {
  const request = cryptoBacktestRequestSchema.parse(rawRequest);
  if (request.mode === "PORTFOLIO") {
    return advanceCryptoPortfolioSession(request, inputState, inputCandles, options);
  }
  const unitMs = CRYPTO_TIMEFRAME_MS[request.timeframe];
  const state = structuredClone(inputState);
  const trades: CryptoTrade[] = [];
  const equityCurve: { tsMs: number; equity: number }[] = [];
  const warnings: string[] = [];

  const throughMs = options.throughMs ?? Number.POSITIVE_INFINITY;
  const signalAfterMs = options.signalAfterMs ?? Number.NEGATIVE_INFINITY;
  const recordCurve = options.recordEquityCurve ?? false;

  const candles = inputCandles
    .map((c) => cryptoCandleSchema.parse(c))
    .filter((c) => c.market === request.market && c.endMs <= throughMs)
    .sort((a, b) => a.endMs - b.endMs);

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i]!;
    if (bar.endMs - bar.startMs !== unitMs) {
      throw new Error(`캔들 주기가 요청(${request.timeframe})과 다릅니다: ${bar.market}`);
    }
    if (bar.high < Math.max(bar.open, bar.close, bar.low) || bar.low > Math.min(bar.open, bar.close)) {
      throw new Error(`잘못된 캔들 OHLC 값: ${bar.market} ${bar.startMs}`);
    }
    if (i > 0 && bar.endMs === candles[i - 1]!.endMs) {
      throw new Error(`중복된 캔들이 있습니다: ${bar.market} ${bar.endMs}`);
    }
    if (state.lastBarMs !== null && bar.endMs <= state.lastBarMs) {
      throw new Error(`이미 처리한 이전 시각의 캔들이 있습니다: ${bar.endMs}`);
    }
  }

  const lookupBtcClose = buildBtcCloseLookup(options.btcCandles);

  // 기존 최근 봉으로 롤링 지표 상태를 복원한다.
  const signalModel = createCryptoSignalModel(request);
  for (const prior of state.recentCandles) {
    signalModel.onCandle(prior, false, { btcClose: lookupBtcClose(prior.endMs) });
  }
  if (state.signalCheckpoint) {
    signalModel.restore(state.signalCheckpoint);
  }

  const keepLimit = cryptoWarmupBars(request) + 4;
  const feeRate = request.execution.feeBps / 10_000;
  const slipRate = request.execution.slippageBps / 10_000;
  const maxParticipationRate = request.execution.maxParticipationPct / 100;
  const params = request.parameters;
  const isRegimeBullish = buildBtcDailyRegimeEvaluator(
    options.btcDailyCandles,
    params.btcRegimeEmaDays,
  );

  for (const bar of candles) {
    const barDay = utcDateOf(bar.startMs);
    if (state.utcDay !== barDay) {
      state.utcDay = barDay;
      state.dayStartEquity =
        state.cash + (state.holding ? state.holding.quantity * state.holding.lastPrice : 0);
      state.dailyLossLocked = false;
    }

    // 1. 이전 봉에서 예약된 주문을 현재 봉 시가 기준으로 체결한다.
    if (state.pending) {
      const order = state.pending;
      state.pending = null;
      if (order.side === "BUY" && !state.holding) {
        const slipped = bar.open * (1 + slipRate);
        const fillPrice = roundToUpbitTick(slipped, "BUY");
        const effectiveAllocPct = order.allocationPct ?? params.allocationPct;
        const allocBudget = state.cash * (effectiveAllocPct / 100);
        const liquidityCap =
          Math.min(order.referenceTurnover, bar.turnover) * maxParticipationRate;
        const maxGross = Math.min(allocBudget / (1 + feeRate), liquidityCap);
        const quantity = floorCryptoQuantity(maxGross / fillPrice);
        const gross = quantity * fillPrice;
        const fee = gross * feeRate;
        if (quantity > 0 && gross >= UPBIT_MIN_ORDER_KRW && gross + fee <= state.cash + 1e-6) {
          state.cash = Math.max(0, state.cash - gross - fee);
          state.totalFees += fee;
          state.holding = {
            market: request.market,
            quantity,
            averagePrice: fillPrice,
            cost: gross + fee,
            lastPrice: bar.close,
            enteredAtMs: bar.startMs,
            highestPrice: Math.max(fillPrice, bar.close),
          };
          trades.push({
            id: order.id,
            signalAtMs: order.signalAtMs,
            filledAtMs: bar.startMs,
            market: request.market,
            side: "BUY",
            quantity,
            price: fillPrice,
            fee,
            reason: order.reason,
            pnl: null,
          });
        } else {
          warnings.push(
            `${new Date(bar.startMs).toISOString()} 매수 주문 건너뜀: 최소 주문금액(5,000원) 또는 거래대금 상한 미달`,
          );
        }
      } else if (order.side === "SELL" && state.holding) {
        const slipped = bar.open * (1 - slipRate);
        const fillPrice = roundToUpbitTick(slipped, "SELL");
        const quantity = state.holding.quantity;
        const gross = quantity * fillPrice;
        if (gross >= UPBIT_MIN_ORDER_KRW) {
          const fee = gross * feeRate;
          const proceeds = gross - fee;
          const pnl = proceeds - state.holding.cost;
          state.cash += proceeds;
          state.totalFees += fee;
          state.realizedPnl += pnl;
          state.completedTrades++;
          if (pnl > 0) state.winningTrades++;
          state.lastExitAtMs = bar.startMs;
          state.holding = null;
          trades.push({
            id: order.id,
            signalAtMs: order.signalAtMs,
            filledAtMs: bar.startMs,
            market: request.market,
            side: "SELL",
            quantity,
            price: fillPrice,
            fee,
            reason: order.reason,
            pnl,
          });
        } else {
          warnings.push(
            `${new Date(bar.startMs).toISOString()} 매도 주문 건너뜀: 평가금액이 업비트 최소 주문금액(5,000원) 미만`,
          );
        }
      }
    }

    // 2. 보유 포지션 종가 평가 및 트레일링 고점 갱신
    if (state.holding) {
      state.holding.lastPrice = bar.close;
      if (bar.close > state.holding.highestPrice) {
        state.holding.highestPrice = bar.close;
      }
    }

    // 3. 확정 봉 기준 시그널 평가
    const tradingEnabled = bar.endMs > signalAfterMs;
    const decision = signalModel.onCandle(bar, tradingEnabled, {
      btcClose: lookupBtcClose(bar.endMs),
    });

    const equity = state.cash + (state.holding ? state.holding.quantity * bar.close : 0);
    if (
      params.dailyLossLimitPct > 0 &&
      state.dayStartEquity > 0 &&
      (equity / state.dayStartEquity - 1) * 100 <= -params.dailyLossLimitPct
    ) {
      state.dailyLossLocked = true;
    }

    // 4. 매매 허용 구간이면 청산 → 진입 순서로 다음 봉 주문 예약
    if (tradingEnabled) {
      if (state.holding && !state.pending) {
        const pnlPct = (bar.close / state.holding.averagePrice - 1) * 100;
        const drawdownFromHighPct = (bar.close / state.holding.highestPrice - 1) * 100;
        let exitReason: CryptoSignalReason | null = null;
        if (pnlPct <= -params.stopLossPct) {
          exitReason = "STOP_LOSS";
        } else if (params.trailingStopPct > 0 && drawdownFromHighPct <= -params.trailingStopPct) {
          exitReason = "TRAILING_STOP";
        } else if (params.takeProfitPct > 0 && pnlPct >= params.takeProfitPct) {
          exitReason = "TAKE_PROFIT";
        } else if (
          params.maxHoldingMinutes > 0 &&
          bar.endMs - state.holding.enteredAtMs >= params.maxHoldingMinutes * 60_000
        ) {
          exitReason = "MAX_HOLD";
        } else if (decision.exit) {
          exitReason = decision.exit;
        }
        if (exitReason) {
          state.pending = {
            id: `crypto-order-${++state.nextTradeSeq}`,
            side: "SELL",
            reason: exitReason,
            signalAtMs: bar.endMs,
            referenceTurnover: bar.turnover,
          };
        }
      } else if (
        !state.holding &&
        !state.pending &&
        !state.dailyLossLocked &&
        decision.entry &&
        isRegimeBullish(bar.startMs) &&
        (state.lastExitAtMs === null || bar.endMs >= state.lastExitAtMs + params.cooldownMinutes * 60_000)
      ) {
        const effectiveAllocPct = decision.allocationPctOverride ?? params.allocationPct;
        const budget = state.cash * (effectiveAllocPct / 100);
        if (budget / (1 + feeRate) >= UPBIT_MIN_ORDER_KRW) {
          state.pending = {
            id: `crypto-order-${++state.nextTradeSeq}`,
            side: "BUY",
            reason: decision.entry,
            signalAtMs: bar.endMs,
            referenceTurnover: bar.turnover,
            ...(decision.allocationPctOverride !== undefined
              ? { allocationPct: decision.allocationPctOverride }
              : {}),
          };
        }
      }
    }

    // 5. 성과 지표 및 최근 봉 슬라이스 갱신
    state.peakEquity = Math.max(state.peakEquity, equity);
    if (state.peakEquity > 0) {
      state.maxDrawdown = Math.max(state.maxDrawdown, (state.peakEquity - equity) / state.peakEquity);
    }
    if (recordCurve && tradingEnabled) {
      equityCurve.push({ tsMs: bar.endMs, equity });
    }
    state.processedBars++;
    state.lastBarMs = bar.endMs;
    state.recentCandles.push(bar);
    if (state.recentCandles.length > keepLimit) {
      state.recentCandles.shift();
    }
  }

  state.signalCheckpoint = signalModel.checkpoint();
  return { state, trades, equityCurve, warnings };
}

/**
 * 다종목 포트폴리오 모드에서 여러 마켓의 확정 캔들을 시각(endMs) 단위로 동기화해 실행한다.
 * 동일 시점에서는 매도 체결(현금·슬롯 회수)을 먼저 처리하고, 신규 진입은 거래대금 순으로 슬롯과 종목당 비중 상한 내에서 배정한다.
 */
function advanceCryptoPortfolioSession(
  request: CryptoBacktestRequest,
  inputState: CryptoSessionState,
  inputCandles: readonly CryptoCandle[],
  options: AdvanceCryptoOptions = {},
): AdvanceCryptoOutput {
  const markets = cryptoRequestMarkets(request);
  const marketSet = new Set(markets);
  const maxPositions = request.maxPositions ?? 5;
  const maxPositionWeightPct = request.maxPositionWeightPct ?? 20;
  const unitMs = CRYPTO_TIMEFRAME_MS[request.timeframe];
  const state = structuredClone(inputState);
  const trades: CryptoTrade[] = [];
  const equityCurve: { tsMs: number; equity: number }[] = [];
  const warnings: string[] = [];

  const throughMs = options.throughMs ?? Number.POSITIVE_INFINITY;
  const signalAfterMs = options.signalAfterMs ?? Number.NEGATIVE_INFINITY;
  const recordCurve = options.recordEquityCurve ?? false;

  const holdings: Record<string, CryptoPaperHolding> = state.holdings ? { ...state.holdings } : {};
  const pendings: Record<string, CryptoPendingOrder> = state.pendings ? { ...state.pendings } : {};
  const lastExitAtMsByMarket: Record<string, number> = state.lastExitAtMsByMarket ? { ...state.lastExitAtMsByMarket } : {};
  const lastBarMsByMarket: Record<string, number> = state.lastBarMsByMarket ? { ...state.lastBarMsByMarket } : {};
  const recentCandlesByMarket: Record<string, CryptoCandle[]> = state.recentCandlesByMarket
    ? Object.fromEntries(Object.entries(state.recentCandlesByMarket).map(([k, v]) => [k, [...v]]))
    : {};
  const signalCheckpointsByMarket: Record<string, CryptoSignalCheckpoint> = state.signalCheckpointsByMarket
    ? { ...state.signalCheckpointsByMarket }
    : {};

  // 마켓별로 캔들을 검증하고 endMs 기준으로 묶는다.
  const byMarket = new Map<string, CryptoCandle[]>();
  const byTimestamp = new Map<number, CryptoCandle[]>();
  for (const raw of inputCandles) {
    const bar = cryptoCandleSchema.parse(raw);
    if (!marketSet.has(bar.market) || bar.endMs > throughMs) continue;
    if (bar.endMs - bar.startMs !== unitMs) {
      throw new Error(`캔들 주기가 요청(${request.timeframe})과 다릅니다: ${bar.market}`);
    }
    if (bar.high < Math.max(bar.open, bar.close, bar.low) || bar.low > Math.min(bar.open, bar.close)) {
      throw new Error(`잘못된 캔들 OHLC 값: ${bar.market} ${bar.startMs}`);
    }
    const list = byMarket.get(bar.market) ?? [];
    list.push(bar);
    byMarket.set(bar.market, list);
  }
  for (const [market, list] of byMarket) {
    list.sort((a, b) => a.endMs - b.endMs);
    const prevLast = lastBarMsByMarket[market];
    for (let i = 0; i < list.length; i++) {
      const bar = list[i]!;
      if (i > 0 && bar.endMs === list[i - 1]!.endMs) {
        throw new Error(`중복된 캔들이 있습니다: ${bar.market} ${bar.endMs}`);
      }
      if (prevLast !== undefined && bar.endMs <= prevLast) {
        throw new Error(`이미 처리한 이전 시각의 캔들이 있습니다: ${bar.market} ${bar.endMs}`);
      }
      const bucket = byTimestamp.get(bar.endMs) ?? [];
      bucket.push(bar);
      byTimestamp.set(bar.endMs, bucket);
    }
  }

  const lookupBtcClose = buildBtcCloseLookup(options.btcCandles);
  const signalModels = new Map<string, ReturnType<typeof createCryptoSignalModel>>();
  for (const market of markets) {
    const model = createCryptoSignalModel(request);
    for (const prior of recentCandlesByMarket[market] ?? []) {
      model.onCandle(prior, false, { btcClose: lookupBtcClose(prior.endMs) });
    }
    const ckpt = signalCheckpointsByMarket[market];
    if (ckpt) model.restore(ckpt);
    signalModels.set(market, model);
  }

  const keepLimit = cryptoWarmupBars(request) + 4;
  const feeRate = request.execution.feeBps / 10_000;
  const slipRate = request.execution.slippageBps / 10_000;
  const maxParticipationRate = request.execution.maxParticipationPct / 100;
  const params = request.parameters;
  const isRegimeBullish = buildBtcDailyRegimeEvaluator(
    options.btcDailyCandles,
    params.btcRegimeEmaDays,
  );
  const portfolioEquity = () =>
    state.cash +
    Object.values(holdings).reduce((sum, h) => sum + h.quantity * h.lastPrice, 0);

  const timestamps = [...byTimestamp.keys()].sort((a, b) => a - b);
  for (const tsMs of timestamps) {
    const barsAtTs = byTimestamp.get(tsMs)!.sort((a, b) => a.market.localeCompare(b.market));
    const barDay = utcDateOf(barsAtTs[0]!.startMs);
    if (state.utcDay !== barDay) {
      state.utcDay = barDay;
      state.dayStartEquity = portfolioEquity();
      state.dailyLossLocked = false;
    }

    // 1a. 대기 매도 주문을 먼저 체결해 현금과 보유 슬롯을 회수한다.
    for (const bar of barsAtTs) {
      const order = pendings[bar.market];
      if (!order || order.side !== "SELL") continue;
      delete pendings[bar.market];
      const held = holdings[bar.market];
      if (!held) continue;
      const slipped = bar.open * (1 - slipRate);
      const fillPrice = roundToUpbitTick(slipped, "SELL");
      const quantity = held.quantity;
      const gross = quantity * fillPrice;
      if (gross >= UPBIT_MIN_ORDER_KRW) {
        const fee = gross * feeRate;
        const proceeds = gross - fee;
        const pnl = proceeds - held.cost;
        state.cash += proceeds;
        state.totalFees += fee;
        state.realizedPnl += pnl;
        state.completedTrades++;
        if (pnl > 0) state.winningTrades++;
        lastExitAtMsByMarket[bar.market] = bar.startMs;
        delete holdings[bar.market];
        trades.push({
          id: order.id,
          signalAtMs: order.signalAtMs,
          filledAtMs: bar.startMs,
          market: bar.market,
          side: "SELL",
          quantity,
          price: fillPrice,
          fee,
          reason: order.reason,
          pnl,
        });
      } else {
        warnings.push(
          `${new Date(bar.startMs).toISOString()} ${bar.market} 매도 주문 건너뜀: 평가금액이 업비트 최소 주문금액(5,000원) 미만`,
        );
      }
    }

    // 1b. 대기 매수 주문을 체결한다. 동시 보유 상한과 종목당 비중 상한을 함께 적용한다.
    for (const bar of barsAtTs) {
      const order = pendings[bar.market];
      if (!order || order.side !== "BUY") continue;
      delete pendings[bar.market];
      if (holdings[bar.market] || Object.keys(holdings).length >= maxPositions) continue;
      const slipped = bar.open * (1 + slipRate);
      const fillPrice = roundToUpbitTick(slipped, "BUY");
      const effectiveAllocPct = order.allocationPct ?? params.allocationPct;
      const weightBudget = portfolioEquity() * (maxPositionWeightPct / 100);
      const cashBudget = state.cash * (effectiveAllocPct / 100);
      const allocBudget = Math.min(weightBudget, cashBudget, state.cash);
      const liquidityCap =
        Math.min(order.referenceTurnover, bar.turnover) * maxParticipationRate;
      const maxGross = Math.min(allocBudget / (1 + feeRate), liquidityCap);
      const quantity = floorCryptoQuantity(maxGross / fillPrice);
      const gross = quantity * fillPrice;
      const fee = gross * feeRate;
      if (quantity > 0 && gross >= UPBIT_MIN_ORDER_KRW && gross + fee <= state.cash + 1e-6) {
        state.cash = Math.max(0, state.cash - gross - fee);
        state.totalFees += fee;
        holdings[bar.market] = {
          market: bar.market,
          quantity,
          averagePrice: fillPrice,
          cost: gross + fee,
          lastPrice: bar.close,
          enteredAtMs: bar.startMs,
          highestPrice: Math.max(fillPrice, bar.close),
        };
        trades.push({
          id: order.id,
          signalAtMs: order.signalAtMs,
          filledAtMs: bar.startMs,
          market: bar.market,
          side: "BUY",
          quantity,
          price: fillPrice,
          fee,
          reason: order.reason,
          pnl: null,
        });
      } else {
        warnings.push(
          `${new Date(bar.startMs).toISOString()} ${bar.market} 매수 주문 건너뜀: 최소 주문금액(5,000원) 또는 거래대금 상한 미달`,
        );
      }
    }

    // 2. 보유 포지션 종가 평가 및 트레일링 고점 갱신
    for (const bar of barsAtTs) {
      const held = holdings[bar.market];
      if (held) {
        held.lastPrice = bar.close;
        if (bar.close > held.highestPrice) held.highestPrice = bar.close;
      }
    }

    // 3. 확정 봉 기준 종목별 시그널 평가
    const tradingEnabled = tsMs > signalAfterMs;
    const btcClose = lookupBtcClose(tsMs);
    const decisions = new Map<string, ReturnType<ReturnType<typeof createCryptoSignalModel>["onCandle"]>>();
    for (const bar of barsAtTs) {
      decisions.set(
        bar.market,
        signalModels.get(bar.market)!.onCandle(bar, tradingEnabled, { btcClose }),
      );
    }

    const equity = portfolioEquity();
    if (
      params.dailyLossLimitPct > 0 &&
      state.dayStartEquity > 0 &&
      (equity / state.dayStartEquity - 1) * 100 <= -params.dailyLossLimitPct
    ) {
      state.dailyLossLocked = true;
    }

    // 4. 청산 → 진입 순서로 다음 봉 주문 예약
    if (tradingEnabled) {
      for (const bar of barsAtTs) {
        const held = holdings[bar.market];
        if (!held || pendings[bar.market]) continue;
        const decision = decisions.get(bar.market)!;
        const pnlPct = (bar.close / held.averagePrice - 1) * 100;
        const drawdownFromHighPct = (bar.close / held.highestPrice - 1) * 100;
        let exitReason: CryptoSignalReason | null = null;
        if (pnlPct <= -params.stopLossPct) {
          exitReason = "STOP_LOSS";
        } else if (params.trailingStopPct > 0 && drawdownFromHighPct <= -params.trailingStopPct) {
          exitReason = "TRAILING_STOP";
        } else if (params.takeProfitPct > 0 && pnlPct >= params.takeProfitPct) {
          exitReason = "TAKE_PROFIT";
        } else if (
          params.maxHoldingMinutes > 0 &&
          bar.endMs - held.enteredAtMs >= params.maxHoldingMinutes * 60_000
        ) {
          exitReason = "MAX_HOLD";
        } else if (decision.exit) {
          exitReason = decision.exit;
        }
        if (exitReason) {
          pendings[bar.market] = {
            id: `crypto-order-${++state.nextTradeSeq}`,
            side: "SELL",
            reason: exitReason,
            signalAtMs: bar.endMs,
            referenceTurnover: bar.turnover,
          };
        }
      }

      if (!state.dailyLossLocked && isRegimeBullish(barsAtTs[0]!.startMs)) {
        const candidates: { bar: CryptoCandle; reason: CryptoSignalReason; allocationPct?: number }[] = [];
        for (const bar of barsAtTs) {
          if (holdings[bar.market] || pendings[bar.market]) continue;
          const decision = decisions.get(bar.market)!;
          const lastExit = lastExitAtMsByMarket[bar.market];
          if (
            decision.entry &&
            (lastExit === undefined || bar.endMs >= lastExit + params.cooldownMinutes * 60_000)
          ) {
            candidates.push({
              bar,
              reason: decision.entry,
              ...(decision.allocationPctOverride !== undefined
                ? { allocationPct: decision.allocationPctOverride }
                : {}),
            });
          }
        }
        // 동시 진입 신호는 거래대금 높은 순(동률 시 마켓명 오름차순)으로 슬롯을 배정한다.
        candidates.sort((a, b) => b.bar.turnover - a.bar.turnover || a.bar.market.localeCompare(b.bar.market));
        const pendingBuyCount = Object.values(pendings).filter((p) => p.side === "BUY").length;
        let availableSlots = Math.max(0, maxPositions - Object.keys(holdings).length - pendingBuyCount);
        let availableCash = state.cash;
        for (const candidate of candidates) {
          if (availableSlots <= 0) break;
          const effectiveAllocPct = candidate.allocationPct ?? params.allocationPct;
          const budget = Math.min(
            equity * (maxPositionWeightPct / 100),
            availableCash * (effectiveAllocPct / 100),
            availableCash,
          );
          if (budget / (1 + feeRate) >= UPBIT_MIN_ORDER_KRW) {
            pendings[candidate.bar.market] = {
              id: `crypto-order-${++state.nextTradeSeq}`,
              side: "BUY",
              reason: candidate.reason,
              signalAtMs: candidate.bar.endMs,
              referenceTurnover: candidate.bar.turnover,
              ...(candidate.allocationPct !== undefined ? { allocationPct: candidate.allocationPct } : {}),
            };
            availableCash = Math.max(0, availableCash - budget);
            availableSlots--;
          }
        }
      }
    }

    // 5. 성과 지표 및 종목별 최근 봉 슬라이스 갱신
    state.peakEquity = Math.max(state.peakEquity, equity);
    if (state.peakEquity > 0) {
      state.maxDrawdown = Math.max(state.maxDrawdown, (state.peakEquity - equity) / state.peakEquity);
    }
    if (recordCurve && tradingEnabled) {
      equityCurve.push({ tsMs, equity });
    }
    state.processedBars += barsAtTs.length;
    state.lastBarMs = tsMs;
    for (const bar of barsAtTs) {
      lastBarMsByMarket[bar.market] = bar.endMs;
      const recent = recentCandlesByMarket[bar.market] ?? [];
      recent.push(bar);
      if (recent.length > keepLimit) recent.shift();
      recentCandlesByMarket[bar.market] = recent;
    }
  }

  for (const [market, model] of signalModels) {
    signalCheckpointsByMarket[market] = model.checkpoint();
  }
  state.holdings = holdings;
  state.pendings = pendings;
  state.holding = Object.values(holdings)[0] ?? null;
  state.pending = Object.values(pendings)[0] ?? null;
  state.lastExitAtMsByMarket = lastExitAtMsByMarket;
  state.lastBarMsByMarket = lastBarMsByMarket;
  state.recentCandlesByMarket = recentCandlesByMarket;
  state.signalCheckpointsByMarket = signalCheckpointsByMarket;
  return { state, trades, equityCurve, warnings };
}

export interface RunCryptoBacktestOptions {
  /** BTC 일봉 레짐 게이트(btcRegimeEmaDays > 0) 평가에 사용할 KRW-BTC 확정 일봉 목록. */
  btcDailyCandles?: readonly CryptoCandle[];
  /** BTC 상대강도 전략(crypto-btc-rs-breakout) 평가에 사용할 동일 타임프레임 KRW-BTC 확정 봉 목록. */
  btcCandles?: readonly CryptoCandle[];
  /** 비용 전(Gross) · 기본(Net) · 슬리피지 2배 비교 산출 여부. 기본 true. */
  includeCostSensitivity?: boolean;
}

function toCostScenario(
  execution: CryptoBacktestRequest["execution"],
  result: CryptoBacktestResult,
) {
  return {
    feeBps: execution.feeBps,
    slippageBps: execution.slippageBps,
    totalReturn: result.totalReturn,
    maxDrawdown: result.maxDrawdown,
    sharpe: result.sharpe ?? null,
    completedTrades: result.completedTrades,
    winRate: result.winRate,
    totalFees: result.totalFees,
  };
}

/**
 * 코인 백테스트 실행 진입점.
 * 시작일 이전 봉은 워밍업으로만 사용하고, [startDate 00:00Z, endDate+1 00:00Z) 구간의 성과를 산출한다.
 */
export function runCryptoBacktest(
  rawRequest: CryptoBacktestRequest,
  candles: readonly CryptoCandle[],
  options: RunCryptoBacktestOptions = {},
): CryptoBacktestResult {
  const request = cryptoBacktestRequestSchema.parse(rawRequest);
  const startMs = Date.parse(`${request.startDate}T00:00:00.000Z`);
  const endExclusiveMs = Date.parse(`${request.endDate}T00:00:00.000Z`) + DAY_MS;
  const marketSet = new Set(cryptoRequestMarkets(request));

  const scoped = candles
    .filter((bar) => marketSet.has(bar.market) && bar.endMs <= endExclusiveMs)
    .sort((a, b) => a.endMs - b.endMs || a.market.localeCompare(b.market));
  const tradePeriodBars = scoped.filter((bar) => bar.endMs > startMs);
  if (tradePeriodBars.length === 0) {
    throw new Error("백테스트 기간에 해당하는 확정 캔들 데이터가 없습니다");
  }

  const initial = initialCryptoSessionState(request);
  const output = advanceCryptoSession(request, initial, scoped, {
    throughMs: endExclusiveMs,
    signalAfterMs: startMs,
    recordEquityCurve: true,
    btcDailyCandles: options.btcDailyCandles,
    btcCandles: options.btcCandles,
  });

  if (output.equityCurve.length === 0) {
    throw new Error("백테스트 결과를 계산할 캔들이 부족합니다");
  }

  // 다운샘플링 전 전체 자산 곡선에서 UTC 일별 수익률과 연율화 Sharpe(365일 기준)를 산출한다.
  const dailyEquity = new Map<string, number>();
  for (const point of output.equityCurve) {
    // point.tsMs는 [startMs, endMs)의 종료 시각이므로 1ms를 빼 해당 봉이 속한 UTC 일자에 귀속한다.
    dailyEquity.set(utcDateOf(point.tsMs - 1), point.equity);
  }
  const dailyReturns: number[] = [];
  let prevEquity = request.initialCash;
  for (const closeEquity of dailyEquity.values()) {
    dailyReturns.push(prevEquity > 0 ? closeEquity / prevEquity - 1 : 0);
    prevEquity = closeEquity;
  }
  let sharpe: number | null = null;
  if (dailyReturns.length >= 2) {
    const mean = dailyReturns.reduce((sum, value) => sum + value, 0) / dailyReturns.length;
    const variance =
      dailyReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
      (dailyReturns.length - 1);
    if (variance > 0) {
      const candidate = (mean / Math.sqrt(variance)) * Math.sqrt(365);
      if (Number.isFinite(candidate)) sharpe = candidate;
    }
  }
  const activeDays = new Set(output.trades.map((trade) => utcDateOf(trade.filledAtMs))).size;
  const evaluatedDays = dailyEquity.size;

  // 차트 렌더링 부담을 줄이기 위해 자산 곡선이 2,000포인트를 넘으면 등간격 샘플링(첫/끝 보존)한다.
  const maxPoints = 2_000;
  let curve = output.equityCurve;
  if (curve.length > maxPoints) {
    const step = (curve.length - 1) / (maxPoints - 1);
    const sampled: { tsMs: number; equity: number }[] = [];
    for (let i = 0; i < maxPoints - 1; i++) {
      sampled.push(curve[Math.round(i * step)]!);
    }
    sampled.push(curve.at(-1)!);
    curve = sampled;
  }

  const finalEquity = output.equityCurve.at(-1)!.equity;
  const { completedTrades, winningTrades, maxDrawdown, totalFees } = output.state;
  const warnings = output.warnings.slice(0, 50);
  if (request.mode === "PORTFOLIO") {
    warnings.unshift(
      "업비트 거래지원 종료(상장폐지) 종목의 과거 캔들은 제공되지 않으므로 포트폴리오 백테스트 결과에 생존편향이 포함될 수 있습니다.",
    );
  }
  if (output.warnings.length > 50) {
    warnings.push(`추가 경고 ${output.warnings.length - 50}건이 생략되었습니다`);
  }

  const baseResult: CryptoBacktestResult = {
    equityCurve: curve,
    trades: output.trades,
    totalReturn: finalEquity / request.initialCash - 1,
    maxDrawdown,
    finalEquity,
    completedTrades,
    winningTrades,
    winRate: completedTrades > 0 ? winningTrades / completedTrades : 0,
    totalFees,
    processedBars: tradePeriodBars.length,
    warnings,
    sharpe,
    activeDays,
    evaluatedDays,
  };

  if (options.includeCostSensitivity === false) {
    return baseResult;
  }

  const grossExecution = { ...request.execution, feeBps: 0, slippageBps: 0 };
  const doubleSlippageBps = Math.min(
    500,
    request.execution.slippageBps > 0 ? request.execution.slippageBps * 2 : 10,
  );
  const doubleSlippageExecution = { ...request.execution, slippageBps: doubleSlippageBps };

  const grossResult =
    request.execution.feeBps === 0 && request.execution.slippageBps === 0
      ? baseResult
      : runCryptoBacktest({ ...request, execution: grossExecution }, scoped, {
          btcDailyCandles: options.btcDailyCandles,
          btcCandles: options.btcCandles,
          includeCostSensitivity: false,
        });
  const doubleSlippageResult =
    doubleSlippageBps === request.execution.slippageBps
      ? baseResult
      : runCryptoBacktest({ ...request, execution: doubleSlippageExecution }, scoped, {
          btcDailyCandles: options.btcDailyCandles,
          btcCandles: options.btcCandles,
          includeCostSensitivity: false,
        });

  return {
    ...baseResult,
    costSensitivity: {
      gross: toCostScenario(grossExecution, grossResult),
      net: toCostScenario(request.execution, baseResult),
      doubleSlippage: toCostScenario(doubleSlippageExecution, doubleSlippageResult),
    },
  };
}
