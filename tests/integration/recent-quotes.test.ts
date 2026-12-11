import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import { SymbolLibraryService } from "../../src/server/modules/market-data/application/symbol-library-service.js";
import {
  aggregateQuoteBars,
  RecentQuotesService,
  type CryptoRecentQuotesPort,
  type StockRecentQuotesPort,
} from "../../src/server/modules/market-data/application/recent-quotes-service.js";
import { registerRecentQuotesRoutes } from "../../src/server/modules/market-data/presentation/recent-quotes-routes.js";
import {
  computeBarChangePct,
  formatCompactChartPrice,
  mergeQuoteBarPages,
  resolveInitialQuoteSymbol,
  type QuoteBar,
  type QuoteCandlesResponse,
} from "../../src/shared/schemas/recent-quotes.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function createFixture(overrides?: {
  stockSource?: Partial<StockRecentQuotesPort>;
  cryptoSource?: Partial<CryptoRecentQuotesPort>;
  nowMs?: number;
}) {
  const database = openDatabase(":memory:");
  const nowMs = overrides?.nowMs ?? Date.parse("2026-12-11T05:00:00Z"); // 2026-12-11 14:00 KST
  const symbolLibrary = new SymbolLibraryService(database.sqlite, () => nowMs);
  database.sqlite
    .prepare("INSERT INTO data.symbols (code, name, market, created_at_ms) VALUES ('005930', '삼성전자', 'KOSPI', 0)")
    .run();

  const stockSource: StockRecentQuotesPort = {
    configured: true,
    fetchCandlesPage: vi.fn(async () => ({ bars: [], nextBeforeMs: null })),
    fetchLivePrice: vi.fn(async () => null),
    ...overrides?.stockSource,
  };
  const cryptoSource: CryptoRecentQuotesPort = {
    listMarkets: vi.fn(async () => [
      { market: "KRW-BTC", koreanName: "비트코인", englishName: "Bitcoin", warning: false },
      { market: "KRW-ETH", koreanName: "이더리움", englishName: "Ethereum", warning: false },
    ]),
    fetchCandlesPage: vi.fn(async () => ({ bars: [], nextBeforeMs: null })),
    fetchTicker: vi.fn(async () => ({ price: 142_850_000, change: -2_150_000, changePct: -1.48, atMs: nowMs })),
    ...overrides?.cryptoSource,
  };

  const service = new RecentQuotesService({
    symbolLibrary,
    lookupStocks: async () => [],
    stockSource,
    cryptoSource,
    now: () => nowMs,
  });

  const app = Fastify();
  registerRecentQuotesRoutes(app, service, async (req, reply) => {
    if (req.headers.authorization !== "alice") {
      await reply.code(401).send({ error: "인증 필요" });
      return;
    }
    req.authUser = { id: "alice", username: "alice" };
  });
  cleanup.push(async () => {
    await app.close();
    database.close();
  });
  return { app, service, stockSource, cryptoSource };
}

describe("최근 시세 API 및 집계 계약", () => {
  it("인증 및 입력 검증을 강제하고 주식·코인 통합 검색을 제공한다", async () => {
    const { app, cryptoSource } = createFixture();
    const auth = { authorization: "alice" };

    expect((await app.inject({ method: "GET", url: "/quotes/symbols?q=삼성" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/quotes/candles?symbol=INVALID&timeframe=1d", headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/quotes/candles?symbol=005930&timeframe=2h", headers: auth })).statusCode).toBe(400);

    const coinSearch = await app.inject({ method: "GET", url: "/quotes/symbols?q=비트&assetType=all", headers: auth });
    expect(coinSearch.statusCode).toBe(200);
    expect(coinSearch.json()).toEqual({
      symbols: [{ symbol: "KRW-BTC", name: "비트코인", market: "UPBIT" }],
    });
    expect(cryptoSource.listMarkets).toHaveBeenCalledTimes(1);

    // 캐시된 코인 사전을 재사용하므로 업비트 목록을 매 요청마다 다시 호출하지 않는다.
    const stockSearch = await app.inject({ method: "GET", url: "/quotes/symbols?q=삼성&assetType=stock", headers: auth });
    expect(stockSearch.statusCode).toBe(200);
    expect(stockSearch.json()).toEqual({
      symbols: [{ symbol: "005930", name: "삼성전자", market: "KOSPI" }],
    });
    expect(cryptoSource.listMarkets).toHaveBeenCalledTimes(1);
  });

  it("주식 1분봉을 4시간봉으로 정확히 집계하고 beforeMs 커서로 과거 페이지를 이어 조회한다", async () => {
    const t0900 = Date.parse("2026-12-11T09:00:00+09:00");
    const t0930 = Date.parse("2026-12-11T09:30:00+09:00");
    const t1300 = Date.parse("2026-12-11T13:00:00+09:00");
    const prevDay = Date.parse("2026-12-10T15:00:00+09:00");

    const fetchCandlesPage = vi.fn(async (_symbol: string, _interval: "1m" | "1d", opts?: { beforeMs?: number }) => {
      if (opts?.beforeMs === undefined) {
        return {
          bars: [
            { timeMs: t0900, open: 70000, high: 70500, low: 69800, close: 70200, volume: 100 },
            { timeMs: t0930, open: 70200, high: 71000, low: 70100, close: 70900, volume: 250 },
            { timeMs: t1300, open: 71000, high: 71500, low: 70800, close: 71400, volume: 300 },
          ],
          nextBeforeMs: prevDay,
        };
      }
      return {
        bars: [{ timeMs: prevDay, open: 69000, high: 69500, low: 68800, close: 69400, volume: 120 }],
        nextBeforeMs: null,
      };
    });

    const { app } = createFixture({ stockSource: { fetchCandlesPage } });
    const res = await app.inject({
      method: "GET",
      url: "/quotes/candles?symbol=005930&timeframe=4h",
      headers: { authorization: "alice" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<QuoteCandlesResponse>();
    expect(body.assetType).toBe("stock");
    expect(body.timeframe).toBe("4h");
    // 09:00~11:59(08:00~12:00 슬롯)과 13:00(12:00~16:00 슬롯) 두 버킷으로 나뉜다.
    const slot08 = Date.parse("2026-12-11T08:00:00+09:00");
    const slot12 = Date.parse("2026-12-11T12:00:00+09:00");
    const bucket08 = body.bars.find((b) => b.timeMs === slot08);
    const bucket12 = body.bars.find((b) => b.timeMs === slot12);
    expect(bucket08).toEqual({
      timeMs: slot08,
      open: 70000,
      high: 71000,
      low: 69800,
      close: 70900,
      volume: 350,
    });
    expect(bucket12).toEqual({
      timeMs: slot12,
      open: 71000,
      high: 71500,
      low: 70800,
      close: 71400,
      volume: 300,
    });
  });

  it("주식 당일 등락률은 수정 일봉 전일 종가 대비 현재가로 계산한다", async () => {
    const yesterday = Date.parse("2026-12-10T00:00:00+09:00");
    const today = Date.parse("2026-12-11T00:00:00+09:00");
    const liveAt = Date.parse("2026-12-11T14:00:00+09:00");

    const { app } = createFixture({
      stockSource: {
        fetchCandlesPage: vi.fn(async () => ({
          bars: [
            { timeMs: yesterday, open: 69500, high: 70500, low: 69200, close: 70000, volume: 1000 },
            { timeMs: today, open: 70200, high: 71200, low: 70000, close: 71000, volume: 800 },
          ],
          nextBeforeMs: null,
        })),
        fetchLivePrice: vi.fn(async () => ({ price: 71400, atMs: liveAt })),
      },
    });

    const res = await app.inject({
      method: "GET",
      url: "/quotes/ticker?symbol=005930",
      headers: { authorization: "alice" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.price).toBe(71400);
    expect(body.change).toBe(1400);
    expect(body.changePct).toBeCloseTo(2.0, 5);
  });

  it("코인 캔들과 티커를 업비트 경로로 조회한다", async () => {
    const t1 = Date.parse("2026-12-10T00:00:00Z");
    const t2 = Date.parse("2026-12-11T00:00:00Z");
    const { app } = createFixture({
      cryptoSource: {
        fetchCandlesPage: vi.fn(async () => ({
          bars: [
            { timeMs: t1, open: 144_000_000, high: 146_000_000, low: 143_000_000, close: 145_000_000, volume: 1200 },
            { timeMs: t2, open: 145_000_000, high: 145_500_000, low: 142_000_000, close: 142_850_000, volume: 980 },
          ],
          nextBeforeMs: t1,
        })),
      },
    });
    const auth = { authorization: "alice" };
    const candles = await app.inject({ method: "GET", url: "/quotes/candles?symbol=KRW-BTC&timeframe=1d", headers: auth });
    expect(candles.statusCode).toBe(200);
    expect(candles.json()).toMatchObject({
      symbol: "KRW-BTC",
      assetType: "coin",
      timeframe: "1d",
      hasMore: true,
      nextBeforeMs: t1,
    });

    const ticker = await app.inject({ method: "GET", url: "/quotes/ticker?symbol=KRW-BTC", headers: auth });
    expect(ticker.statusCode).toBe(200);
    expect(ticker.json()).toMatchObject({
      symbol: "KRW-BTC",
      assetType: "coin",
      price: 142_850_000,
      change: -2_150_000,
      changePct: -1.48,
    });
  });

  it("초기 기본 종목 결정은 URL → 최근 조회 → 관심 종목 → 삼성전자 순서를 따른다", () => {
    const btc = { symbol: "KRW-BTC", name: "비트코인", market: "UPBIT" };
    const hynix = { symbol: "000660", name: "SK하이닉스", market: "KOSPI" };

    expect(resolveInitialQuoteSymbol("KRW-ETH", { favorites: [hynix], recent: [btc] })).toBe("KRW-ETH");
    expect(resolveInitialQuoteSymbol("", { favorites: [hynix], recent: [btc] })).toBe("KRW-BTC");
    expect(resolveInitialQuoteSymbol("", { favorites: [hynix], recent: [] })).toBe("000660");
    expect(resolveInitialQuoteSymbol("", { favorites: [], recent: [] })).toBe("005930");
    expect(resolveInitialQuoteSymbol("invalid", { favorites: [], recent: [] })).toBe("005930");
  });

  it("온디맨드 페이지 경계에서 분할된 동일 버킷 캔들을 정확히 병합한다", () => {
    const weekStart = Date.parse("2026-12-07T00:00:00+09:00");
    const olderPage: QuoteCandlesResponse = {
      symbol: "005930",
      assetType: "stock",
      timeframe: "1w",
      bars: [{ timeMs: weekStart, open: 70000, high: 71000, low: 69500, close: 70500, volume: 100 }],
      nextBeforeMs: null,
      hasMore: false,
    };
    const newerPage: QuoteCandlesResponse = {
      symbol: "005930",
      assetType: "stock",
      timeframe: "1w",
      bars: [{ timeMs: weekStart, open: 70500, high: 72000, low: 70200, close: 71800, volume: 150 }],
      nextBeforeMs: weekStart,
      hasMore: true,
    };

    const merged = mergeQuoteBarPages([newerPage, olderPage]);
    expect(merged).toEqual([
      { timeMs: weekStart, open: 70000, high: 72000, low: 69500, close: 71800, volume: 250 },
    ]);

    // 주봉 집계 함수도 월요일 시작 기준으로 묶는다.
    const mon: QuoteBar = { timeMs: Date.parse("2026-12-07T00:00:00+09:00"), open: 100, high: 110, low: 95, close: 105, volume: 10 };
    const wed: QuoteBar = { timeMs: Date.parse("2026-12-09T00:00:00+09:00"), open: 106, high: 120, low: 104, close: 115, volume: 20 };
    expect(aggregateQuoteBars([wed, mon], "1w")).toEqual([
      { timeMs: Date.parse("2026-12-07T00:00:00+09:00"), open: 100, high: 120, low: 95, close: 115, volume: 30 },
    ]);
  });

  it("가격이 천만원(8자리) 이상일 때만 K/M/B/T 축약 표기를 적용하고 전봉 대비 종가 등락률을 계산한다", () => {
    expect(formatCompactChartPrice(9_999_999)).toBe("9,999,999");
    expect(formatCompactChartPrice(10_000_000)).toBe("10M");
    expect(formatCompactChartPrice(142_850_000)).toBe("142.85M");
    expect(formatCompactChartPrice(1_250_000_000)).toBe("1.25B");
    expect(formatCompactChartPrice(1_500_000_000_000)).toBe("1.5T");
    expect(formatCompactChartPrice(71_400)).toBe("71,400");
    expect(formatCompactChartPrice(0.5825)).toBe("0.5825");

    const bars: QuoteBar[] = [
      { timeMs: 1, open: 100, high: 105, low: 95, close: 100, volume: 10 },
      { timeMs: 2, open: 100, high: 108, low: 99, close: 105, volume: 12 },
      { timeMs: 3, open: 105, high: 105, low: 98, close: 99.75, volume: 15 },
    ];
    expect(computeBarChangePct(bars, 0)).toBeNull();
    expect(computeBarChangePct(bars, 1)).toBeCloseTo(5.0, 5);
    expect(computeBarChangePct(bars, 2)).toBeCloseTo(-5.0, 5);
  });
});
