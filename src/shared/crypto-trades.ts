import type {
  CryptoBacktestRequest,
  CryptoBacktestResult,
  CryptoSignalReason,
  CryptoTrade,
} from "./crypto-short-term.js";

/** 백테스트 거래 표(TradesTable)에서 사용하는 코인 청산 거래 요약 행. */
export interface CryptoRoundTripTrade {
  id: string;
  symbol: string;
  quantity: number;
  entryTsMs: number;
  exitTsMs: number;
  entryPrice: number;
  exitPrice: number;
  costs: number;
  netPnl: number;
  returnPct: number;
  holdingTimeMs: number;
  exitReason: CryptoSignalReason;
}

/** 종료 시점에 미청산 상태로 남은 코인 보유 포지션 요약 행. */
export interface CryptoOpenPosition {
  symbol: string;
  quantity: number;
  entryTsMs: number;
  entryPrice: number;
  entryCosts: number;
  lastPrice: number;
  lastPriceTsMs: number;
  unrealizedPnl: number;
  returnPct: number;
  holdingTimeMs: number;
}

export interface CryptoTradeSummary {
  trades: CryptoRoundTripTrade[];
  openPosition: CryptoOpenPosition | null;
  tradeCount: number;
  winRate: number | null;
  averageHoldingMs: number | null;
}

/**
 * 체결 목록(BUY/SELL)을 매수-매도 쌍 거래 행과 종료 시점 미청산 포지션으로 정리한다.
 * 단일 종목·단일 포지션 규칙에 맞춰 현금 잔고를 재계산해 미청산 평가금액을 역산한다.
 */
export function summarizeCryptoTrades(
  result: Pick<CryptoBacktestResult, "trades" | "finalEquity" | "equityCurve">,
  request: Pick<CryptoBacktestRequest, "initialCash">,
): CryptoTradeSummary {
  const trades: CryptoRoundTripTrade[] = [];
  let cash = request.initialCash;
  let openBuy: CryptoTrade | null = null;
  let totalHoldingMs = 0;
  let wins = 0;

  for (const fill of result.trades) {
    if (fill.side === "BUY") {
      cash = Math.max(0, cash - (fill.quantity * fill.price + fill.fee));
      openBuy = fill;
      continue;
    }

    const proceeds = fill.quantity * fill.price - fill.fee;
    cash += proceeds;

    if (!openBuy) continue;

    const entryCost = openBuy.quantity * openBuy.price + openBuy.fee;
    const netPnl = fill.pnl ?? proceeds - entryCost;
    const holdingTimeMs = Math.max(0, fill.filledAtMs - openBuy.filledAtMs);
    const returnPct = entryCost > 0 ? (netPnl / entryCost) * 100 : 0;

    trades.push({
      id: fill.id,
      symbol: fill.market,
      quantity: fill.quantity,
      entryTsMs: openBuy.filledAtMs,
      exitTsMs: fill.filledAtMs,
      entryPrice: openBuy.price,
      exitPrice: fill.price,
      costs: openBuy.fee + fill.fee,
      netPnl,
      returnPct,
      holdingTimeMs,
      exitReason: fill.reason,
    });

    totalHoldingMs += holdingTimeMs;
    if (netPnl > 0) wins += 1;
    openBuy = null;
  }

  let openPosition: CryptoOpenPosition | null = null;
  if (openBuy && openBuy.quantity > 0) {
    const lastTsMs = result.equityCurve.at(-1)?.tsMs ?? openBuy.filledAtMs;
    const marketValue = Math.max(0, result.finalEquity - cash);
    const lastPrice = marketValue / openBuy.quantity;
    const entryCost = openBuy.quantity * openBuy.price + openBuy.fee;
    const unrealizedPnl = marketValue - entryCost;
    openPosition = {
      symbol: openBuy.market,
      quantity: openBuy.quantity,
      entryTsMs: openBuy.filledAtMs,
      entryPrice: openBuy.price,
      entryCosts: openBuy.fee,
      lastPrice,
      lastPriceTsMs: lastTsMs,
      unrealizedPnl,
      returnPct: entryCost > 0 ? (unrealizedPnl / entryCost) * 100 : 0,
      holdingTimeMs: Math.max(0, lastTsMs - openBuy.filledAtMs),
    };
  }

  return {
    trades,
    openPosition,
    tradeCount: trades.length,
    winRate: trades.length > 0 ? (wins / trades.length) * 100 : null,
    averageHoldingMs: trades.length > 0 ? totalHoldingMs / trades.length : null,
  };
}
