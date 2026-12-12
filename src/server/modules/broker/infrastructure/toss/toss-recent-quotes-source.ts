import type { QuoteBar } from "../../../../../shared/schemas/recent-quotes.js";
import type { StockRecentQuotesPort, StockQuotePage } from "../../../market-data/application/recent-quotes-service.js";
import type { TossClient } from "./toss-client.js";

const ISO_TIMESTAMP_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 응답이 올바르지 않습니다`);
  }
  return value as Record<string, unknown>;
}

function asPositiveNumber(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value)) {
    throw new Error(`${label} 값이 올바르지 않습니다`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || (!allowZero && num <= 0) || (allowZero && num < 0)) {
    throw new Error(`${label} 범위가 올바르지 않습니다`);
  }
  return num;
}

/** 토스 OpenAPI 수정주가 캔들·현재가 조회 어댑터. */
export class TossRecentQuotesSource implements StockRecentQuotesPort {
  constructor(private readonly client: Pick<TossClient, "request"> | null) {}

  get configured(): boolean {
    return this.client !== null;
  }

  async fetchCandlesPage(
    symbol: string,
    interval: "1m" | "1d",
    options: { beforeMs?: number; count?: number; signal?: AbortSignal } = {},
  ): Promise<StockQuotePage> {
    if (!this.client) {
      throw new Error("토스 연결이 설정되지 않았습니다.");
    }
    const count = Math.max(1, Math.min(200, options.count ?? 200));
    const query = new URLSearchParams({
      symbol,
      interval,
      count: String(count),
      adjusted: "true",
    });
    if (options.beforeMs !== undefined) {
      query.set("before", new Date(options.beforeMs).toISOString());
    }
    const raw = asObject(
      await this.client.request(`/api/v1/candles?${query}`, { signal: options.signal }),
      "토스 캔들",
    );
    const result = asObject(raw.result, "토스 캔들 결과");
    if (
      !Array.isArray(result.candles) ||
      !(result.nextBefore === undefined || result.nextBefore === null || typeof result.nextBefore === "string")
    ) {
      throw new Error("토스 캔들 페이지 형식이 올바르지 않습니다");
    }

    const byTime = new Map<number, QuoteBar>();
    for (const item of result.candles) {
      const row = asObject(item, "토스 캔들 행");
      if (typeof row.timestamp !== "string" || !ISO_TIMESTAMP_WITH_TZ.test(row.timestamp) || row.currency !== "KRW") {
        continue;
      }
      const timeMs = Date.parse(row.timestamp);
      if (!Number.isFinite(timeMs)) continue;
      const open = asPositiveNumber(row.openPrice, "시가");
      const high = asPositiveNumber(row.highPrice, "고가");
      const low = asPositiveNumber(row.lowPrice, "저가");
      const close = asPositiveNumber(row.closePrice, "종가");
      const volume = asPositiveNumber(row.volume, "거래량", true);
      if (low > Math.min(open, close) || high < Math.max(open, close)) continue;
      byTime.set(timeMs, { timeMs, open, high, low, close, volume });
    }

    const bars = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
    let nextBeforeMs: number | null = null;
    if (typeof result.nextBefore === "string" && ISO_TIMESTAMP_WITH_TZ.test(result.nextBefore)) {
      const parsed = Date.parse(result.nextBefore);
      if (Number.isFinite(parsed)) nextBeforeMs = parsed;
    }

    return { bars, nextBeforeMs };
  }

  async fetchLivePrice(
    symbol: string,
    signal?: AbortSignal,
  ): Promise<{ price: number; atMs: number | null } | null> {
    if (!this.client) return null;
    const raw = asObject(
      await this.client.request(`/api/v1/prices?${new URLSearchParams({ symbols: symbol })}`, { signal }),
      "토스 현재가",
    );
    if (!Array.isArray(raw.result) || raw.result.length === 0) return null;
    const row = asObject(raw.result[0], "토스 현재가 행");
    if (row.symbol !== symbol || row.currency !== "KRW") return null;
    const price = asPositiveNumber(row.lastPrice, "현재가", true);
    if (price <= 0) return null;
    const atMs =
      typeof row.timestamp === "string" && ISO_TIMESTAMP_WITH_TZ.test(row.timestamp)
        ? Date.parse(row.timestamp)
        : null;
    return { price, atMs: atMs !== null && Number.isFinite(atMs) ? atMs : null };
  }

  /** 로컬 시가총액 DB가 비어 있을 때 폴백으로 쓰는 토스 국내 시장 랭킹 심볼 목록. */
  async fetchTopSymbols(signal?: AbortSignal): Promise<string[]> {
    if (!this.client) return [];
    const query = new URLSearchParams({
      type: "MARKET_TRADING_AMOUNT",
      marketCountry: "KR",
      duration: "1d",
      count: "100",
    });
    const raw = asObject(
      await this.client.request(`/api/v1/rankings?${query}`, { signal }),
      "토스 랭킹",
    );
    const result = asObject(raw.result, "토스 랭킹 결과");
    if (!Array.isArray(result.rankings)) return [];
    const symbols: string[] = [];
    for (const item of result.rankings) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const sym = (item as Record<string, unknown>).symbol;
      if (typeof sym === "string" && /^\d{6}$/.test(sym)) {
        symbols.push(sym);
      }
    }
    return symbols;
  }
}
