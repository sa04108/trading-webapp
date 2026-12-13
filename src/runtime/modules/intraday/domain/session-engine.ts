import { resolveIntradayRequest } from "../../../../shared/schemas/intraday-strategies.js";
import {
  MINUTE_MS,
  intradayBarSchema,
  intradayDate,
  isLegacyIntradayStrategyId,
  type IntradayBar,
  type IntradayDiagnostics,
  type IntradayEquity,
  type IntradayFill,
  type IntradayOrderEvent,
  type IntradayRequest,
  type IntradaySignal,
} from "../../../../shared/schemas/intraday.js";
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
const FIRST_MINUTE = 9 * 60 + 1;
/** 신호 봉 종가 대비 다음 1분봉 시가 상방 괴리 허용 상한(+0.5% = 50bps). */
const CHASE_GUARD_RATIO = 0.005;

export interface IntradayPendingOrder {
  id: string;
  signal: IntradaySignal;
  eligibleAtMs: number;
  expiresAtMs: number;
  remainingQty: number;
  requestedQty: number;
  /** 추격 가드 판정용 신호 봉 종가. 이전 체크포인트 호환을 위해 선택 항목으로 둔다. */
  signalPrice?: number;
}
export interface IntradaySubmittedOrder {
  orderId: string;
  atMs: number;
  side: "BUY" | "SELL";
  quantity: number;
  signal: IntradaySignal;
}
export interface IntradaySessionState {
  cash: number;
  quantity: number;
  averagePrice: number;
  lastPrice: number;
  pending: IntradayPendingOrder | null;
  lastBarMs: number | null;
  throughMs: number | null;
  nextSignalId: number;
  day: string;
  finalizedDay: string;
  stopped: boolean;
  totalEntryCost: number;
  tradeProceeds: number;
  entryAt: number;
  peak: number;
  holdingMinutes: number;
  completedPnl: number;
  previousVolume: number;
  dailyEntries: number;
  lastExitAt: number | null;
  dayBars: IntradayBar[];
  signalCheckpoint?: IntradaySignalCheckpoint;
  totalCosts: number;
  commissionCosts?: number;
  taxCosts?: number;
  slippageCosts?: number;
  diagnostics?: IntradayDiagnostics;
  lastCorporateActionTsMs?: number | null;
  tradingDayIndex?: number;
  entryDayIndex?: number | null;
  lastExitDayIndex?: number | null;
  entryAtr?: number | null;
  initialStopLevel?: number | null;
  stopLevel?: number | null;
  highestClose?: number | null;
  swingExitCheckedDay?: string;
  maxDrawdownPct: number;
  completedTrades: number;
  processedBars: number;
}

export function initialIntradayState(request: IntradayRequest): IntradaySessionState {
  return {
    cash: request.initialCash,
    quantity: 0,
    averagePrice: 0,
    lastPrice: 0,
    pending: null,
    lastBarMs: null,
    throughMs: null,
    nextSignalId: 0,
    day: "",
    finalizedDay: "",
    stopped: false,
    totalEntryCost: 0,
    tradeProceeds: 0,
    entryAt: 0,
    peak: request.initialCash,
    holdingMinutes: 0,
    completedPnl: 0,
    previousVolume: 0,
    dailyEntries: 0,
    lastExitAt: null,
    dayBars: [],
    totalCosts: 0,
    commissionCosts: 0,
    taxCosts: 0,
    slippageCosts: 0,
    diagnostics: {
      volumeRejectedSignals: 0,
      driftFilterRejectedSignals: 0,
      orbIncompleteOpeningDays: 0,
      entryControlBlockedSignals: 0,
      corporateActionAdjustments: 0,
      chaseGuardBlocked: 0,
    },
    lastCorporateActionTsMs: null,
    tradingDayIndex: 0,
    entryDayIndex: null,
    lastExitDayIndex: null,
    entryAtr: null,
    initialStopLevel: null,
    stopLevel: null,
    highestClose: null,
    swingExitCheckedDay: "",
    maxDrawdownPct: 0,
    completedTrades: 0,
    processedBars: 0,
  };
}

export function cancelIntradayPending(
  state: IntradaySessionState,
  atMs: number,
  reason = "사용자가 주문을 취소했습니다.",
): { state: IntradaySessionState; orderEvents: IntradayOrderEvent[] } {
  const next = structuredClone(state);
  const pending = next.pending;
  next.pending = null;
  return {
    state: next,
    orderEvents: pending
      ? [
          {
            orderId: pending.id,
            atMs,
            status: "CANCELLED",
            remainingQty: pending.remainingQty,
            reason,
          },
        ]
      : [],
  };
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
  if (isLegacyIntradayStrategyId(request.strategyId)) {
    throw new Error(`폐기된 분봉 전략은 실행할 수 없습니다: ${request.strategyId}`);
  }
  if (
    !Number.isFinite(options.throughMs) ||
    (inputState.throughMs !== null && options.throughMs < inputState.throughMs)
  ) {
    throw new Error("처리 시각은 이전 시각보다 빠를 수 없습니다.");
  }

  const state = structuredClone(inputState);
  let {
    cash,
    quantity,
    averagePrice,
    lastPrice,
    pending,
    lastBarMs,
    nextSignalId,
    day,
    finalizedDay,
    stopped,
    totalEntryCost,
    tradeProceeds,
    entryAt,
    peak,
    holdingMinutes,
    completedPnl,
    previousVolume,
    dailyEntries,
    dayBars,
  } = state;
  let lastExitAt = state.lastExitAt ?? -Infinity;
  let lastCorporateActionTsMs = state.lastCorporateActionTsMs ?? null;
  let tradingDayIndex = state.tradingDayIndex ?? 0;
  let entryDayIndex = state.entryDayIndex ?? null;
  let lastExitDayIndex = state.lastExitDayIndex ?? null;
  let highestClose = state.highestClose ?? null;
  let swingExitCheckedDay = state.swingExitCheckedDay ?? "";

  const allowOvernight = request.execution.holdingPolicy === "ALLOW_OVERNIGHT";
  const isB1 = request.strategyId === "intraday-strong-close-continuation";
  const isB2 = request.strategyId === "intraday-trend-pullback-swing";
  const isB3 = request.strategyId === "intraday-volatility-expansion-swing";
  const isEodSwing = isB2 || isB3;
  const cooldownMinutes =
    ("cooldownMinutes" in request.parameters ? request.parameters.cooldownMinutes : undefined) ?? 0;
  const maxHoldingMinutes =
    ("maxHoldingMinutes" in request.parameters
      ? request.parameters.maxHoldingMinutes
      : undefined) ?? 380;

  const corporateActions = (options.corporateActions ?? [])
    .slice()
    .sort((a, b) => a.effectiveTsMs - b.effectiveTsMs);
  const bars = inputBars
    .map((b) => intradayBarSchema.parse(b))
    .filter((b) => isIntradaySessionBar(b) && b.endMs <= options.throughMs)
    .sort((a, b) => a.endMs - b.endMs);
  if (
    bars.some(
      (b, i) =>
        (i > 0 && b.endMs === bars[i - 1]!.endMs) ||
        (lastBarMs !== null && b.endMs <= lastBarMs) ||
        (state.throughMs !== null && b.endMs <= state.throughMs),
    )
  ) {
    throw new Error("중복되거나 순서가 지난 분봉이 있습니다.");
  }

  const aggregated = new Map(
    aggregateIntradayBars([...dayBars, ...bars], request.timeframe).map((b) => [
      b.endMs,
      b,
    ]),
  );
  const signalModel = createIntradaySignalModel(request);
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
    chaseGuardBlocked: state.diagnostics?.chaseGuardBlocked ?? 0,
  };
  const orders: IntradaySubmittedOrder[] = [];
  const result = {
    signals: [] as IntradaySignal[],
    fills: [] as IntradayFill[],
    orderEvents: [] as IntradayOrderEvent[],
    equity: [] as IntradayEquity[],
    warnings: [] as string[],
    processedBars: state.processedBars,
    metrics: {
      totalCosts: state.totalCosts,
      commissionCosts: state.commissionCosts ?? 0,
      taxCosts: state.taxCosts ?? 0,
      slippageCosts: state.slippageCosts ?? 0,
      maxDrawdownPct: state.maxDrawdownPct,
      completedTrades: state.completedTrades,
    },
  };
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
    const wanted =
      side === "SELL"
        ? quantity
        : Math.min(
            Math.floor(
              (cash * request.parameters.allocationPct) / 100 / buyPrice,
            ),
            Math.floor((liquidity * execution.maxParticipationPct) / 100),
          );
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
      signalPrice: close,
    };
  };

  const tickRules = getKrxExecutionRules("KOSPI");
  const settlePending = (untilMs: number) => {
    if (!pending) return;
    const orderDay = intradayDate(pending.signal.atMs);
    const closeAt = Date.parse(`${orderDay}T15:20:00+09:00`);
    // B1은 최대 15:10 확정 봉 → 15:11 시가 체결을 허용하므로 매수 마감을 15:15로 둔다.
    const buyCutoffAt = isB1
      ? Date.parse(`${orderDay}T15:15:00+09:00`)
      : Date.parse(`${orderDay}T15:10:00+09:00`);
    const cutoffAt = pending.signal.side === "BUY" ? buyCutoffAt : closeAt;
    const terminalAt = Math.min(pending.expiresAtMs, cutoffAt, closeAt);
    if (untilMs < terminalAt) return;
    if (terminalAt === pending.expiresAtMs)
      event("EXPIRED", terminalAt, "주문 유효 시간이 지났습니다.");
    else if (pending.signal.side === "BUY")
      event("CANCELLED", terminalAt, "신규 진입 마감입니다.");
    else event("UNFILLED", terminalAt, "세션 종료 후 미체결 주문입니다.");
  };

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
    const barDay = intradayDate(bar.endMs);
    const minute = minuteOfDay(bar.endMs);
    const openAt = bar.endMs - MINUTE_MS;

    if (day !== barDay) {
      finishDay();
      if (!allowOvernight && quantity > 0) {
        stopped = true;
        break;
      }
      dayBars = [];
      if (day !== "") tradingDayIndex++;
      day = barDay;
      previousVolume = 0;
      dailyEntries = 0;
      lastExitAt = -Infinity;

      // 효력발생일이 경과한 자본변동(분할·병합)을 포지션·지표·거래량 프로파일에 동시 보정한다.
      if (corporateActions.length > 0) {
        const basisTsMs = lastCorporateActionTsMs ?? -1;
        const due = corporateActions.filter(
          (action) =>
            action.effectiveTsMs > basisTsMs && action.effectiveTsMs <= bar.endMs,
        );
        lastCorporateActionTsMs = bar.endMs;
        const ratio = due.reduce((acc, action) => acc * action.ratio, 1);
        if (due.length > 0 && ratio !== 1 && basisTsMs !== -1) {
          signalModel.onCorporateAction(ratio);
          if (highestClose !== null) highestClose /= ratio;
          if (pending) {
            const nextRemaining = Math.floor(pending.remainingQty * ratio);
            const nextRequested = Math.floor(pending.requestedQty * ratio);
            if (pending.signalPrice !== undefined) pending.signalPrice /= ratio;
            if (nextRemaining <= 0) {
              event(
                "CANCELLED",
                openAt,
                "자본변동 보정 후 주문 수량이 0이 되어 취소했습니다.",
              );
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
              highestClose = null;
              signalModel.onPositionClosed();
            } else {
              const retainedRatio =
                rawAdjustedQuantity > 0
                  ? Math.max(
                      0,
                      Math.min(1, adjusted.quantity / rawAdjustedQuantity),
                    )
                  : 0;
              totalEntryCost *= retainedRatio;
              quantity = adjusted.quantity;
              averagePrice = adjusted.avgEntryPrice;
            }
          }
          diagnostics.corporateActionAdjustments =
            (diagnostics.corporateActionAdjustments ?? 0) + 1;
        }
      }
    }

    settlePending(openAt);
    if (pending && openAt >= pending.eligibleAtMs) {
      const side = pending.signal.side;
      // 추격 가드: 매수 신호 봉 종가 대비 체결 예정 시가가 +0.5% 초과 급등하면 진입 취소
      if (
        side === "BUY" &&
        pending.signalPrice !== undefined &&
        pending.signalPrice > 0 &&
        (bar.open - pending.signalPrice) / pending.signalPrice > CHASE_GUARD_RATIO
      ) {
        event(
          "CANCELLED",
          openAt,
          "신호 봉 종가 대비 체결 시가 괴리가 +0.5%를 초과해 진입을 취소했습니다.",
        );
        diagnostics.chaseGuardBlocked = (diagnostics.chaseGuardBlocked ?? 0) + 1;
      } else {
        const slipped =
          bar.open *
          (1 + ((side === "BUY" ? 1 : -1) * execution.slippageBps) / 10_000);
        const tick = tickSizeAt(tickRules, slipped, openAt);
        const price = roundToTick(
          Math.max(tick, slipped),
          tick,
          side === "BUY" ? "up" : "down",
        );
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
          const gross = price * qty;
          const commission = (gross * execution.commissionBps) / 10_000;
          const tax = side === "SELL" ? (gross * execution.taxBps) / 10_000 : 0;
          const slippage = Math.abs(price - bar.open) * qty;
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
              dailyEntries++;
              totalEntryCost = 0;
              tradeProceeds = 0;
            }
            averagePrice = (averagePrice * quantity + gross) / (quantity + qty);
            totalEntryCost += gross + commission;
            quantity += qty;
            cash -= gross + commission;
            if (isNewPosition && isEodSwing) {
              highestClose = averagePrice;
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
              highestClose = null;
              signalModel.onPositionClosed();
            }
          }
          pending.remainingQty -= qty;
          if (pending.remainingQty === 0) pending = null;
        }
      }
    }

    settlePending(bar.endMs);
    const signalBar = aggregated.get(bar.endMs);
    const tradingEnabled = bar.endMs > (options.signalAfterMs ?? -Infinity);
    const decision = signalModel.onMinute(bar, signalBar, tradingEnabled);
    dayBars.push(bar);

    // 1) 당일 청산 전략(A1~A3): 최대 보유 시간(분) 만료 청산
    const holdingExpired =
      !allowOvernight &&
      tradingEnabled &&
      quantity > 0 &&
      bar.endMs - entryAt >= maxHoldingMinutes * MINUTE_MS;
    if (holdingExpired) {
      if (pending?.signal.side === "BUY")
        event(
          "CANCELLED",
          bar.endMs,
          "최대 보유 시간으로 미체결 매수를 취소했습니다.",
        );
      order("SELL", bar.endMs, "MAX_HOLD", bar.close, bar.volume);
    }

    // 2) B1 익일 첫 1분봉(09:01) 갭 손절 즉시 판정(09:02 시가 체결) 및 마감 경과 안전 청산
    let b1MinuteExited = false;
    if (
      tradingEnabled &&
      isB1 &&
      quantity > 0 &&
      entryDayIndex !== null &&
      tradingDayIndex > entryDayIndex
    ) {
      const elapsed = minute - 9 * 60;
      const gapThreshold =
        averagePrice * (1 - request.parameters.gapStopPct / 100);
      if (
        minute === FIRST_MINUTE &&
        (bar.open <= gapThreshold || bar.close <= gapThreshold)
      ) {
        order("SELL", bar.endMs, "GAP_STOP", bar.close, bar.volume);
        b1MinuteExited = true;
      } else if (elapsed > request.parameters.exitDeadlineMinutes && !pending) {
        // 09:30 봉 누락 등으로 마감 시각을 지난 경우 첫 관측 1분봉에서 즉시 전량 청산한다.
        order("SELL", bar.endMs, "TIME_EXIT", bar.close, bar.volume);
        b1MinuteExited = true;
      }
    }

    // 3) 확정 5분봉 신호 평가 (장중 청산 + 신규 진입)
    if (tradingEnabled && signalBar && !holdingExpired && !b1MinuteExited) {
      if (decision.volumeRejected) diagnostics.volumeRejectedSignals++;
      const pnl =
        averagePrice > 0 ? (signalBar.close / averagePrice - 1) * 100 : 0;
      let exitReason: IntradaySignal["reason"] | null = null;

      if (quantity > 0) {
        if (!allowOvernight) {
          // A1, A2, A3: 손절 우선(보수적 가정) → 익절
          const stopLossPct =
            "stopLossPct" in request.parameters ? request.parameters.stopLossPct : 0;
          const takeProfitPct =
            request.strategyId === "intraday-opening-range-breakout"
              ? (signalModel.a2TakeProfitPct() ?? request.parameters.takeProfitPct)
              : "takeProfitPct" in request.parameters
                ? request.parameters.takeProfitPct
                : Infinity;
          if (stopLossPct > 0 && pnl <= -stopLossPct) exitReason = "STOP_LOSS";
          else if (decision.exit) exitReason = decision.exit;
          else if (pnl >= takeProfitPct) exitReason = "TAKE_PROFIT";
        } else if (isB1 && entryDayIndex !== null && tradingDayIndex > entryDayIndex) {
          const elapsed = minute - 9 * 60;
          if (pnl <= -request.parameters.gapStopPct) exitReason = "GAP_STOP";
          else if (pnl >= request.parameters.takeProfitPct)
            exitReason = "TAKE_PROFIT";
          else if (elapsed >= request.parameters.exitDeadlineMinutes)
            exitReason = "TIME_EXIT";
        } else if (isB2) {
          if (pnl >= request.parameters.takeProfitPct) exitReason = "TAKE_PROFIT";
        }
      }

      if (exitReason) {
        if (pending?.signal.side === "BUY")
          event(
            "CANCELLED",
            bar.endMs,
            "청산 신호로 미체결 매수를 취소했습니다.",
          );
        order("SELL", bar.endMs, exitReason, bar.close, previousVolume || bar.volume);
      } else if (decision.entry) {
        const withinEntryCutoff = isB1 ? minute <= ENTRY_CUTOFF : minute < ENTRY_CUTOFF;
        const controlsOk =
          !quantity &&
          !pending &&
          withinEntryCutoff &&
          bar.endMs >= lastExitAt + cooldownMinutes * MINUTE_MS;
        if (!controlsOk) {
          diagnostics.entryControlBlockedSignals++;
        } else {
          order("BUY", bar.endMs, decision.entry, bar.close, bar.volume);
        }
      }
    }

    // 4) B2·B3 거래일말(15:15 확정 종가 → 15:16 시가 체결) 손절·추적 손절·최대 보유일(진입일 1일차) 판정
    if (
      tradingEnabled &&
      isEodSwing &&
      minute >= EXIT &&
      swingExitCheckedDay !== barDay
    ) {
      swingExitCheckedDay = barDay;
      if (quantity > 0) {
        highestClose = Math.max(highestClose ?? bar.close, bar.close);
        const holdingDays =
          entryDayIndex !== null ? tradingDayIndex - entryDayIndex + 1 : 1;
        let swingExit: IntradaySignal["reason"] | null = null;
        if (
          bar.close <=
          averagePrice * (1 - request.parameters.stopLossPct / 100)
        ) {
          swingExit = "STOP_LOSS";
        } else if (
          highestClose !== null &&
          bar.close <=
            highestClose * (1 - request.parameters.trailingStopPct / 100)
        ) {
          swingExit = "TRAILING_STOP";
        } else if (holdingDays >= request.parameters.maxHoldingDays) {
          swingExit = "MAX_HOLD";
        }
        if (swingExit) {
          if (pending?.signal.side === "BUY")
            event(
              "CANCELLED",
              bar.endMs,
              "스윙 청산 신호로 미체결 매수를 취소했습니다.",
            );
          order("SELL", bar.endMs, swingExit, bar.close, bar.volume);
        }
      }
    }

    // 5) DAY_ONLY 전략(A1~A3): 15:15 종가 판정 → 15:16 시가 당일 청산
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

  Object.assign(state, {
    cash,
    quantity,
    averagePrice,
    lastPrice,
    pending,
    lastBarMs,
    throughMs: options.throughMs,
    nextSignalId,
    day,
    finalizedDay,
    stopped,
    totalEntryCost,
    tradeProceeds,
    entryAt,
    peak,
    holdingMinutes,
    completedPnl,
    previousVolume,
    dailyEntries,
    lastExitAt: Number.isFinite(lastExitAt) ? lastExitAt : null,
    dayBars,
    signalCheckpoint: signalModel.checkpoint(),
    totalCosts: result.metrics.totalCosts,
    commissionCosts: result.metrics.commissionCosts,
    taxCosts: result.metrics.taxCosts,
    slippageCosts: result.metrics.slippageCosts,
    diagnostics,
    lastCorporateActionTsMs,
    tradingDayIndex,
    entryDayIndex,
    lastExitDayIndex,
    entryAtr: null,
    initialStopLevel: null,
    stopLevel: null,
    highestClose,
    swingExitCheckedDay,
    maxDrawdownPct: result.metrics.maxDrawdownPct,
    completedTrades: result.metrics.completedTrades,
    processedBars: result.processedBars,
  });

  return {
    state,
    signals: result.signals,
    fills: result.fills,
    orderEvents: result.orderEvents,
    orders,
    equity: result.equity,
    warnings: result.warnings,
  };
}
