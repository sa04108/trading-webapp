import type {
  CryptoBacktestRequest,
  CryptoBacktestResult,
  CryptoSignalReason,
  CryptoTrade,
} from "./crypto.js";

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
  /** 포트폴리오 모드를 포함한 전체 미청산 포지션 목록. */
  openPositions: CryptoOpenPosition[];
  tradeCount: number;
  winRate: number | null;
  averageHoldingMs: number | null;
}

/**
 * 체결 목록(BUY/SELL)을 종목별 매수-매도 쌍 거래 행과 종료 시점 미청산 포지션으로 정리한다.
 * 단일 종목과 다종목 포트폴리오 모두 종목별로 미청산 매수를 독립 추적한다.
 */
export function summarizeCryptoTrades(
  result: Pick<CryptoBacktestResult, "trades" | "finalEquity" | "equityCurve">,
  request: Pick<CryptoBacktestRequest, "initialCash">,
): CryptoTradeSummary {
  const trades: CryptoRoundTripTrade[] = [];
  let cash = request.initialCash;
  const openBuys = new Map<string, CryptoTrade>();
  let totalHoldingMs = 0;
  let wins = 0;

  for (const fill of result.trades) {
    if (fill.side === "BUY") {
      cash = Math.max(0, cash - (fill.quantity * fill.price + fill.fee));
      openBuys.set(fill.market, fill);
      continue;
    }

    const proceeds = fill.quantity * fill.price - fill.fee;
    cash += proceeds;

    const openBuy = openBuys.get(fill.market);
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
    openBuys.delete(fill.market);
  }

  const openPositions: CryptoOpenPosition[] = [];
  const lastTsMs = result.equityCurve.at(-1)?.tsMs;
  const totalOpenMarketValue = Math.max(0, result.finalEquity - cash);
  const totalOpenCost = [...openBuys.values()].reduce(
    (sum, fill) => sum + fill.quantity * fill.price + fill.fee,
    0,
  );
  for (const openBuy of openBuys.values()) {
    if (openBuy.quantity <= 0) continue;
    const entryCost = openBuy.quantity * openBuy.price + openBuy.fee;
    // 단일 미청산이면 잔여 평가액 전체를 사용하고, 복수 미청산이면 원가 비중으로 추정 배분한다.
    const marketValue =
      openBuys.size === 1
        ? totalOpenMarketValue
        : totalOpenCost > 0
          ? totalOpenMarketValue * (entryCost / totalOpenCost)
          : entryCost;
    const lastPrice = marketValue / openBuy.quantity;
    const unrealizedPnl = marketValue - entryCost;
    const ts = lastTsMs ?? openBuy.filledAtMs;
    openPositions.push({
      symbol: openBuy.market,
      quantity: openBuy.quantity,
      entryTsMs: openBuy.filledAtMs,
      entryPrice: openBuy.price,
      entryCosts: openBuy.fee,
      lastPrice,
      lastPriceTsMs: ts,
      unrealizedPnl,
      returnPct: entryCost > 0 ? (unrealizedPnl / entryCost) * 100 : 0,
      holdingTimeMs: Math.max(0, ts - openBuy.filledAtMs),
    });
  }

  return {
    trades,
    openPosition: openPositions[0] ?? null,
    openPositions,
    tradeCount: trades.length,
    winRate: trades.length > 0 ? (wins / trades.length) * 100 : null,
    averageHoldingMs: trades.length > 0 ? totalHoldingMs / trades.length : null,
  };
}
