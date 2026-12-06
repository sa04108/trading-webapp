import { kstDateOf } from "../../../../runtime/modules/market-data/domain/kst-date.js";
import type { BrokerOrderbook, BrokerQuote, TradingBroker } from "./broker-port.js";

export const QUOTE_MAX_AGE_MS = 30_000;
export const QUOTE_MAX_FUTURE_MS = 5_000;
/** 양방향 호가 스프레드가 기준가의 5%를 넘으면 왜곡된 호가로 간주한다. */
export const ORDERBOOK_MAX_SPREAD_RATIO = 0.05;
const QUOTE_CHUNK_SIZE = 200;

export type QuoteMarketData = Pick<TradingBroker, "quotes" | "orderbook">;

export interface FreshQuote {
  symbol: string;
  price: number;
  timestampMs: number;
  source: "TRADE" | "ORDERBOOK";
}

export interface UnreadyQuote {
  symbol: string;
  retryable: boolean;
  reason: string;
}

export interface QuoteResolution {
  quotes: Map<string, FreshQuote>;
  unready: UnreadyQuote[];
}

/** 현재 시각 대비 허용 범위(-30초 ~ +5초) 안의 시세 시각인지 검사한다. */
export function isFreshQuoteTimestamp(timestampMs: number | null | undefined, nowMs: number): boolean {
  return typeof timestampMs === "number"
    && Number.isFinite(timestampMs)
    && timestampMs <= nowMs + QUOTE_MAX_FUTURE_MS
    && nowMs - timestampMs <= QUOTE_MAX_AGE_MS;
}

function kstRegularOpenMs(nowMs: number): number {
  return Date.parse(`${kstDateOf(nowMs)}T09:00:00+09:00`);
}

function formatAge(ageMs: number): string {
  const seconds = Math.max(1, Math.round(ageMs / 1000));
  if (seconds < 60) return `${seconds}초 전`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours}시간 ${remMin}분 전` : `${hours}시간 전`;
}

function formatKstHms(ms: number): string {
  return new Date(ms + 9 * 3_600_000).toISOString().slice(11, 19);
}

function formatFutureReason(symbol: string, timestampMs: number, nowMs: number, label: "체결" | "호가"): string {
  const aheadSec = Math.max(1, Math.round((timestampMs - nowMs) / 1000));
  return `${symbol} (${label} 시각이 서버보다 ${aheadSec}초 빠름: ${formatKstHms(timestampMs)} vs ${formatKstHms(nowMs)})`;
}

function describeTradeState(trade: BrokerQuote | undefined, nowMs: number): string {
  if (!trade) return "체결 시세 없음";
  if (trade.timestampMs === null || !Number.isFinite(trade.timestampMs)) return "체결 시각 없음";
  if (!Number.isFinite(trade.price) || trade.price <= 0) return "체결 가격 없음";
  return `마지막 체결 ${formatAge(nowMs - trade.timestampMs)}`;
}

function resolveFromOrderbook(
  symbol: string,
  orderbook: BrokerOrderbook | null,
  trade: BrokerQuote | undefined,
  nowMs: number,
): { ok: true; quote: FreshQuote } | { ok: false; retryable: boolean; detail: string } {
  if (!orderbook || orderbook.symbol !== symbol) {
    return { ok: false, retryable: true, detail: "호가 없음" };
  }
  if (!Number.isFinite(orderbook.timestampMs)) {
    return { ok: false, retryable: true, detail: "호가 시각 없음" };
  }
  if (orderbook.timestampMs > nowMs + QUOTE_MAX_FUTURE_MS) {
    return { ok: false, retryable: false, detail: formatFutureReason(symbol, orderbook.timestampMs, nowMs, "호가") };
  }
  const openMs = kstRegularOpenMs(nowMs);
  if (nowMs >= openMs && orderbook.timestampMs < openMs) {
    return { ok: false, retryable: true, detail: "개장 전 호가" };
  }
  if (nowMs - orderbook.timestampMs > QUOTE_MAX_AGE_MS) {
    return { ok: false, retryable: true, detail: `호가 ${formatAge(nowMs - orderbook.timestampMs)}` };
  }

  let bestAsk = Infinity;
  for (const level of orderbook.asks) {
    if (Number.isFinite(level.price) && level.price > 0 && Number.isSafeInteger(level.volume) && level.volume > 0) {
      if (level.price < bestAsk) bestAsk = level.price;
    }
  }
  let bestBid = -Infinity;
  for (const level of orderbook.bids) {
    if (Number.isFinite(level.price) && level.price > 0 && Number.isSafeInteger(level.volume) && level.volume > 0) {
      if (level.price > bestBid) bestBid = level.price;
    }
  }
  if (!Number.isFinite(bestAsk) || !Number.isFinite(bestBid)) {
    return { ok: false, retryable: true, detail: "양방향 호가 없음" };
  }
  // 동시호가·단일가 VI에서는 매수호가가 매도호가 이상으로 교차되므로 정상 접속매매 호가만 허용한다.
  if (bestBid >= bestAsk) {
    return { ok: false, retryable: true, detail: "동시호가·단일가 대기" };
  }
  const rawMid = (bestBid + bestAsk) / 2;
  const spreadRatio = (bestAsk - bestBid) / rawMid;
  if (!Number.isFinite(spreadRatio) || spreadRatio > ORDERBOOK_MAX_SPREAD_RATIO) {
    return { ok: false, retryable: true, detail: `호가 스프레드 과다 ${(spreadRatio * 100).toFixed(1)}%` };
  }

  // 당일 정규장 체결가가 현재 정상 호가 범위 안에 있으면 체결가를 유지하고, 아니면 정수 중간가를 사용한다.
  const tradeIsRegularSession = Boolean(
    trade
    && Number.isSafeInteger(trade.price)
    && trade.price > 0
    && trade.timestampMs !== null
    && Number.isFinite(trade.timestampMs)
    && !(nowMs >= openMs && trade.timestampMs < openMs)
    && trade.price >= bestBid
    && trade.price <= bestAsk,
  );
  const price = tradeIsRegularSession ? trade!.price : Math.round(rawMid);
  if (!Number.isSafeInteger(price) || price <= 0) {
    return { ok: false, retryable: true, detail: "호가 기준가 계산 불가" };
  }
  return {
    ok: true,
    quote: { symbol, price, timestampMs: orderbook.timestampMs, source: "ORDERBOOK" },
  };
}

/**
 * 주문용 최신 시세를 확보한다.
 * 1차 체결 시세가 30초 이내면 그대로 쓰고, 오래됐거나 미체결이면 정상 양방향 최신 호가로 보조한다.
 */
export async function resolveFreshQuotes(
  marketData: QuoteMarketData,
  symbols: readonly string[],
  now: () => number,
): Promise<QuoteResolution> {
  const unique = [...new Set(symbols)];
  const quotes = new Map<string, FreshQuote>();
  const unready: UnreadyQuote[] = [];
  if (!unique.length) return { quotes, unready };

  const fetched: BrokerQuote[] = [];
  for (let i = 0; i < unique.length; i += QUOTE_CHUNK_SIZE) {
    fetched.push(...await marketData.quotes(unique.slice(i, i + QUOTE_CHUNK_SIZE)));
  }
  const bySymbol = new Map(fetched.map((item) => [item.symbol, item]));

  for (const symbol of unique) {
    const trade = bySymbol.get(symbol);
    const time = now();

    if (trade && trade.timestampMs !== null && Number.isFinite(trade.timestampMs) && trade.timestampMs > time + QUOTE_MAX_FUTURE_MS) {
      unready.push({ symbol, retryable: false, reason: formatFutureReason(symbol, trade.timestampMs, time, "체결") });
      continue;
    }

    if (trade && Number.isFinite(trade.price) && trade.price > 0 && isFreshQuoteTimestamp(trade.timestampMs, time)) {
      quotes.set(symbol, { symbol, price: trade.price, timestampMs: trade.timestampMs!, source: "TRADE" });
      continue;
    }

    const tradeState = describeTradeState(trade, time);
    if (!marketData.orderbook) {
      unready.push({ symbol, retryable: true, reason: `${symbol} (${tradeState})` });
      continue;
    }

    const book = await marketData.orderbook(symbol);
    const obTime = now();
    const fallback = resolveFromOrderbook(symbol, book, trade, obTime);
    if (fallback.ok) {
      quotes.set(symbol, fallback.quote);
    } else if (!fallback.retryable) {
      unready.push({ symbol, retryable: false, reason: fallback.detail });
    } else {
      unready.push({ symbol, retryable: true, reason: `${symbol} (${tradeState} · ${fallback.detail})` });
    }
  }

  return { quotes, unready };
}

/** 대기·오류 표시용으로 미확보 종목 사유를 최대 3건까지 요약한다. */
export function summarizeUnreadyQuotes(unready: readonly UnreadyQuote[], limit = 3): string {
  const shown = unready.slice(0, limit).map((item) => item.reason).join(", ");
  return unready.length > limit ? `${shown} 외 ${unready.length - limit}종목` : shown;
}
