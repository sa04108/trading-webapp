import { resolveIntradayRequest } from "../../../../shared/schemas/intraday-strategies.js";
import { MINUTE_MS, intradayBarSchema, intradayDate, type IntradayBar, type IntradayDiagnostics, type IntradayRequest, type IntradaySignal, type IntradayFill, type IntradayOrderEvent, type IntradayEquity } from "../../../../shared/schemas/intraday.js";
import { getKrxExecutionRules, tickSizeAt } from "../../backtest/domain/cost-profiles.js";
import { adjustForRatio } from "../../backtest/domain/corporate-action-adjust.js";
import { roundToTick } from "../../backtest/domain/execution.js";
import { createIntradaySignalModel, type IntradaySignalCheckpoint } from "./signal-model.js";
import { aggregateIntradayBars, isIntradaySessionBar, minuteOfDay } from "./session-bars.js";

export interface IntradayCorporateAction {
  effectiveTsMs: number;
  ratio: number;
}

const EXIT = 15 * 60 + 15;
const ENTRY_CUTOFF = 15 * 60 + 10;
export interface IntradayPendingOrder { id: string; signal: IntradaySignal; eligibleAtMs: number; expiresAtMs: number; remainingQty: number; requestedQty: number }
export interface IntradaySubmittedOrder { orderId: string; atMs: number; side: "BUY" | "SELL"; quantity: number; signal: IntradaySignal }
export interface IntradaySessionState {
  cash: number; quantity: number; averagePrice: number; lastPrice: number; pending: IntradayPendingOrder | null;
  lastBarMs: number | null; throughMs: number | null; nextSignalId: number; day: string; finalizedDay: string; stopped: boolean;
  totalEntryCost: number; tradeProceeds: number; entryAt: number; peak: number; holdingMinutes: number; completedPnl: number;
  previousVolume: number; dailyEntries: number; lastExitAt: number | null; dayBars: IntradayBar[];
  signalCheckpoint?: IntradaySignalCheckpoint;
  totalCosts: number; commissionCosts?: number; taxCosts?: number; slippageCosts?: number;
  diagnostics?: IntradayDiagnostics;
  // 오버나잇 스윙 및 자본변동 보정 상태다. 이전 체크포인트 호환을 위해 선택 항목으로 둔다.
  lastCorporateActionTsMs?: number | null;
  tradingDayIndex?: number;
  entryDayIndex?: number | null;
  lastExitDayIndex?: number | null;
  entryAtr?: number | null;
  initialStopLevel?: number | null;
  stopLevel?: number | null;
  highestClose?: number | null;
  swingExitCheckedDay?: string;
  maxDrawdownPct: number; completedTrades: number; processedBars: number;
}
export function initialIntradayState(request: IntradayRequest): IntradaySessionState {
  return { cash: request.initialCash, quantity: 0, averagePrice: 0, lastPrice: 0, pending: null, lastBarMs: null, throughMs: null,
    nextSignalId: 0, day: "", finalizedDay: "", stopped: false, totalEntryCost: 0, tradeProceeds: 0, entryAt: 0,
    peak: request.initialCash, holdingMinutes: 0, completedPnl: 0, previousVolume: 0, dailyEntries: 0, lastExitAt: null,
    dayBars: [], totalCosts: 0, commissionCosts: 0, taxCosts: 0, slippageCosts: 0,
    diagnostics: { volumeRejectedSignals: 0, driftFilterRejectedSignals: 0, orbIncompleteOpeningDays: 0, entryControlBlockedSignals: 0, corporateActionAdjustments: 0 },
    lastCorporateActionTsMs: null, tradingDayIndex: 0, entryDayIndex: null, lastExitDayIndex: null,
    entryAtr: null, initialStopLevel: null, stopLevel: null, highestClose: null, swingExitCheckedDay: "",
    maxDrawdownPct: 0, completedTrades: 0, processedBars: 0 };
}
export function cancelIntradayPending(state: IntradaySessionState, atMs: number, reason = "사용자가 주문을 취소했습니다."): { state: IntradaySessionState; orderEvents: IntradayOrderEvent[] } {
  const next = structuredClone(state);
  const pending = next.pending;
  next.pending = null;
  return { state: next, orderEvents: pending ? [{ orderId: pending.id, atMs, status: "CANCELLED", remainingQty: pending.remainingQty, reason }] : [] };
}
export function advanceIntradaySession(
  requestInput: IntradayRequest,
  inputState: IntradaySessionState,
  inputBars: readonly IntradayBar[],
  options: {
    throughMs: number;
    signalAfterMs?: number;
    corporateActions?: readonly IntradayCorporateAction[];
  },
) {
  const request = resolveIntradayRequest(requestInput);
  if (!Number.isFinite(options.throughMs) || (inputState.throughMs !== null && options.throughMs < inputState.throughMs)) throw new Error("처리 시각은 이전 시각보다 빠를 수 없습니다.");
  const state = structuredClone(inputState);
  let { cash, quantity, averagePrice, lastPrice, pending, lastBarMs, nextSignalId, day, finalizedDay, stopped,
    totalEntryCost, tradeProceeds, entryAt, peak, holdingMinutes, completedPnl, previousVolume, dailyEntries, dayBars } = state;
  let lastExitAt = state.lastExitAt ?? -Infinity;
  let lastCorporateActionTsMs = state.lastCorporateActionTsMs ?? null;
  let tradingDayIndex = state.tradingDayIndex ?? 0;
  let entryDayIndex = state.entryDayIndex ?? null;
  let lastExitDayIndex = state.lastExitDayIndex ?? null;
  let entryAtr = state.entryAtr ?? null;
  let initialStopLevel = state.initialStopLevel ?? null;
  let stopLevel = state.stopLevel ?? null;
  let highestClose = state.highestClose ?? null;
  let swingExitCheckedDay = state.swingExitCheckedDay ?? "";
  const allowOvernight = request.execution.holdingPolicy === "ALLOW_OVERNIGHT";
  const isBreakoutSwing = request.strategyId === "intraday-breakout-swing";
  const { maxDailyEntries = 2, cooldownMinutes = 30, maxHoldingMinutes = 120, intradayDriftLookbackDays = 0 } = request.parameters;
  const corporateActions = (options.corporateActions ?? []).slice().sort((a, b) => a.effectiveTsMs - b.effectiveTsMs);
  const bars = inputBars.map(b => intradayBarSchema.parse(b)).filter(b => isIntradaySessionBar(b) && b.endMs <= options.throughMs).sort((a,b) => a.endMs-b.endMs);
  if (bars.some((b,i) => (i > 0 && b.endMs === bars[i-1]!.endMs) || (lastBarMs !== null && b.endMs <= lastBarMs) || (state.throughMs !== null && b.endMs <= state.throughMs))) throw new Error("중복되거나 순서가 지난 분봉이 있습니다.");
  const aggregated = new Map(aggregateIntradayBars([...dayBars, ...bars], request.timeframe).map(b => [b.endMs, b]));
  const signalModel = createIntradaySignalModel(request);
  // v3 체크포인트는 다일 지표 상태 전체를 담고 있으므로 당일 봉을 다시 재생하지 않고 바로 복원한다.
  if (state.signalCheckpoint?.day !== undefined) {
    signalModel.restore(state.signalCheckpoint);
  } else {
    for (const b of dayBars) signalModel.onMinute(b, aggregated.get(b.endMs));
    if (state.signalCheckpoint) signalModel.restore(state.signalCheckpoint);
  }
  const diagnostics: IntradayDiagnostics = {
    volumeRejectedSignals: state.diagnostics?.volumeRejectedSignals ?? 0,
    driftFilterRejectedSignals: state.diagnostics?.driftFilterRejectedSignals ?? 0,
    orbIncompleteOpeningDays: state.diagnostics?.orbIncompleteOpeningDays ?? 0,
    entryControlBlockedSignals: state.diagnostics?.entryControlBlockedSignals ?? 0,
    corporateActionAdjustments: state.diagnostics?.corporateActionAdjustments ?? 0,
  };
  const orders: IntradaySubmittedOrder[] = [];
  const result = { signals: [] as IntradaySignal[], fills: [] as IntradayFill[], orderEvents: [] as IntradayOrderEvent[], equity: [] as IntradayEquity[], warnings: [] as string[], processedBars: state.processedBars,
    metrics: {
      totalCosts: state.totalCosts,
      commissionCosts: state.commissionCosts ?? 0,
      taxCosts: state.taxCosts ?? 0,
      slippageCosts: state.slippageCosts ?? 0,
      maxDrawdownPct: state.maxDrawdownPct,
      completedTrades: state.completedTrades,
    } };
  const execution = request.execution;
  const event = (
    status: "EXPIRED" | "CANCELLED" | "UNFILLED",
    atMs: number,
    reason: string,
  ) => {
    if (!pending) return;
    result.orderEvents.push({
      orderId: pending.id,
      atMs,
      status,
      remainingQty: pending.remainingQty,
      reason,
    });
    pending = null;
  };
  const order = (
    side: "BUY" | "SELL",
    atMs: number,
    reason: IntradaySignal["reason"],
    close: number,
    liquidity: number,
  ) => {
    if (pending) return;
    const signal: IntradaySignal = {
      id: `signal-${++nextSignalId}`,
      atMs,
      side,
      reason,
    };
    result.signals.push(signal);
    const buyPrice =
      close *
      (1 + execution.slippageBps / 10_000) *
      (1 + execution.commissionBps / 10_000);
    let wanted: number;
    if (side === "SELL") {
      wanted = quantity;
    } else if (request.strategyId === "intraday-breakout-swing") {
      // 일봉 전고점 돌파 전략과 동일한 거래당 리스크 사이징에 종목 비중 상한(allocationPct)을 함께 적용한다.
      const equity = cash + quantity * close;
      const atr = signalModel.currentDailyAtr(request.parameters.atrDays);
      const stopDistance = atr !== null ? atr * request.parameters.stopAtrMultiplier : 0;
      const riskQty = stopDistance > 0
        ? Math.floor((equity * (request.parameters.riskPerTradePercent / 100)) / stopDistance)
        : 0;
      const weightQty = Math.floor((equity * request.parameters.allocationPct) / 100 / buyPrice);
      const affordableQty = Math.floor(cash / buyPrice);
      const liquidityCap = Math.floor((liquidity * execution.maxParticipationPct) / 100);
      wanted = Math.min(riskQty, weightQty, affordableQty, liquidityCap);
    } else {
      wanted = Math.min(
        Math.floor(
          (cash * request.parameters.allocationPct) / 100 / buyPrice,
        ),
        Math.floor((liquidity * execution.maxParticipationPct) / 100),
      );
    }
    if (wanted <= 0) {
      result.orderEvents.push({
        orderId: signal.id,
        atMs,
        status: "UNFILLED",
        remainingQty: 0,
        reason: "현금·기존 봉 거래량으로 주문 가능한 수량이 없습니다.",
      });
      return;
    }
    orders.push({ orderId: signal.id, atMs, side, quantity: wanted, signal });
    pending = {
      id: signal.id,
      signal,
      eligibleAtMs: atMs + execution.latencyMs,
      expiresAtMs:
        atMs + execution.latencyMs + execution.orderExpiryMinutes * MINUTE_MS,
      remainingQty: wanted,
      requestedQty: wanted,
    };
  };
  const tickRules = getKrxExecutionRules("KOSPI");
  // 가격 봉이 없어도 주문 기한은 흐른다. 가장 먼저 도달한 종료 조건을 실제 시각에 기록한다.
  const settlePending = (untilMs: number) => {
    if (!pending) return;
    const orderDay = intradayDate(pending.signal.atMs);
    const closeAt = Date.parse(`${orderDay}T15:20:00+09:00`);
    const cutoffAt = pending.signal.side === "BUY"
      ? Date.parse(`${orderDay}T15:10:00+09:00`)
      : closeAt;
    const terminalAt = Math.min(pending.expiresAtMs, cutoffAt, closeAt);
    if (untilMs < terminalAt) return;
    if (terminalAt === pending.expiresAtMs)
      event("EXPIRED", terminalAt, "주문 유효 시간이 지났습니다.");
    else if (pending.signal.side === "BUY")
      event("CANCELLED", terminalAt, "신규 진입 마감입니다.");
    else event("UNFILLED", terminalAt, "세션 종료 후 미체결 주문입니다.");
  };

  // 마지막 봉이 누락되어도 날짜 경계에서 주문과 잔량을 정리한다. 관측하지 않은 가격으로 청산하지 않는다.
  const finishDay = () => {
    if (!day || finalizedDay === day) return;
    finalizedDay = day;
    if (signalModel.isOrbOpeningIncomplete()) diagnostics.orbIncompleteOpeningDays++;
    settlePending(Date.parse(`${day}T15:20:00+09:00`));
    if (!allowOvernight && quantity > 0)
      result.warnings.push(
        `${day} 당일 청산에 실패해 ${quantity}주가 남았습니다. 마지막 관측 가격으로 평가하고 이 날짜에서 계산을 종료했습니다.`,
      );
  };
  for (const bar of stopped ? [] : bars) {
    const barDay = intradayDate(bar.endMs),
      minute = minuteOfDay(bar.endMs),
      openAt = bar.endMs - MINUTE_MS;
    if (day !== barDay) {
      finishDay();
      if (!allowOvernight && quantity > 0) { stopped = true; break; }
      dayBars = [];
      if (day !== "") tradingDayIndex++;
      day = barDay;
      previousVolume = 0;
      dailyEntries = 0;
      lastExitAt = -Infinity;
      // 효력발생일이 경과한 자본변동(분할·병합)을 일봉 엔진과 같은 규칙으로 포지션·지표에 적용한다.
      if (corporateActions.length > 0) {
        const basisTsMs = lastCorporateActionTsMs ?? -1;
        const due = corporateActions.filter(
          (action) => action.effectiveTsMs > basisTsMs && action.effectiveTsMs <= bar.endMs,
        );
        lastCorporateActionTsMs = bar.endMs;
        const ratio = due.reduce((acc, action) => acc * action.ratio, 1);
        if (due.length > 0 && ratio !== 1 && basisTsMs !== -1) {
          signalModel.onCorporateAction(ratio);
          if (entryAtr !== null) entryAtr /= ratio;
          if (initialStopLevel !== null) initialStopLevel /= ratio;
          if (stopLevel !== null) stopLevel /= ratio;
          if (highestClose !== null) highestClose /= ratio;
          if (pending) {
            const nextRemaining = Math.floor(pending.remainingQty * ratio);
            const nextRequested = Math.floor(pending.requestedQty * ratio);
            if (nextRemaining <= 0) {
              event("CANCELLED", openAt, "자본변동 보정 후 주문 수량이 0이 되어 취소했습니다.");
            } else {
              pending.remainingQty = nextRemaining;
              pending.requestedQty = Math.max(nextRemaining, nextRequested);
            }
          }
          if (quantity > 0) {
            const rawAdjustedQuantity = quantity * ratio;
            const adjusted = adjustForRatio(quantity, averagePrice, ratio, bar.open);
            cash += adjusted.cashFromFraction;
            if (adjusted.closed) {
              quantity = 0;
              averagePrice = 0;
              entryDayIndex = null;
              entryAtr = null;
              initialStopLevel = null;
              stopLevel = null;
              highestClose = null;
            } else {
              const retainedRatio = rawAdjustedQuantity > 0
                ? Math.max(0, Math.min(1, adjusted.quantity / rawAdjustedQuantity))
                : 0;
              totalEntryCost *= retainedRatio;
              quantity = adjusted.quantity;
              averagePrice = adjusted.avgEntryPrice;
            }
          }
          diagnostics.corporateActionAdjustments = (diagnostics.corporateActionAdjustments ?? 0) + 1;
        }
      }
    }
    settlePending(openAt);
    if (pending && openAt >= pending.eligibleAtMs) {
      const side = pending.signal.side;
      const slipped =
        bar.open *
        (1 + ((side === "BUY" ? 1 : -1) * execution.slippageBps) / 10_000);
      const tick = tickSizeAt(tickRules, slipped, openAt);
      const price = roundToTick(
        Math.max(tick, slipped),
        tick,
        side === "BUY" ? "up" : "down",
      );
      // 주문 수량에는 이미 지난 봉만 사용한다. 체결 봉 거래량은 사후 체결 상한이다.
      const cap = Math.floor(
        (bar.volume * execution.maxParticipationPct) / 100,
      );
      const affordable = Math.floor(
        cash / (price * (1 + execution.commissionBps / 10_000)),
      );
      const qty = Math.min(
        pending.remainingQty,
        cap,
        side === "BUY" ? affordable : quantity,
      );
      if (qty > 0) {
        const gross = price * qty,
          commission = (gross * execution.commissionBps) / 10_000,
          tax = side === "SELL" ? (gross * execution.taxBps) / 10_000 : 0,
          slippage = Math.abs(price - bar.open) * qty;
        result.fills.push({
          orderId: pending.id,
          signalAtMs: pending.signal.atMs,
          eligibleAtMs: pending.eligibleAtMs,
          atMs: openAt,
          side,
          qty,
          price,
          commission,
          tax,
          slippage,
          reason: pending.signal.reason,
        });
        result.metrics.commissionCosts += commission;
        result.metrics.taxCosts += tax;
        result.metrics.slippageCosts += slippage;
        result.metrics.totalCosts += commission + tax + slippage;
        if (side === "BUY") {
          const isNewPosition = !quantity;
          if (isNewPosition) {
            entryAt = openAt;
            entryDayIndex = tradingDayIndex;
            // 첫 매수 체결만 진입 한도를 사용하며 같은 주문의 부분체결은 중복 계산하지 않는다.
            dailyEntries++;
            totalEntryCost = 0;
            tradeProceeds = 0;
          }
          averagePrice = (averagePrice * quantity + gross) / (quantity + qty);
          totalEntryCost += gross + commission;
          quantity += qty;
          cash -= gross + commission;
          if (isNewPosition && request.strategyId === "intraday-breakout-swing") {
            const atr = signalModel.currentDailyAtr(request.parameters.atrDays);
            entryAtr = atr;
            highestClose = averagePrice;
            initialStopLevel = atr !== null ? averagePrice - request.parameters.stopAtrMultiplier * atr : null;
            stopLevel = initialStopLevel;
          }
        } else {
          quantity -= qty;
          cash += gross - commission - tax;
          tradeProceeds += gross - commission - tax;
          if (!quantity) {
            result.metrics.completedTrades++;
            lastExitAt = openAt;
            lastExitDayIndex = tradingDayIndex;
            completedPnl += tradeProceeds - totalEntryCost;
            holdingMinutes += (openAt - entryAt) / MINUTE_MS;
            averagePrice = 0;
            entryDayIndex = null;
            entryAtr = null;
            initialStopLevel = null;
            stopLevel = null;
            highestClose = null;
          }
        }
        pending.remainingQty -= qty;
        if (pending.remainingQty === 0) pending = null;
      }
    }
    settlePending(bar.endMs);
    const signalBar = aggregated.get(bar.endMs);
    const tradingEnabled = bar.endMs > (options.signalAfterMs ?? -Infinity);
    const decision = signalModel.onMinute(bar, signalBar, tradingEnabled);
    dayBars.push(bar);
    // 시간 제한은 실제 첫 체결부터 센다. 오버나잇 허용 시에는 분 단위 상한 대신 거래일 단위 maxHoldingDays를 적용한다.
    const holdingExpired = !allowOvernight && tradingEnabled && quantity > 0 && bar.endMs - entryAt >= maxHoldingMinutes * MINUTE_MS;
    if (holdingExpired) {
      if (pending?.signal.side === "BUY") event("CANCELLED", bar.endMs, "최대 보유 시간으로 미체결 매수를 취소했습니다.");
      order("SELL", bar.endMs, "MAX_HOLD", bar.close, bar.volume);
    }
    if (tradingEnabled && signalBar && !holdingExpired) {
      if (decision.volumeRejected) diagnostics.volumeRejectedSignals++;
      const pnl =
        averagePrice > 0 ? (signalBar.close / averagePrice - 1) * 100 : 0;
      let exitReason: IntradaySignal["reason"] | null = null;
      if (!isBreakoutSwing) {
        if (quantity > 0 && pnl <= -request.parameters.stopLossPct)
          exitReason = "STOP_LOSS";
        else if (quantity > 0 && pnl >= request.parameters.takeProfitPct)
          exitReason = "TAKE_PROFIT";
        else if (quantity > 0) exitReason = decision.exit;
      }
      if (exitReason) {
        if (pending?.signal.side === "BUY")
          event(
            "CANCELLED",
            bar.endMs,
            "청산 신호로 미체결 매수를 취소했습니다.",
          );
        order("SELL", bar.endMs, exitReason, bar.close, previousVolume);
      } else if (decision.entry) {
        const dayCooldownOk = request.strategyId === "intraday-breakout-swing"
          ? lastExitDayIndex === null || (tradingDayIndex - lastExitDayIndex) >= request.parameters.cooldownDays
          : true;
        const controlsOk =
          !quantity &&
          !pending &&
          minute < ENTRY_CUTOFF &&
          dailyEntries < maxDailyEntries &&
          bar.endMs >= lastExitAt + cooldownMinutes * MINUTE_MS &&
          dayCooldownOk;
        if (!controlsOk) {
          diagnostics.entryControlBlockedSignals++;
        } else if (!signalModel.isDriftFilterPassed(intradayDriftLookbackDays)) {
          diagnostics.driftFilterRejectedSignals++;
        } else {
          order("BUY", bar.endMs, decision.entry, bar.close, bar.volume);
        }
      }
    }
    // 전고점 돌파 스윙은 거래일말(15:15) 확정 종가 기준으로 ATR 초기·추적 손절과 최대 보유 거래일을 판정한다.
    if (tradingEnabled && isBreakoutSwing && minute >= EXIT && swingExitCheckedDay !== barDay) {
      swingExitCheckedDay = barDay;
      if (quantity > 0) {
        highestClose = Math.max(highestClose ?? bar.close, bar.close);
        if (request.parameters.trailAtrMultiplier > 0 && entryAtr !== null) {
          const trailed = highestClose - request.parameters.trailAtrMultiplier * entryAtr;
          stopLevel = stopLevel === null ? trailed : Math.max(stopLevel, trailed);
        }
        let swingExit: IntradaySignal["reason"] | null = null;
        if (stopLevel !== null && bar.close <= stopLevel) {
          swingExit = initialStopLevel !== null && stopLevel > initialStopLevel ? "TRAILING_STOP" : "STOP_LOSS";
        } else if (
          request.parameters.maxHoldingDays > 0 &&
          entryDayIndex !== null &&
          tradingDayIndex - entryDayIndex >= request.parameters.maxHoldingDays
        ) {
          swingExit = "MAX_HOLD";
        }
        if (swingExit) {
          if (pending?.signal.side === "BUY")
            event("CANCELLED", bar.endMs, "스윙 청산 신호로 미체결 매수를 취소했습니다.");
          order("SELL", bar.endMs, swingExit, bar.close, bar.volume);
        }
      }
    }
    if (tradingEnabled && !allowOvernight && minute >= EXIT) {
      if (pending?.signal.side === "BUY")
        event("CANCELLED", bar.endMs, "당일 청산 시간입니다.");
      if (quantity > 0)
        order("SELL", bar.endMs, "DAY_EXIT", bar.close, bar.volume);
    }
    const equity = cash + quantity * bar.close;
    peak = Math.max(peak, equity);
    result.metrics.maxDrawdownPct = Math.min(
      result.metrics.maxDrawdownPct,
      (equity / peak - 1) * 100,
    );
    result.equity.push({ endMs: bar.endMs, equity, cash, quantity });
    result.processedBars++;
    previousVolume = bar.volume;
    lastPrice = bar.close;
    lastBarMs = bar.endMs;
  }
  if (day && options.throughMs >= Date.parse(`${day}T15:20:00+09:00`)) {
    finishDay();
    if (!allowOvernight && quantity > 0) stopped = true;
  } else settlePending(options.throughMs);
  Object.assign(state, { cash, quantity, averagePrice, lastPrice, pending, lastBarMs, throughMs: options.throughMs, nextSignalId, day, finalizedDay, stopped,
    totalEntryCost, tradeProceeds, entryAt, peak, holdingMinutes, completedPnl, previousVolume, dailyEntries, lastExitAt: Number.isFinite(lastExitAt) ? lastExitAt : null,
    dayBars, signalCheckpoint: signalModel.checkpoint(), totalCosts: result.metrics.totalCosts,
    commissionCosts: result.metrics.commissionCosts, taxCosts: result.metrics.taxCosts, slippageCosts: result.metrics.slippageCosts,
    diagnostics, lastCorporateActionTsMs, tradingDayIndex, entryDayIndex, lastExitDayIndex,
    entryAtr, initialStopLevel, stopLevel, highestClose, swingExitCheckedDay,
    maxDrawdownPct: result.metrics.maxDrawdownPct, completedTrades: result.metrics.completedTrades, processedBars: result.processedBars });
  return { state, signals: result.signals, fills: result.fills, orderEvents: result.orderEvents, orders, equity: result.equity, warnings: result.warnings };
}
