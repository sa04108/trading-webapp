import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type DatabaseHandle } from "../../src/runtime/shared/db/database.js";
import { createPaperTradingBroker } from "../../src/server/modules/trading/infrastructure/paper-trading-broker.js";

const time = Date.parse("2026-11-17T03:00:00Z");
const buy = { clientOrderId: "one", symbol: "005930", side: "BUY" as const, quantity: 10, price: 1000 };
let database: DatabaseHandle;
afterEach(() => database?.close());
function setup() {
  database = openDatabase(":memory:");
  const quotes = vi.fn(async (symbols: string[]) => symbols.map(symbol => ({ symbol, price: 1000, timestampMs: time })));
  const dailyCandles = vi.fn(async () => []);
  const marketData = { quotes, dailyCandles };
  const make = (accountSlot = 1) => createPaperTradingBroker({ database, marketData, accountSlot, now: () => time });
  return { broker: make(), make, quotes, dailyCandles };
}

describe("paper trading broker", () => {
  it("persists a fill and makes retries idempotent across broker instances", async () => {
    const { broker, make } = setup();
    await broker.place("PAPER", buy);
    const reopened = make();
    await reopened.place("PAPER", buy);
    expect(await reopened.buyingPower("PAPER")).toBe(100_000_000 - 10_000 - 1.5);
    expect(await reopened.holdings("PAPER")).toMatchObject([{ quantity: 10, averagePrice: 1000 }]);
    const order = await reopened.order("PAPER", "one");
    expect(order).toMatchObject({ status: "FILLED", filledQuantity: 10 });
    expect(order.commission).toBeCloseTo(1.5);
    await expect(reopened.place("PAPER", { ...buy, quantity: 11 })).rejects.toMatchObject({ uncertain: false });
    expect(await reopened.orders("PAPER", "2026-11-17", "2026-11-17")).toHaveLength(1);
  });
  it("isolates account balances, cost profiles and order history by slot", async () => {
    const { broker, make } = setup();
    const second = make(2);
    const deploymentSetup = {
      strategyId: "alpha", artifactHash: "a".repeat(64), parameters: {},
      universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } },
      timeframe: "1d", budgetKrw: 1_000_000, maxPositions: 10, maxPositionPercent: 10,
      dailyLossLimitPercent: 3, maxOrderKrw: 100_000, maxSlippageBps: 50, randomSeed: 42,
      paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "fixed-5bps",
    };
    database.sqlite.prepare("INSERT INTO trading_deployments (id, slot, account_slot, mode, setup_json, name, version, status, created_at_ms, updated_at_ms, activity) VALUES (?, ?, 2, 'PAPER', ?, 'test', '1', 'INACTIVE', ?, ?, '')").run("two", 2, JSON.stringify(deploymentSetup), time, time);
    expect(await broker.accounts()).toEqual([{ id: "PAPER", label: "모의투자" }]);
    expect(await second.accounts()).toEqual([{ id: "PAPER-2", label: "모의투자" }]);
    await broker.place("PAPER", buy);
    await expect(second.place("PAPER-2", { ...buy, clientOrderId: "sell", side: "SELL", price: 990 })).rejects.toMatchObject({ uncertain: false });
    await second.place("PAPER-2", { ...buy, clientOrderId: "two", quantity: 3, price: 1010 });
    expect(await broker.buyingPower("PAPER")).toBe(99_989_998.5);
    expect(await second.buyingPower("PAPER-2")).toBe(99_996_997);
    expect(await broker.holdings("PAPER")).toMatchObject([{ quantity: 10, averagePrice: 1000 }]);
    expect(await second.holdings("PAPER-2")).toMatchObject([{ quantity: 3, averagePrice: 1001 }]);
    expect(await second.order("PAPER-2", "two")).toMatchObject({ averageFillPrice: 1001, commission: 0 });
    await expect(second.order("PAPER-2", "one")).rejects.toMatchObject({ uncertain: false, message: "주문을 찾을 수 없습니다" });
    await expect(second.cancel("PAPER-2", "one")).rejects.toMatchObject({ uncertain: false, message: "주문을 찾을 수 없습니다" });
    await expect(second.place("PAPER-2", { ...buy, price: 1010 })).rejects.toMatchObject({ uncertain: false });
    expect(await second.buyingPower("PAPER-2")).toBe(99_996_997);
    expect(await second.orders("PAPER-2", "2026-11-17", "2026-11-17")).toMatchObject([{ id: "two" }]);
    await expect(second.buyingPower("PAPER")).rejects.toMatchObject({ uncertain: false });
  });
  it("enforces cash, holdings, limit and quote freshness", async () => {
    const { broker, quotes } = setup();
    await expect(broker.place("PAPER", { ...buy, quantity: 100_000 })).rejects.toMatchObject({ uncertain: false });
    await expect(broker.place("PAPER", { ...buy, side: "SELL" })).rejects.toMatchObject({ uncertain: false });
    await broker.place("PAPER", { ...buy, price: 999 });
    expect(await broker.order("PAPER", "one")).toMatchObject({ status: "REJECTED", filledQuantity: 0 });
    expect(await broker.buyingPower("PAPER")).toBe(100_000_000);
    quotes.mockResolvedValueOnce([{ symbol: buy.symbol, price: 1000, timestampMs: time - 30_001 }]);
    await expect(broker.place("PAPER", { ...buy, clientOrderId: "stale" })).rejects.toMatchObject({ uncertain: false });
  });
  it("checks the gate after the quote resolves and never mutates when disabled", async () => {
    const { broker, quotes } = setup();
    let resolve!: (value: { symbol: string; price: number; timestampMs: number }[]) => void;
    quotes.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    let enabled = true;
    const pending = broker.place("PAPER", buy, () => { if (!enabled) throw new Error("disabled"); });
    enabled = false;
    resolve([{ symbol: buy.symbol, price: 1000, timestampMs: time }]);
    await expect(pending).rejects.toMatchObject({ uncertain: false, message: "disabled" });
    expect(await broker.buyingPower("PAPER")).toBe(100_000_000);
    await expect(broker.order("PAPER", "one")).rejects.toMatchObject({ uncertain: false });
  });
  it("does not invent prices or let name lookup failures affect fills", async () => {
    const { broker, quotes, dailyCandles } = setup();
    const named = createPaperTradingBroker({ database, marketData: { quotes, dailyCandles }, now: () => time, getName: () => { throw new Error("name unavailable"); } });
    await named.place("PAPER", buy);
    expect(await named.holdings("PAPER")).toMatchObject([{ symbol: buy.symbol, name: buy.symbol, quantity: 10 }]);
    quotes.mockResolvedValueOnce([{ symbol: buy.symbol, price: 1000, timestampMs: time - 86_400_000 }]);
    expect(await named.holdings("PAPER")).toMatchObject([{ price: 1000 }]);
    quotes.mockResolvedValueOnce([{ symbol: buy.symbol, price: 1000, timestampMs: time - 86_400_000 }]);
    await expect(named.place("PAPER", { ...buy, clientOrderId: "old" })).rejects.toMatchObject({ uncertain: false });
    quotes.mockResolvedValueOnce([]);
    await expect(named.holdings("PAPER")).rejects.toMatchObject({ uncertain: false });
    await expect(broker.buyingPower("LIVE")).rejects.toMatchObject({ uncertain: false });
    expect(await named.order("PAPER", "one")).toMatchObject({ status: "FILLED" });
  });
  it("delegates only market-data reads", async () => {
    const { broker, quotes, dailyCandles } = setup();
    await broker.place("PAPER", buy);
    await broker.quotes([buy.symbol]);
    await broker.dailyCandles(buy.symbol, 1, 2);
    expect(quotes).toHaveBeenCalledWith([buy.symbol]);
    expect(dailyCandles).toHaveBeenCalledWith(buy.symbol, 1, 2);
  });

  it("falls back to a fresh regular-session orderbook when trades pause and rejects crossed, pre-open, or wide books", async () => {
    database = openDatabase(":memory:");
    const regularNow = Date.parse("2026-12-02T09:02:00+09:00");
    const quotes = vi.fn(async (symbols: string[]) => symbols.map(symbol => ({ symbol, price: 1000, timestampMs: regularNow - 60_000 })));
    const orderbook = vi.fn(async (symbol: string) => ({
      symbol,
      timestampMs: regularNow - 2_000,
      asks: [{ price: 1001, volume: 50 }],
      bids: [{ price: 1000, volume: 80 }],
    }));
    const dailyCandles = vi.fn(async () => []);
    const broker = createPaperTradingBroker({ database, marketData: { quotes, orderbook, dailyCandles }, now: () => regularNow });

    // 당일 09:01 체결가(1000)가 정상 호가 [1000, 1001] 안에 있으므로 체결가를 유지한다.
    await broker.place("PAPER", { ...buy, clientOrderId: "in-spread", quantity: 1, price: 1005 });
    expect(await broker.order("PAPER", "in-spread")).toMatchObject({ status: "FILLED", averageFillPrice: 1000 });

    // 체결가가 호가 범위 밖(또는 전일 체결)이면 정수 중간가 Math.round((1000+1001)/2) = 1001로 안전하게 체결한다.
    quotes.mockResolvedValueOnce([{ symbol: buy.symbol, price: 950, timestampMs: Date.parse("2026-12-01T15:30:00+09:00") }]);
    await broker.place("PAPER", { ...buy, clientOrderId: "midpoint", quantity: 1, price: 1005 });
    expect(await broker.order("PAPER", "midpoint")).toMatchObject({ status: "FILLED", averageFillPrice: 1001 });

    // 동시호가·VI 교차 호가(bestBid >= bestAsk)는 거절한다.
    orderbook.mockResolvedValueOnce({ symbol: buy.symbol, timestampMs: regularNow - 1_000, asks: [{ price: 1000, volume: 10 }], bids: [{ price: 1000, volume: 10 }] });
    await expect(broker.place("PAPER", { ...buy, clientOrderId: "crossed" })).rejects.toMatchObject({ uncertain: false, message: expect.stringContaining("동시호가·단일가") });

    // 09:00 이전(개장 전 동시호가) 호가는 30초 이내라도 거절한다.
    const openNow = Date.parse("2026-12-02T09:00:05+09:00");
    const openBroker = createPaperTradingBroker({ database, marketData: { quotes, orderbook, dailyCandles }, now: () => openNow });
    quotes.mockResolvedValueOnce([{ symbol: buy.symbol, price: 1000, timestampMs: Date.parse("2026-12-01T20:00:00+09:00") }]);
    orderbook.mockResolvedValueOnce({ symbol: buy.symbol, timestampMs: Date.parse("2026-12-02T08:59:58+09:00"), asks: [{ price: 1005, volume: 10 }], bids: [{ price: 1000, volume: 10 }] });
    await expect(openBroker.place("PAPER", { ...buy, clientOrderId: "pre-open" })).rejects.toMatchObject({ uncertain: false, message: expect.stringContaining("개장 전 호가") });

    // 5% 초과 비정상 스프레드 호가는 거절한다.
    orderbook.mockResolvedValueOnce({ symbol: buy.symbol, timestampMs: regularNow - 1_000, asks: [{ price: 1100, volume: 10 }], bids: [{ price: 1000, volume: 10 }] });
    await expect(broker.place("PAPER", { ...buy, clientOrderId: "wide" })).rejects.toMatchObject({ uncertain: false, message: expect.stringContaining("스프레드") });
  });
});
