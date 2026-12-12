import type { StockInfo } from "../../../../runtime/modules/market-data/application/ports.js";
import type { UpbitKrwMarket } from "../../../../shared/crypto.js";
import {
  getQuoteAssetType,
  QUOTE_TOP_PAGE_SIZE,
  type QuoteAssetFilter,
  type QuoteAssetType,
  type QuoteBar,
  type QuoteCandlesResponse,
  type QuoteTickerResponse,
  type QuoteTimeframe,
  type QuoteTopResponse,
} from "../../../../shared/schemas/recent-quotes.js";
import type { SymbolDirectoryEntry } from "../../../../shared/schemas/symbol-library.js";
import type { SymbolLibraryService } from "./symbol-library-service.js";

const KST_OFFSET_MS = 9 * 3_600_000;
const DAY_MS = 86_400_000;
const COIN_DIRECTORY_TTL_MS = 30 * 60_000;
const HEAD_CACHE_TTL_MS = 10_000;
const HISTORY_CACHE_TTL_MS = 10 * 60_000;
const TICKER_CACHE_TTL_MS = 5_000;
const TOP_RANKING_CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHE_ENTRIES = 300;

export interface StockQuotePage {
  bars: QuoteBar[];
  nextBeforeMs: number | null;
}

export interface StockRecentQuotesPort {
  readonly configured: boolean;
  fetchCandlesPage(
    symbol: string,
    interval: "1m" | "1d",
    options?: { beforeMs?: number; count?: number; signal?: AbortSignal },
  ): Promise<StockQuotePage>;
  fetchLivePrice(symbol: string, signal?: AbortSignal): Promise<{ price: number; atMs: number | null } | null>;
  fetchTopSymbols?(signal?: AbortSignal): Promise<string[]>;
}

export interface CryptoRecentQuotesPort {
  listMarkets(signal?: AbortSignal): Promise<readonly UpbitKrwMarket[]>;
  fetchCandlesPage(
    market: string,
    timeframe: QuoteTimeframe,
    options?: { beforeMs?: number; count?: number; signal?: AbortSignal },
  ): Promise<{ bars: QuoteBar[]; nextBeforeMs: number | null }>;
  fetchTicker(
    market: string,
    signal?: AbortSignal,
  ): Promise<{ price: number; change: number; changePct: number; atMs: number | null }>;
  fetchMarketCapOrder?(signal?: AbortSignal): Promise<string[]>;
  fetchTradingValues24h?(markets: readonly string[], signal?: AbortSignal): Promise<Map<string, number>>;
}

export class RecentQuotesError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "RecentQuotesError";
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MINUTE_BUCKET_MS: Partial<Record<QuoteTimeframe, number>> = {
  "5m": 5 * 60_000,
  "10m": 10 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
};

function kstDateKey(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 캔들 시각을 목표 봉 주기의 버킷 시작 시각(UTC epoch ms)으로 정규화한다. */
function bucketTimeMs(timeMs: number, timeframe: QuoteTimeframe): number {
  if (timeframe === "1m" || timeframe === "1d") return timeMs;
  const fixedMs = MINUTE_BUCKET_MS[timeframe];
  if (fixedMs !== undefined) {
    return Math.floor(timeMs / fixedMs) * fixedMs;
  }
  if (timeframe === "4h") {
    const kstMs = timeMs + KST_OFFSET_MS;
    const kstDayStart = Math.floor(kstMs / DAY_MS) * DAY_MS;
    const offsetInDay = kstMs - kstDayStart;
    const slot = Math.floor(offsetInDay / (4 * 3_600_000)) * (4 * 3_600_000);
    return kstDayStart + slot - KST_OFFSET_MS;
  }
  const kstDate = new Date(timeMs + KST_OFFSET_MS);
  if (timeframe === "1w") {
    const dayOfWeek = (kstDate.getUTCDay() + 6) % 7; // 월요일 = 0
    kstDate.setUTCDate(kstDate.getUTCDate() - dayOfWeek);
    kstDate.setUTCHours(0, 0, 0, 0);
    return kstDate.getTime() - KST_OFFSET_MS;
  }
  // 1mo
  kstDate.setUTCDate(1);
  kstDate.setUTCHours(0, 0, 0, 0);
  return kstDate.getTime() - KST_OFFSET_MS;
}

/** 원시 1분봉·일봉 목록을 목표 봉 주기로 집계한다. */
export function aggregateQuoteBars(bars: readonly QuoteBar[], timeframe: QuoteTimeframe): QuoteBar[] {
  if (bars.length === 0) return [];
  const sorted = [...bars].sort((a, b) => a.timeMs - b.timeMs);
  if (timeframe === "1m" || timeframe === "1d") {
    const dedup = new Map<number, QuoteBar>();
    for (const bar of sorted) dedup.set(bar.timeMs, bar);
    return [...dedup.values()];
  }
  const grouped = new Map<number, QuoteBar>();
  for (const bar of sorted) {
    const key = bucketTimeMs(bar.timeMs, timeframe);
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        timeMs: key,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.volume += bar.volume;
    }
  }
  return [...grouped.values()].sort((a, b) => a.timeMs - b.timeMs);
}

const STOCK_PAGE_BUDGET: Record<QuoteTimeframe, { interval: "1m" | "1d"; maxPages: number; targetBars: number }> = {
  "1m": { interval: "1m", maxPages: 1, targetBars: 150 },
  "5m": { interval: "1m", maxPages: 2, targetBars: 80 },
  "10m": { interval: "1m", maxPages: 3, targetBars: 60 },
  "15m": { interval: "1m", maxPages: 4, targetBars: 50 },
  "30m": { interval: "1m", maxPages: 5, targetBars: 40 },
  "1h": { interval: "1m", maxPages: 6, targetBars: 30 },
  "4h": { interval: "1m", maxPages: 8, targetBars: 20 },
  "1d": { interval: "1d", maxPages: 1, targetBars: 150 },
  "1w": { interval: "1d", maxPages: 3, targetBars: 80 },
  "1mo": { interval: "1d", maxPages: 6, targetBars: 48 },
};

export interface RecentQuotesServiceDeps {
  symbolLibrary: SymbolLibraryService;
  lookupStocks: (codes: string[]) => Promise<StockInfo[]>;
  stockSource: StockRecentQuotesPort;
  cryptoSource: CryptoRecentQuotesPort;
  now?: () => number;
}

/** 주식·코인 통합 최근 시세 조회(검색·온디맨드 캔들·당일 등락) 서비스. */
export class RecentQuotesService {
  private readonly now: () => number;
  private coinDirectoryLoadedAt = 0;
  private coinSyncInFlight: Promise<void> | null = null;
  private readonly candleCache = new Map<string, CacheEntry<QuoteCandlesResponse>>();
  private readonly tickerCache = new Map<string, CacheEntry<QuoteTickerResponse>>();
  private readonly topRankingCache = new Map<QuoteAssetType, CacheEntry<SymbolDirectoryEntry[]>>();

  constructor(private readonly deps: RecentQuotesServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private getCached<T>(map: Map<string, CacheEntry<T>>, key: string): T | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      map.delete(key);
      return null;
    }
    return entry.value;
  }

  private setCached<T>(map: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number): void {
    if (map.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  private async ensureCoinDirectory(signal?: AbortSignal): Promise<void> {
    if (this.coinDirectoryLoadedAt > 0 && this.now() - this.coinDirectoryLoadedAt < COIN_DIRECTORY_TTL_MS) {
      return;
    }
    if (!this.coinSyncInFlight) {
      this.coinSyncInFlight = this.deps.cryptoSource
        .listMarkets(signal)
        .then((markets) => {
          this.deps.symbolLibrary.rememberCoins(markets);
          this.coinDirectoryLoadedAt = this.now();
        })
        .catch(() => {
          // 업비트 목록 조회에 실패해도 기존 사전·주식 검색은 정상 동작시킨다.
        })
        .finally(() => {
          this.coinSyncInFlight = null;
        });
    }
    await this.coinSyncInFlight;
  }

  async searchSymbols(
    query: string,
    assetFilter: QuoteAssetFilter = "all",
    signal?: AbortSignal,
  ): Promise<SymbolDirectoryEntry[]> {
    if (assetFilter !== "stock") {
      await this.ensureCoinDirectory(signal);
    }
    return this.deps.symbolLibrary.searchAll(query, assetFilter, (codes) =>
      this.deps.lookupStocks(codes).catch(() => []),
    );
  }

  async getCandles(
    symbol: string,
    timeframe: QuoteTimeframe,
    options: { beforeMs?: number; signal?: AbortSignal } = {},
  ): Promise<QuoteCandlesResponse> {
    const assetType = getQuoteAssetType(symbol);
    if (!assetType) {
      throw new RecentQuotesError(400, "지원하지 않는 종목 심볼입니다.");
    }
    const cacheKey = `${symbol}:${timeframe}:${options.beforeMs ?? "head"}`;
    const cached = this.getCached(this.candleCache, cacheKey);
    if (cached) return cached;

    const response =
      assetType === "stock"
        ? await this.fetchStockCandles(symbol, timeframe, options)
        : await this.fetchCryptoCandles(symbol, timeframe, options);

    this.setCached(
      this.candleCache,
      cacheKey,
      response,
      options.beforeMs === undefined ? HEAD_CACHE_TTL_MS : HISTORY_CACHE_TTL_MS,
    );
    return response;
  }

  private async fetchStockCandles(
    symbol: string,
    timeframe: QuoteTimeframe,
    options: { beforeMs?: number; signal?: AbortSignal },
  ): Promise<QuoteCandlesResponse> {
    if (!this.deps.stockSource.configured) {
      throw new RecentQuotesError(503, "주식 시세 연결이 설정되지 않았습니다.");
    }
    const { interval, maxPages, targetBars } = STOCK_PAGE_BUDGET[timeframe];
    const collected = new Map<number, QuoteBar>();
    let cursor: number | undefined = options.beforeMs;
    let nextBeforeMs: number | null = null;

    for (let page = 0; page < maxPages; page++) {
      options.signal?.throwIfAborted();
      const result = await this.deps.stockSource.fetchCandlesPage(symbol, interval, {
        beforeMs: cursor,
        count: 200,
        signal: options.signal,
      });
      for (const bar of result.bars) {
        if (options.beforeMs !== undefined && bar.timeMs >= options.beforeMs) continue;
        collected.set(bar.timeMs, bar);
      }
      nextBeforeMs = result.nextBeforeMs;
      if (nextBeforeMs === null || result.bars.length === 0) break;
      if (cursor !== undefined && nextBeforeMs >= cursor) {
        nextBeforeMs = null;
        break;
      }
      cursor = nextBeforeMs;
      const aggregatedCount = aggregateQuoteBars([...collected.values()], timeframe).length;
      if (aggregatedCount >= targetBars) break;
    }

    const bars = aggregateQuoteBars([...collected.values()], timeframe);
    return {
      symbol,
      assetType: "stock",
      timeframe,
      bars,
      nextBeforeMs,
      hasMore: nextBeforeMs !== null,
    };
  }

  private async fetchCryptoCandles(
    market: string,
    timeframe: QuoteTimeframe,
    options: { beforeMs?: number; signal?: AbortSignal },
  ): Promise<QuoteCandlesResponse> {
    const result = await this.deps.cryptoSource.fetchCandlesPage(market, timeframe, {
      beforeMs: options.beforeMs,
      count: 200,
      signal: options.signal,
    });
    return {
      symbol: market,
      assetType: "coin",
      timeframe,
      bars: result.bars,
      nextBeforeMs: result.nextBeforeMs,
      hasMore: result.nextBeforeMs !== null,
    };
  }

  async getTicker(symbol: string, signal?: AbortSignal): Promise<QuoteTickerResponse> {
    const assetType = getQuoteAssetType(symbol);
    if (!assetType) {
      throw new RecentQuotesError(400, "지원하지 않는 종목 심볼입니다.");
    }
    const cached = this.getCached(this.tickerCache, symbol);
    if (cached) return cached;

    const ticker =
      assetType === "stock"
        ? await this.fetchStockTicker(symbol, signal)
        : await this.fetchCryptoTicker(symbol, signal);

    this.setCached(this.tickerCache, symbol, ticker, TICKER_CACHE_TTL_MS);
    return ticker;
  }

  private async fetchStockTicker(symbol: string, signal?: AbortSignal): Promise<QuoteTickerResponse> {
    if (!this.deps.stockSource.configured) {
      throw new RecentQuotesError(503, "주식 시세 연결이 설정되지 않았습니다.");
    }
    const [dailyPage, live] = await Promise.all([
      this.deps.stockSource.fetchCandlesPage(symbol, "1d", { count: 2, signal }),
      this.deps.stockSource.fetchLivePrice(symbol, signal).catch(() => null),
    ]);
    const bars = dailyPage.bars;
    if (bars.length === 0) {
      if (!live) throw new RecentQuotesError(404, "시세 정보를 찾을 수 없습니다.");
      return {
        symbol,
        assetType: "stock",
        price: live.price,
        change: 0,
        changePct: 0,
        atMs: live.atMs,
      };
    }

    const latest = bars[bars.length - 1]!;
    const prev = bars.length >= 2 ? bars[bars.length - 2]! : null;
    const todayKey = kstDateKey(this.now());
    const latestKey = kstDateKey(latest.timeMs);

    let price = latest.close;
    let baseClose = prev ? prev.close : latest.open;
    let atMs: number | null = latest.timeMs;

    if (live && live.price > 0) {
      const liveKey = live.atMs !== null ? kstDateKey(live.atMs) : todayKey;
      if (latestKey === todayKey) {
        price = live.price;
        baseClose = prev ? prev.close : latest.open;
        atMs = live.atMs ?? latest.timeMs;
      } else if (liveKey === todayKey && liveKey > latestKey) {
        price = live.price;
        baseClose = latest.close;
        atMs = live.atMs ?? this.now();
      }
    }

    const change = price - baseClose;
    const changePct = baseClose > 0 ? (change / baseClose) * 100 : 0;
    return {
      symbol,
      assetType: "stock",
      price,
      change,
      changePct,
      atMs,
    };
  }

  private async fetchCryptoTicker(market: string, signal?: AbortSignal): Promise<QuoteTickerResponse> {
    const summary = await this.deps.cryptoSource.fetchTicker(market, signal);
    return {
      symbol: market,
      assetType: "coin",
      price: summary.price,
      change: summary.change,
      changePct: summary.changePct,
      atMs: summary.atMs,
    };
  }

  /** 시가총액 상위 종목을 1회 최대 20개 단위로 페이지네이션 반환한다. */
  async getTopRanked(
    assetType: QuoteAssetType,
    options: { offset?: number; limit?: number; signal?: AbortSignal } = {},
  ): Promise<QuoteTopResponse> {
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(QUOTE_TOP_PAGE_SIZE, Math.floor(options.limit ?? QUOTE_TOP_PAGE_SIZE)));

    let ranked = this.getCached(this.topRankingCache, assetType);
    if (!ranked) {
      ranked =
        assetType === "stock"
          ? await this.loadTopStocks(options.signal)
          : await this.loadTopCoins(options.signal);
      if (ranked.length > 0) {
        this.setCached(this.topRankingCache, assetType, ranked, TOP_RANKING_CACHE_TTL_MS);
      }
    }

    const slice = ranked.slice(offset, offset + limit);
    const nextOffset = offset + slice.length < ranked.length ? offset + slice.length : null;
    return {
      assetType,
      items: slice.map((entry, idx) => ({ ...entry, rank: offset + idx + 1 })),
      nextOffset,
      hasMore: nextOffset !== null,
    };
  }

  private async loadTopStocks(signal?: AbortSignal): Promise<SymbolDirectoryEntry[]> {
    const localTop = this.deps.symbolLibrary.listTopStocksByMarketCap();
    if (localTop.length > 0) return localTop;

    if (!this.deps.stockSource.configured || !this.deps.stockSource.fetchTopSymbols) {
      return [];
    }
    const symbols = await this.deps.stockSource.fetchTopSymbols(signal).catch(() => []);
    if (symbols.length === 0) return [];
    const localNames = this.deps.symbolLibrary.getLocalNames(symbols);
    const missing = symbols.filter((sym) => !localNames.has(sym));
    const fetched = missing.length > 0 ? await this.deps.lookupStocks(missing).catch(() => []) : [];
    const fetchedMap = new Map(fetched.map((s) => [s.symbol, s]));
    return symbols.map((sym) => {
      const local = localNames.get(sym);
      const info = fetchedMap.get(sym);
      return {
        symbol: sym,
        name: local?.name || info?.name || sym,
        market: local?.market || info?.market || "",
      };
    });
  }

  private async loadTopCoins(signal?: AbortSignal): Promise<SymbolDirectoryEntry[]> {
    const markets = await this.deps.cryptoSource.listMarkets(signal);
    if (markets.length === 0) return [];
    this.deps.symbolLibrary.rememberCoins(markets);

    const byTicker = new Map<string, UpbitKrwMarket>();
    for (const m of markets) {
      const ticker = m.market.slice(4).toUpperCase();
      byTicker.set(ticker, m);
    }

    const capOrder = this.deps.cryptoSource.fetchMarketCapOrder
      ? await this.deps.cryptoSource.fetchMarketCapOrder(signal).catch(() => [])
      : [];

    const ordered: SymbolDirectoryEntry[] = [];
    const used = new Set<string>();

    for (const ticker of capOrder) {
      const match = byTicker.get(ticker);
      if (!match || used.has(match.market)) continue;
      used.add(match.market);
      ordered.push({ symbol: match.market, name: match.koreanName, market: "UPBIT" });
    }

    const remaining = markets.filter((m) => !used.has(m.market));
    if (remaining.length > 0) {
      const tradingValues = this.deps.cryptoSource.fetchTradingValues24h
        ? await this.deps.cryptoSource
            .fetchTradingValues24h(
              remaining.map((m) => m.market),
              signal,
            )
            .catch(() => new Map<string, number>())
        : new Map<string, number>();

      remaining.sort((a, b) => {
        const va = tradingValues.get(a.market) ?? -1;
        const vb = tradingValues.get(b.market) ?? -1;
        if (va !== vb) return vb - va;
        return a.market.localeCompare(b.market);
      });
      for (const m of remaining) {
        ordered.push({ symbol: m.market, name: m.koreanName, market: "UPBIT" });
      }
    }

    return ordered;
  }
}
