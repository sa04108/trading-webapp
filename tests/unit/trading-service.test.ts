import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import type { AnyTradingStrategy } from "../../src/runtime/modules/strategy/domain/strategy.js";
import type { TradingArtifact, TradingSetup } from "../../src/shared/schemas/trading.js";
import { BrokerRequestError, type BrokerHolding, type BrokerOrder, type TradingBroker } from "../../src/server/modules/trading/application/broker-port.js";
import { TradingService, type StrategyArtifactStore, type TradingDecisionEngine } from "../../src/server/modules/trading/application/trading-service.js";
import { backtestJobs } from "../../src/runtime/shared/db/operations-schema.js";
import { backtestRuns } from "../../src/server/shared/db/backtest-result-schema.js";
import { createPaperTradingBroker } from "../../src/server/modules/trading/infrastructure/paper-trading-broker.js";
import { TradingPresets } from "../../src/server/modules/trading/application/trading-presets.js";
import { kstDateOf } from "../../src/runtime/modules/market-data/domain/kst-date.js";
import { TradingDataRequired, type TradingDataNeed } from "../../src/server/modules/trading/application/trading-data.js";

const oldHash = "a".repeat(64), newHash = "b".repeat(64);
const setup: TradingSetup = { strategyId: "alpha", artifactHash: oldHash, parameters: {}, universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } }, timeframe: "1d", budgetKrw: 1_000_000, maxPositions: 10, maxPositionPercent: 100, dailyLossLimitPercent: 5, maxOrderKrw: 100_000, maxSlippageBps: 0, randomSeed: 42, sourceJobId: null };
const artifact = (artifactHash: string, version: string, latest: boolean): TradingArtifact => ({ strategyId: "alpha", name: "알파", description: "", artifactHash, version, latest, executionVersion: "1", parameterSchema: {} });
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(paper = false, databasePath = ":memory:") {
  const database = openDatabase(databasePath);
  let now = 1_800_000_000_000;
  let list = [artifact(oldHash, "1", true)];
  let holdings: BrokerHolding[] = [];
  let remote: BrokerOrder[] = [];
  const broker = {
    configured: true,
    accounts: vi.fn(async () => [{ id: "account", label: "계좌" }]),
    holdings: vi.fn(async () => holdings),
    buyingPower: vi.fn(async () => 1_000_000),
    orders: vi.fn(async () => remote),
    order: vi.fn(async (_account: string, id: string) => { const found = remote.find(o => o.id === id); if (!found) throw new Error("주문 없음"); return found; }),
    place: vi.fn(async (_account: string, request: { clientOrderId: string; symbol: string; side: "BUY" | "SELL"; quantity: number; price: number }, beforeSend?: () => void) => {
      beforeSend?.(); remote = [{ id: "broker-1", ...request, filledQuantity: 0, averageFillPrice: null, commission: 0, tax: 0, status: "OPEN" }]; return { orderId: "broker-1" };
    }),
    cancel: vi.fn(async (_account: string, id: string) => { remote = remote.map(o => o.id === id ? { ...o, status: "CANCELLED" } : o); }),
    quotes: vi.fn(async (symbols: string[]) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: now }))),
    dailyCandles: vi.fn(async () => []),
  } satisfies TradingBroker;
  const strategy: AnyTradingStrategy = { id: "alpha", version: "1", name: "알파", description: "", parameterSchema: z.object({}).strict(), initialize: () => ({}), onBars: () => ({ orders: [] }) };
  const artifacts: StrategyArtifactStore = { list: () => list, load: async () => strategy, bundlePath: () => "" };
  let canTrade = true;
  const engine: TradingDecisionEngine = { canTrade: () => canTrade, evaluate: vi.fn<TradingDecisionEngine["evaluate"]>(async ({ warmupOnly }) => ({ checkpoint: "checkpoint", barTsMs: warmupOnly ? 1 : 2, orders: warmupOnly ? [] : [{ symbol: "005930", side: "BUY", quantity: 10 }] })), close: async () => {} };
  const executionBroker: TradingBroker = paper ? createPaperTradingBroker({ database, marketData: broker, now: () => now }) : broker;
  const prepareData = vi.fn(async (_need: TradingDataNeed, _progress: (message: string) => void, _shouldStop: () => boolean): Promise<string | void> => {});
  const notify = vi.fn<(message: string, presetId?: string) => void>();
  const service = new TradingService({ database, broker: executionBroker, artifacts, engine, prepareData, notify, now: () => now });
  cleanup.push(async () => { await service.close(); database.close(); });
  return { service, broker, executionBroker, database, engine, prepareData, notify, artifacts, now: () => now, advance: (ms: number) => { now += ms; }, setCanTrade: (value: boolean) => { canTrade = value; }, setArtifacts: (next: TradingArtifact[]) => { list = next; }, setHoldings: (next: BrokerHolding[]) => { holdings = next; }, setRemote: (next: BrokerOrder[]) => { remote = next; }, getRemote: () => remote };
}
async function prepare(f: ReturnType<typeof fixture>, config: TradingSetup = setup) {
  await f.service.tick();
  await f.service.refresh();
  await f.service.selectAccount("account", 0, "user");
  await f.service.register(config, 1, "user");
}
async function active(f: ReturnType<typeof fixture>, config: TradingSetup = setup) { await prepare(f, config); await f.service.activate(f.service.snapshot().revision, "user"); }
const holding = (quantity: number): BrokerHolding => ({ symbol: "005930", name: "삼성전자", quantity, availableQuantity: quantity, averagePrice: 1000, price: 1000, marketValue: quantity * 1000, unrealizedPnl: 0 });

describe("모의투자 실행 경계", () => {
  it("두 프리셋이 같은 봉을 동시에 매매하고 한 계좌의 중지·제거·오류와 이력을 분리한다", async () => {
    const f = fixture(true);
    const presets = new TradingPresets(f.database, (slot) => slot === 1 ? f.service : new TradingService({
      database: f.database, accountSlot: slot, now: f.now, engine: f.engine, artifacts: f.artifacts,
      broker: createPaperTradingBroker({ database: f.database, accountSlot: slot, marketData: f.broker, now: f.now }),
    }), error => { throw error; });
    cleanup.unshift(() => presets.close());
    const config = { ...setup, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" } as const;
    const requestId = "98bc5660-b8ca-4152-9c81-baf990fba6f0";
    const [first, second, retry] = await Promise.all([
      presets.create(config, 0, "user", 20_000, requestId),
      presets.create({ ...config, title: "두 번째" }, 0, "user", 50_000),
      presets.create(config, 0, "user", 20_000, requestId),
    ]);
    expect(retry.id).toBe(first.id);
    const a = presets.forPreset(first.id), b = presets.forPreset(second.id);
    expect(presets.list().presets.map(row => row.title)).toEqual(["알파", "두 번째"]);
    vi.mocked(f.engine.evaluate).mockImplementation(async ({ deployment, warmupOnly }) => ({
      checkpoint: "동일 봉", barTsMs: warmupOnly ? 1 : 2,
      orders: warmupOnly ? [] : [{ side: "BUY", symbol: "005930", quantity: deployment.id === first.id ? 2 : 7 }],
    }));
    await Promise.all([a.activate(first.snapshot.revision, "user"), b.activate(second.snapshot.revision, "user")]);
    expect(() => b.remove(b.snapshot().revision, "user")).toThrow();
    const activeRevision = a.snapshot().revision;
    expect(a.rename(first.id, activeRevision, "", "첫 계좌", "user").revision).toBe(activeRevision);
    expect(() => b.rename(first.id, b.snapshot().revision, "", "잘못된 계좌", "user")).toThrow();
    expect(presets.list().presets.map(row => row.status)).toEqual(["ACTIVE", "ACTIVE"]);
    await presets.tick();
    const [afterA, afterB] = await Promise.all([a.refresh(), b.refresh()]);
    for (const [result, id, shares, cash] of [[afterA, first.id, 2, 18_000], [afterB, second.id, 7, 43_000]] as const) {
      expect(result.account?.cashBuyingPower).toBe(cash);
      expect(result.orders).toMatchObject([{ deploymentId: id, filledQuantity: shares, status: "FILLED" }]);
      expect(result.positions).toMatchObject([{ deploymentId: id, symbol: "005930", quantity: shares }]);
      expect(result.events.filter(e => e.message.includes("주 주문 접수")).map(e => e.message)).toEqual([`005930 매수 ${shares}주 주문 접수`]);
    }
    a.deactivate(afterA.revision, "user");
    expect(presets.list().presets.map(row => row.id)).toEqual([second.id, first.id]);
    expect(b.snapshot().revision).toBe(afterB.revision);
    vi.mocked(f.engine.evaluate).mockRejectedValue(new Error("두 번째 계좌 시세 오류"));
    await presets.tick();
    expect(presets.list().presets.map(row => [row.id, row.status])).toEqual([[first.id, "INACTIVE"], [second.id, "ERROR"]]);
    a.remove(a.snapshot().revision, "user");
    expect(presets.list()).toMatchObject({ archived: [], defaultAccountPresetId: null });
    expect(() => presets.forPreset(first.id)).toThrow("모의투자를 찾을 수 없습니다.");
    expect(a.snapshot()).toMatchObject({account: {cashBuyingPower: 18_000}, positions: [{quantity: 2}], orders: [{deploymentId: first.id, filledQuantity: 2}]});
    expect(presets.list().presets.map(row => row.id)).toEqual([second.id]);
    const third = await presets.create(config, 0, "user", 30_000);
    expect(third.snapshot).toMatchObject({account: {cashBuyingPower: 30_000}, orders: [], positions: []});
    presets.forPreset(third.id).remove(third.snapshot.revision, "user");
    expect(presets.list().presets.map(row => row.id)).toEqual([second.id]);
    expect(() => presets.forPreset(third.id)).toThrow("모의투자를 찾을 수 없습니다.");
    b.remove(b.snapshot().revision, "user");
    expect(presets.list().presets).toEqual([]);
    const fourth = await presets.create(config, 0, "user", 40_000);
    expect(fourth.snapshot).toMatchObject({account: {cashBuyingPower: 40_000}, orders: [], positions: []});
  });
  async function paperActive(f: ReturnType<typeof fixture>) {
    await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
  }
  it("활성화가 처리 중인 동안 중복 요청을 합치고 뒤이은 OFF가 늦은 워밍업보다 우선한다", async () => {
    const f = fixture(true);
    const registered = await f.service.register(setup, f.service.snapshot().revision, "operator");
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const warming = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(f.engine.evaluate).mockImplementationOnce(async () => {
      started();
      await gate;
      return { checkpoint: "late", barTsMs: 1, orders: [] };
    });
    const activation = f.service.requestToggle("activate", registered.revision, "operator");
    try {
      await warming;
      const pending = f.service.snapshot().toggleJob!;
      expect(pending).toMatchObject({ action: "activate", status: "RUNNING" });
      expect(f.service.requestToggle("activate", registered.revision, "operator")).toBe(activation);
      const stopped = await f.service.requestToggle("deactivate", registered.revision, "operator");
      expect(stopped).toMatchObject({ deployment: { status: "INACTIVE" }, toggleJob: { action: "deactivate", status: "COMPLETED" } });
    } finally { release(); }
    await expect(activation).rejects.toThrow("변경");
    expect(f.service.snapshot()).toMatchObject({ deployment: { status: "INACTIVE" }, orders: [] });
    expect(f.database.sqlite.prepare("SELECT action, status FROM trading_toggle_jobs ORDER BY rowid").all()).toEqual([
      { action: "activate", status: "CANCELLED" }, { action: "deactivate", status: "COMPLETED" },
    ]);
    expect(f.engine.evaluate).toHaveBeenCalledTimes(1);
  });
  it("이전 실행기가 임대를 다시 얻어도 이미 중단한 워밍업으로 켜지지 않는다", async () => {
    const f = fixture(true);
    const initial = await f.service.register(setup, f.service.snapshot().revision, "operator");
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const warming = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(f.engine.evaluate).mockImplementationOnce(async () => {
      started();
      await gate;
      return { checkpoint: "old", barTsMs: 1, orders: [] };
    });
    const activation = f.service.requestToggle("activate", initial.revision, "operator");
    const next = new TradingService({ database: f.database, broker: f.executionBroker, artifacts: f.artifacts, engine: f.engine, now: f.now });
    try {
      await warming;
      f.advance(120_001);
      await next.tick();
      expect(next.snapshot().toggleJob).toMatchObject({ status: "INTERRUPTED" });
      await next.close();
      await f.service.tick();
    } finally { release(); await next.close(); }
    await expect(activation).rejects.toThrow("변경");
    expect(f.service.snapshot()).toMatchObject({ deployment: { status: "INACTIVE", lastDecisionAtMs: null }, orders: [], toggleJob: { status: "INTERRUPTED" } });
  });
  const repairNeed: TradingDataNeed = { masterDates: [], priceRange: null, financial: null, actions: null, entries: [], repairs: [{ kind: "CORPORATE_ACTION", symbol: "005930", year: 2025 }] };
  it("활성화 중 결손은 자동 수집·재검증하고 완료 후 바로 ACTIVE 상태로 전환한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    const evaluate = vi.mocked(f.engine.evaluate);
    evaluate.mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    let release!: () => void;
    const gate = { promise: new Promise<void>((resolve) => { release = resolve; }), resolve: () => release() };
    cleanup.unshift(async () => gate.resolve());
    f.prepareData.mockImplementationOnce(async (_need, progress) => { progress("005930 2025년 자본변동 복구 중"); await gate.promise; });
    const startRevision = f.service.snapshot().revision;
    const activation = f.service.requestToggle("activate", startRevision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.message).toContain("005930 2025년"));
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE" },
      dataPreparation: { status: "RUNNING" },
      toggleJob: { action: "activate", status: "RUNNING", message: expect.stringContaining("005930 2025년") },
    });
    expect(f.prepareData.mock.calls[0]?.[0]).toEqual(repairNeed);
    expect(f.service.requestToggle("activate", startRevision, "user")).toBe(activation);
    expect(() => f.service.prepareData(f.service.snapshot().revision, "user")).toThrow("활성화가 진행 중");
    await expect(f.service.activate(f.service.snapshot().revision, "user")).rejects.toThrow("활성화가 이미 진행 중");
    gate.resolve();
    const enabled = await activation;
    expect(f.prepareData).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls.at(-1)?.[0].warmupOnly).toBe(true);
    expect(enabled).toMatchObject({
      deployment: { status: "ACTIVE", lastDecisionAtMs: 1, lastError: null },
      dataPreparation: null,
      toggleJob: { action: "activate", status: "COMPLETED", message: "자동 매매를 켰습니다." },
      orders: [],
      positions: [],
      account: { cashBuyingPower: 100_000_000 },
    });
    expect(f.broker.place).not.toHaveBeenCalled();
  });

  it("활성화 중 전략 버전 자동 업데이트와 다단계 데이터 준비를 한 번의 ON으로 마치고 바로 ACTIVE가 된다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    const indexNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: null,
      financial: null,
      actions: null,
      entries: [],
      marketIndex: { from: "2025-02-28", to: "2026-11-23", tradeFrom: "2026-11-20", minimumBars: 200 },
    };
    const evaluate = vi.mocked(f.engine.evaluate);
    evaluate
      .mockRejectedValueOnce(new TradingDataRequired("KOSPI 지수 이력이 부족합니다", indexNeed))
      .mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed))
      .mockResolvedValueOnce({ checkpoint: "upgraded", barTsMs: 3, orders: [] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    cleanup.unshift(async () => release());
    f.prepareData
      .mockImplementationOnce(async (_need, progress) => { progress("KOSPI 지수 수집 중"); await gate; })
      .mockImplementationOnce(async (_need, progress) => { progress("005930 2025년 자본변동 복구 중"); });
    const startRevision = f.service.snapshot().revision;
    const activation = f.service.requestToggle("activate", startRevision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.message).toContain("KOSPI 지수"));
    // 전략 버전 자동 업데이트로 리비전이 증가한 뒤에도 중복 ON 요청을 같은 작업으로 합친다.
    expect(f.service.snapshot().revision).toBe(startRevision + 1);
    expect(f.service.requestToggle("activate", f.service.snapshot().revision, "user")).toBe(activation);
    release();
    const enabled = await activation;
    expect(f.prepareData.mock.calls.map(([need]) => need)).toEqual([indexNeed, repairNeed]);
    expect(enabled).toMatchObject({
      deployment: { status: "ACTIVE", artifactHash: newHash, version: "2", lastDecisionAtMs: 3, lastError: null },
      dataPreparation: null,
      toggleJob: { action: "activate", status: "COMPLETED" },
      orders: [],
    });
  });

  it("활성화 중 같은 결손이 반복되거나 수집기가 실패하면 재수집하지 않고 OFF와 오류를 유지한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValue(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    f.prepareData.mockResolvedValueOnce("005930 2025년 자본변동: 직전 발행주식수 앵커가 없습니다.");
    await expect(f.service.requestToggle("activate", f.service.snapshot().revision, "user")).rejects.toMatchObject({ code: "STRATEGY_NOT_READY" });
    expect(f.prepareData).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE", lastError: expect.stringContaining("직전 발행주식수 앵커가 없습니다.") },
      dataPreparation: { status: "FAILED", message: expect.stringContaining("005930 2025년 자본변동 결손") },
      toggleJob: { action: "activate", status: "FAILED", message: expect.stringContaining("직전 발행주식수 앵커가 없습니다.") },
      orders: [],
    });

    f.prepareData.mockRejectedValueOnce(new Error("KRX 응답 지연"));
    await expect(f.service.requestToggle("activate", f.service.snapshot().revision, "user")).rejects.toMatchObject({ code: "STRATEGY_NOT_READY" });
    expect(f.prepareData).toHaveBeenCalledTimes(2);
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE", lastError: expect.stringContaining("KRX 응답 지연") },
      dataPreparation: { status: "FAILED", message: expect.stringContaining("KRX 응답 지연") },
      toggleJob: { action: "activate", status: "FAILED", message: expect.stringContaining("KRX 응답 지연") },
      orders: [],
    });
  });

  it("활성화 데이터 준비 중 켜기를 취소하면 수집을 중단하고 OFF를 유지한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    cleanup.unshift(async () => release());
    let stoppedAfterCancel = false;
    f.prepareData.mockImplementationOnce(async (_need, progress, shouldStop) => {
      progress("005930 2025년 자본변동 복구 중");
      await gate;
      stoppedAfterCancel = shouldStop();
      progress("취소 후 늦은 진행");
    });
    const rev = f.service.snapshot().revision;
    const activation = f.service.requestToggle("activate", rev, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.message).toContain("005930 2025년"));
    const cancelled = await f.service.requestToggle("deactivate", rev, "user");
    expect(cancelled).toMatchObject({
      deployment: { status: "INACTIVE", lastError: null, activity: expect.stringContaining("취소") },
      dataPreparation: null,
      toggleJob: { action: "deactivate", status: "COMPLETED" },
    });
    release();
    await expect(activation).rejects.toThrow("변경");
    expect(stoppedAfterCancel).toBe(true);
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE", lastError: null, lastDecisionAtMs: null },
      dataPreparation: null,
      orders: [],
    });
    expect(f.database.sqlite.prepare("SELECT action, status FROM trading_toggle_jobs ORDER BY rowid").all()).toEqual([
      { action: "activate", status: "CANCELLED" },
      { action: "deactivate", status: "COMPLETED" },
    ]);
  });

  it("데이터 확인·복구가 진행 중일 때 ON을 선택하면 중복 수집 없이 완료 후 바로 ACTIVE가 되고 실패 시 그대로 실패한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    let releaseFirst!: () => void;
    let emitSecondProgress!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    cleanup.unshift(async () => releaseFirst());
    f.prepareData.mockImplementationOnce(async (_need, progress) => {
      progress("1차 자본변동 수집 중");
      emitSecondProgress = () => progress("2차 자본변동 검증 중");
      await firstGate;
    });
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.message).toContain("1차 자본변동"));
    const activation = f.service.requestToggle("activate", f.service.snapshot().revision, "user");
    expect(f.service.snapshot().toggleJob).toMatchObject({ action: "activate", status: "RUNNING", message: expect.stringContaining("1차 자본변동") });
    emitSecondProgress();
    expect(f.service.snapshot().toggleJob).toMatchObject({ action: "activate", status: "RUNNING", message: expect.stringContaining("2차 자본변동") });
    releaseFirst();
    const enabled = await activation;
    expect(f.prepareData).toHaveBeenCalledTimes(1);
    expect(enabled).toMatchObject({
      deployment: { status: "ACTIVE", lastError: null },
      dataPreparation: null,
      toggleJob: { action: "activate", status: "COMPLETED" },
      orders: [],
    });

    await f.service.requestToggle("deactivate", enabled.revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    let releaseFail!: () => void;
    const failGate = new Promise<void>((resolve) => { releaseFail = resolve; });
    cleanup.unshift(async () => releaseFail());
    f.prepareData.mockImplementationOnce(async (_need, progress) => {
      progress("실패 예정 수집 중");
      await failGate;
      throw new Error("원본 자료 응답 실패");
    });
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.message).toContain("실패 예정"));
    const failedActivation = f.service.requestToggle("activate", f.service.snapshot().revision, "user");
    releaseFail();
    await expect(failedActivation).rejects.toMatchObject({ code: "STRATEGY_NOT_READY" });
    expect(f.prepareData).toHaveBeenCalledTimes(2);
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE", lastError: expect.stringContaining("원본 자료 응답 실패") },
      dataPreparation: { status: "FAILED", message: expect.stringContaining("원본 자료 응답 실패") },
      toggleJob: { action: "activate", status: "FAILED", message: expect.stringContaining("원본 자료 응답 실패") },
    });
  });

  it("활성화 데이터 준비 후 계좌 재동기화에 실패하면 ACTIVE로 전환하지 않고 진행 중 상태를 정리한다", async () => {
    const f = fixture(false); await prepare(f);
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    f.prepareData.mockImplementationOnce(async (_need, progress) => {
      progress("005930 2025년 자본변동 복구 중");
      f.broker.holdings.mockRejectedValueOnce(new Error("재동기화 잔고 조회 실패"));
    });
    await expect(f.service.requestToggle("activate", f.service.snapshot().revision, "user")).rejects.toMatchObject({ code: "BROKER_SYNC_FAILED" });
    expect(f.service.snapshot()).toMatchObject({
      deployment: { status: "INACTIVE", lastError: expect.stringContaining("재동기화 잔고 조회 실패") },
      dataPreparation: null,
      toggleJob: { action: "activate", status: "FAILED", message: expect.stringContaining("재동기화 잔고 조회 실패") },
      orders: [],
    });
  });
  it("동일 결손을 반복 수집하지 않으며 명시적 재시도에서 다시 검증한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValue(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    f.prepareData.mockResolvedValueOnce("005930 2025년 자본변동: 직전 발행주식수 앵커가 없습니다.");
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.status).toBe("FAILED"));
    expect(f.prepareData).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot()).toMatchObject({ deployment: { status: "INACTIVE", lastError: expect.stringContaining("005930 2025년 자본변동: 직전 발행주식수 앵커가 없습니다.") }, orders: [] });
    expect(f.service.snapshot().deployment?.lastError).toContain("005930 2025년 자본변동 결손");
    vi.mocked(f.engine.evaluate).mockResolvedValue({ checkpoint: "checked", barTsMs: 1, orders: [] });
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.status).toBe("READY"));
    expect(f.service.snapshot().deployment?.lastError).toBeNull();
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new Error("상장 후 일봉이 200개에 미달합니다."));
    await expect(f.service.activate(f.service.snapshot().revision, "user")).rejects.toMatchObject({ code: "STRATEGY_NOT_READY" });
    expect(f.service.snapshot()).toMatchObject({ dataPreparation: { status: "FAILED", message: "상장 후 일봉이 200개에 미달합니다." }, deployment: { status: "INACTIVE" }, orders: [] });
  });
  it("복구 중 설정 변경은 이전 작업을 중단하고 늦은 진행·완료를 새 설정에 반영하지 않는다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("결손", repairNeed));
    let release!: () => void;
    const gate = { promise: new Promise<void>((resolve) => { release = resolve; }), resolve: () => release() };
    cleanup.unshift(async () => gate.resolve());
    f.prepareData.mockImplementationOnce(async (_need, progress, shouldStop) => {
      await gate.promise;
      expect(shouldStop()).toBe(true);
      progress("이전 작업 완료");
    });
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.prepareData).toHaveBeenCalledOnce());
    await f.service.update({ ...setup, budgetKrw: 2_000_000 }, f.service.snapshot().revision, "user");
    gate.resolve();
    await f.service.close();
    expect(f.service.snapshot()).toMatchObject({ dataPreparation: null, deployment: { budgetKrw: 2_000_000, status: "INACTIVE", activity: "설정 변경 · 비활성 유지", lastError: null }, orders: [] });
  });
  it("운용 중 데이터 결손은 주문을 중지하고 복구하되 자동으로 재활성화하지 않는다", async () => {
    const f = fixture(true); await paperActive(f);
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("005930 2025년 자본변동 결손", repairNeed));
    await f.service.tick();
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.status).toBe("READY"));
    expect(f.service.snapshot()).toMatchObject({ deployment: { status: "INACTIVE" }, orders: [], positions: [], account: { cashBuyingPower: 100_000_000 } });
    expect(f.prepareData.mock.calls[0]?.[0]).toEqual(repairNeed);
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(f.broker.place).not.toHaveBeenCalled();
  });

  it("주문 실행창의 전일 일봉·KOSPI 지수 미수집은 중지·알림 없이 자동 수집 후 주문을 이어간다", async () => {
    const f = fixture(true); await paperActive(f);
    const indexNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
      marketIndex: { from: "2025-02-28", to: "2026-11-23", tradeFrom: "2026-11-20", minimumBars: 200 },
    };
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    vi.mocked(f.engine.evaluate)
      .mockRejectedValueOnce(new TradingDataRequired("KOSPI 지수 이력이 부족합니다", indexNeed))
      .mockRejectedValueOnce(new TradingDataRequired("확정 일봉이 누락되었습니다: 000080 2026-11-23", priceNeed))
      .mockResolvedValueOnce({ checkpoint: "collected", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] });
    await f.service.tick();
    const after = await f.service.refresh();
    expect(f.prepareData.mock.calls.map(([need]) => need)).toEqual([indexNeed, priceNeed]);
    expect(f.notify).not.toHaveBeenCalled();
    expect(after.deployment).toMatchObject({ status: "ACTIVE", lastError: null, lastDecisionAtMs: 2 });
    expect(after.orders).toMatchObject([{ symbol: "005930", side: "BUY", quantity: 10, filledQuantity: 10, status: "FILLED" }]);
    expect(after.events.some(event => event.message.includes("자동 수집 완료"))).toBe(true);
  });

  it("인라인 자동 수집 후에도 같은 미수집이 반복되면 재수집하지 않고 중지·알림한다", async () => {
    const f = fixture(true); await paperActive(f);
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    vi.mocked(f.engine.evaluate).mockRejectedValue(new TradingDataRequired("확정 일봉이 누락되었습니다: 000080 2026-11-23", priceNeed));
    f.prepareData.mockResolvedValueOnce("2026-11-23 원문 없음");
    await f.service.tick();
    const snap = f.service.snapshot();
    expect(f.prepareData).toHaveBeenCalledTimes(1);
    expect(snap.deployment).toMatchObject({
      status: "INACTIVE",
      lastError: expect.stringContaining("000080 2026-11-23"),
    });
    expect(snap.deployment?.lastError).toContain("2026-11-23 원문 없음");
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(snap.orders).toEqual([]);
  });

  it("인라인 수집 중 주문 실행창(09:00~09:10)이 종료되면 주문을 소급 전송하지 않고 중지·알림한다", async () => {
    const f = fixture(true); await paperActive(f);
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const collecting = new Promise<void>(resolve => { started = resolve; });
    let shouldStop!: () => boolean;
    vi.mocked(f.engine.evaluate)
      .mockRejectedValueOnce(new TradingDataRequired("확정 일봉이 누락되었습니다: 000080 2026-11-23", priceNeed))
      .mockResolvedValueOnce({ checkpoint: "late", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] });
    f.prepareData.mockImplementationOnce(async (_need, _progress, stopped) => {
      shouldStop = stopped;
      started();
      await gate;
    });
    const ticking = f.service.tick();
    try {
      await collecting;
      expect(shouldStop()).toBe(false);
      f.setCanTrade(false);
      expect(shouldStop()).toBe(true);
    } finally { release(); await ticking; }
    const snap = f.service.snapshot();
    expect(snap.deployment).toMatchObject({
      status: "INACTIVE",
      lastError: expect.stringContaining("09:00~09:10"),
    });
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(snap.orders).toEqual([]);
  });

  it("인라인 수집 중 사용자가 OFF하면 중단하고 오류·알림 없이 비활성을 유지한다", async () => {
    const f = fixture(true); await paperActive(f);
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const collecting = new Promise<void>(resolve => { started = resolve; });
    let shouldStop!: () => boolean;
    vi.mocked(f.engine.evaluate)
      .mockRejectedValueOnce(new TradingDataRequired("KOSPI 지수 이력이 부족합니다", priceNeed))
      .mockResolvedValueOnce({ checkpoint: "late", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] });
    f.prepareData.mockImplementationOnce(async (_need, _progress, stopped) => {
      shouldStop = stopped;
      started();
      await gate;
      if (stopped()) throw new Error("매매 데이터 준비가 중단되었습니다.");
    });
    const ticking = f.service.tick();
    try {
      await collecting;
      f.service.deactivate(f.service.snapshot().revision, "user");
      expect(shouldStop()).toBe(true);
    } finally { release(); await ticking; }
    const snap = f.service.snapshot();
    expect(snap.deployment).toMatchObject({ status: "INACTIVE", lastError: null });
    expect(f.notify).not.toHaveBeenCalled();
    expect(snap.orders).toEqual([]);
  });

  it("인라인 수집이 2분 임대를 넘겨도 소유 임대를 연장해 정상 주문한다", async () => {
    const f = fixture(true); await paperActive(f);
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const collecting = new Promise<void>(resolve => { started = resolve; });
    let shouldStop!: () => boolean;
    vi.mocked(f.engine.evaluate)
      .mockRejectedValueOnce(new TradingDataRequired("확정 일봉이 누락되었습니다: 000080 2026-11-23", priceNeed))
      .mockResolvedValueOnce({ checkpoint: "extended", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] });
    f.prepareData.mockImplementationOnce(async (_need, _progress, stopped) => {
      shouldStop = stopped;
      started();
      await gate;
    });
    const ticking = f.service.tick();
    try {
      await collecting;
      f.advance(70_000);
      void f.service.tick();
      expect(shouldStop()).toBe(false);
      f.advance(70_000);
      void f.service.tick();
      expect(shouldStop()).toBe(false);
    } finally { release(); await ticking; }
    const after = await f.service.refresh();
    expect(after.deployment).toMatchObject({ status: "ACTIVE", lastError: null, lastDecisionAtMs: 2 });
    expect(after.orders).toMatchObject([{ symbol: "005930", side: "BUY", quantity: 10, filledQuantity: 10, status: "FILLED" }]);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("인라인 수집 자체가 오류로 실패하면 주문 없이 중지·알림한다", async () => {
    const f = fixture(true); await paperActive(f);
    const priceNeed: TradingDataNeed = {
      masterDates: [],
      priceRange: { from: "2026-11-20", to: "2026-11-23" },
      financial: null,
      actions: null,
      entries: [],
    };
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("확정 일봉이 누락되었습니다: 000080 2026-11-23", priceNeed));
    f.prepareData.mockRejectedValueOnce(new Error("KRX 응답 지연"));
    await f.service.tick();
    const snap = f.service.snapshot();
    expect(snap.deployment).toMatchObject({
      status: "INACTIVE",
      lastError: expect.stringContaining("KRX 응답 지연"),
    });
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(snap.orders).toEqual([]);
  });
  it("이전 실행의 늦은 결손 응답이 다시 활성화한 전략을 중지하지 않는다", async () => {
    const f = fixture(true); await paperActive(f);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    cleanup.unshift(async () => release());
    const evaluate = vi.mocked(f.engine.evaluate);
    evaluate.mockImplementationOnce(async () => { await pending; throw new TradingDataRequired("이전 실행 결손", repairNeed); });
    const tick = f.service.tick();
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(2));
    f.service.deactivate(f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    const revision = f.service.snapshot().revision;
    release(); await tick;
    expect(f.service.snapshot()).toMatchObject({ revision, deployment: { status: "ACTIVE", lastError: null }, dataPreparation: null, orders: [] });
    expect(f.prepareData).not.toHaveBeenCalled();
  });
  it("복구 중 실행기 임대가 만료되면 늦은 완료를 저장하지 않고 재시도를 허용한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("결손", repairNeed));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    cleanup.unshift(async () => release());
    f.prepareData.mockImplementationOnce(async (_need, progress) => { await pending; progress("잘못된 완료"); });
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.prepareData).toHaveBeenCalledOnce());
    const activity = f.service.snapshot().deployment?.activity;
    f.advance(120_001); release();
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.status).toBe("FAILED"));
    expect(f.service.snapshot().deployment?.activity).toBe(activity);
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    f.service.prepareData(f.service.snapshot().revision, "user");
    await vi.waitFor(() => expect(f.service.snapshot().dataPreparation?.status).toBe("READY"));
    expect(f.service.snapshot().orders).toEqual([]);
  });
  it("모의 매수 수량은 실제 수수료만 반영하여 계획하고 체결한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, maxOrderKrw: 1_000_000 }, f.service.snapshot().revision, "user", 1_000_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "buy", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 2_000 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ symbol: "005930", quantity: 999, filledQuantity: 999, status: "FILLED" })]);
    expect(f.service.snapshot().account?.cashBuyingPower).toBeCloseTo(850.15);
  });
  it("모의 매수 자금이 부족하면 전략이 정한 종목 순서를 유지한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 100_000 }, f.service.snapshot().revision, "user", 100_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "priority", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 60 }, { symbol: "000660", side: "BUY", quantity: 60 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: "005930", quantity: 60, filledQuantity: 60, status: "FILLED" }), expect.objectContaining({ symbol: "000660", quantity: 39, filledQuantity: 39, status: "FILLED" })]));
    expect(f.service.snapshot().account?.cashBuyingPower).toBeCloseTo(985.15);
  });
  it("모의 매수는 지정가 상한이 아닌 실제 예상 체결가로 자금을 계산한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 10_000, maxSlippageBps: 50, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 10_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "limit", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ quantity: 10, price: 1005, averageFillPrice: 1000, filledQuantity: 10, status: "FILLED" })]);
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(0);
  });
  it("잔고가 매수 금액과 수수료의 합과 정확히 같으면 주문을 가능한 수량까지 체결한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 20_003, paperCommissionProfileId: "kr-equity-default",
      paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 20_003);
    await f.service.activate(f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "cash", barTsMs: 2,
      orders: [{ symbol: "005930", side: "BUY", quantity: 21 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toMatchObject([{ quantity: 20, filledQuantity: 20, status: "FILLED" }]);
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(0);
  });
  it("모의 매도 체결 후 현금과 보유 한도를 확인해 같은 판단의 매수를 진행한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 10_000, maxPositions: 2, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 10_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick(); await f.service.refresh();
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "rotate", barTsMs: 3, orders: [{ symbol: "005930", side: "SELL", quantity: 10 }, { symbol: "000660", side: "BUY", quantity: 10 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().positions).toEqual([expect.objectContaining({ symbol: "000660", quantity: 10 })]);
    expect(f.service.snapshot().orders).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: "005930", side: "SELL", filledQuantity: 10, status: "FILLED" }), expect.objectContaining({ symbol: "000660", side: "BUY", filledQuantity: 10, status: "FILLED" })]));
  });
  it("예상 매도가 거절되면 매수에 예상 대금을 사용할 수 없다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 10_000, maxPositions: 2, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 10_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick(); await f.service.refresh();
    const place = f.executionBroker.place.bind(f.executionBroker);
    vi.spyOn(f.executionBroker, "place").mockImplementation(async (account, request, beforeSend) => {
      if (request.side !== "SELL") return place(account, request, beforeSend);
      const originalQuotes = f.broker.quotes.getMockImplementation()!;
      f.broker.quotes.mockImplementation(async symbols => symbols.map(symbol => ({ symbol, price: 900, timestampMs: f.now() })));
      try { return await place(account, request, beforeSend); }
      finally { f.broker.quotes.mockImplementation(originalQuotes); }
    });
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "rotate", barTsMs: 3, orders: [{ symbol: "005930", side: "SELL", quantity: 10 }, { symbol: "000660", side: "BUY", quantity: 10 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().positions).toEqual([expect.objectContaining({ symbol: "005930", quantity: 10 })]);
    expect(f.service.snapshot().orders).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: "005930", side: "SELL", filledQuantity: 0, status: "REJECTED" }), expect.objectContaining({ symbol: "000660", side: "BUY", filledQuantity: 0, status: "REJECTED" })]));
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(0);
  });
  it.each([[1, "SELL"], [2, "BUY"]] as const)("모의 판단 시 보유 한도 %i와 주문 순서 %s를 지킨다", async (maxPositions, firstSide) => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, budgetKrw: 10_000, maxPositions, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 10_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick(); await f.service.refresh();
    const sell = { symbol: "005930", side: "SELL" as const, quantity: 10 };
    const buy = { symbol: "000660", side: "BUY" as const, quantity: 10 };
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "rotate", barTsMs: 3, orders: firstSide === "SELL" ? [sell, buy] : [buy, sell] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().positions).toEqual([]);
    expect(f.service.snapshot().orders.filter(order => order.symbol === "000660")).toEqual([]);
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(10_000);
  });
  it("호가 단위로 예상 체결가가 지정가를 벗어나면 이유를 주문에 남긴다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, paperSlippageProfileId: "fixed-5bps" }, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ status: "REJECTED", filledQuantity: 0, error: expect.stringContaining("지정가") })]);
  });
  it("모의 체결은 직전 봉 거래량의 10%를 넘지 않는다", async () => {
    const f = fixture(true); await paperActive(f);
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "volume", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 50 }], priorVolumes: { "005930": 127 } });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ quantity: 12, filledQuantity: 12, status: "FILLED" })]);
  });
  it("모의 체결은 저장된 무비용 설정을 사용한다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, maxOrderKrw: 1_000_000, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user", 1_000_000);
    await f.service.activate(f.service.snapshot().revision, "user");
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "zero", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 1_000 }] });
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ quantity: 1_000, filledQuantity: 1_000, averageFillPrice: 1_000, status: "FILLED" })]);
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(0);
  });
  it("모의 체결은 관측 시세에 저장된 슬리피지를 적용하고 지정가를 지킨다", async () => {
    const f = fixture(true); await f.service.tick();
    await f.service.register({ ...setup, maxSlippageBps: 50, paperSlippageProfileId: "fixed-5bps" }, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick(); await f.service.refresh();
    expect(f.service.snapshot().orders).toEqual([expect.objectContaining({ quantity: 10, averageFillPrice: 1001, status: "FILLED" })]);
    expect(f.service.snapshot().orders[0]!.price).toBeGreaterThanOrEqual(1001);
    expect(f.service.snapshot().account?.cashBuyingPower).toBeCloseTo(100_000_000 - 10_010 - 1.5015);
  });
  it("초기 자금을 설정과 함께 저장하고 재조회·다른 설정 변경에도 유지한다", async () => {
    const f=fixture(true);await f.service.tick();
    await f.service.register(setup,f.service.snapshot().revision,"user",5_000_000);
    await f.service.refresh();
    expect(f.service.snapshot()).toMatchObject({paperCapital:{initialCashKrw:5_000_000,canEdit:true},account:{cashBuyingPower:5_000_000}});
    const revision=f.service.snapshot().revision;
    await expect(f.service.update(setup,revision-1,"user",2_000_000)).rejects.toMatchObject({code:"STALE_REVISION"});
    expect(f.service.snapshot().paperCapital?.initialCashKrw).toBe(5_000_000);
    await f.service.update(setup,revision,"user",3_000_000);
    await f.service.update({...setup,dailyLossLimitPercent:4},f.service.snapshot().revision,"user");
    const reopened=createPaperTradingBroker({database:f.database,marketData:f.broker,now:f.now});
    expect(await reopened.buyingPower("PAPER")).toBe(3_000_000);
    expect(f.service.snapshot().paperCapital?.initialCashKrw).toBe(3_000_000);
  });
  it("ON 또는 첫 체결 이후에는 원금을 바꿀 수 없고 전략 교체로도 잔고가 초기화되지 않는다", async () => {
    const f=fixture(true);await f.service.tick();
    await f.service.register(setup,f.service.snapshot().revision,"user",50_000);
    await f.service.activate(f.service.snapshot().revision,"user");
    expect(f.service.snapshot().paperCapital?.canEdit).toBe(false);
    await expect(f.service.update(setup,f.service.snapshot().revision,"user",70_000)).rejects.toThrow();
    await f.service.tick();await f.service.refresh();
    f.service.deactivate(f.service.snapshot().revision,"user");await f.service.tick();
    let cash=50_000-10_000-1.5;
    expect(f.service.snapshot()).toMatchObject({paperCapital:{initialCashKrw:50_000,canEdit:false},account:{cashBuyingPower:cash}});
    await expect(f.service.update({...setup,dailyLossLimitPercent:4},f.service.snapshot().revision,"user",70_000)).rejects.toThrow(/첫 체결/);
    const deployment = f.service.snapshot().deployment;
    expect(deployment?.timeframe).toBe("1d");
    if (!deployment || deployment.timeframe !== "1d") throw new Error("일봉 배포가 아닙니다.");
    expect(deployment.dailyLossLimitPercent).toBe(5);
    await f.service.update({...setup,dailyLossLimitPercent:4},f.service.snapshot().revision,"user");
    vi.mocked(f.engine.evaluate).mockImplementation(async ({warmupOnly})=>({checkpoint:"sold",barTsMs:warmupOnly?3:4,orders:warmupOnly?[]:[{symbol:"005930",side:"SELL",quantity:10}]}));
    await f.service.activate(f.service.snapshot().revision,"user");
    await f.service.tick();await f.service.refresh();
    f.service.deactivate(f.service.snapshot().revision,"user");await f.service.tick();
    cash=f.service.snapshot().account!.cashBuyingPower;
    expect(cash).toBeLessThan(50_000);
    expect(f.service.snapshot().positions).toEqual([]);
    f.service.remove(f.service.snapshot().revision,"user");
    await expect(f.service.register(setup,f.service.snapshot().revision,"user",70_000)).rejects.toThrow(/첫 체결/);
    expect(f.service.snapshot().deployment).toBeNull();
    await f.service.register(setup,f.service.snapshot().revision,"user");
    await f.service.refresh();
    expect(f.service.snapshot()).toMatchObject({paperCapital:{initialCashKrw:50_000,canEdit:false},account:{cashBuyingPower:cash},positions:[]});
  });
  it("계좌 연결 없이 모의 체결하며 OFF와 전략 제거 후에도 잔고를 유지한다", async () => {
    const f=fixture(true);
    await paperActive(f);
    await f.service.tick();
    await f.service.refresh();
    expect(f.service.snapshot()).toMatchObject({ broker:{provider:"PAPER"}, blockers:[], positions:[{quantity:10}], performance:{unrealizedPnl:0} });
    expect(f.service.snapshot().performance?.realizedPnl).toBeCloseTo(-1.5);
    expect(f.service.snapshot().account?.cashBuyingPower).toBeCloseTo(100_000_000-10_000-1.5);
    const revision=f.service.snapshot().revision;
    await expect(f.service.update(setup, revision, "user")).rejects.toThrow();
    f.service.deactivate(revision,"user");
    await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    f.service.remove(f.service.snapshot().revision,"user");
    expect(f.service.snapshot().positions).toMatchObject([{quantity:10,deploymentId:null}]);
    for(const method of [f.broker.accounts,f.broker.holdings,f.broker.buyingPower,f.broker.orders,f.broker.place,f.broker.cancel])expect(method).not.toHaveBeenCalled();
  });
  it("실계좌 이력과 미체결을 보존하되 모의 상태에 섞거나 실계좌를 호출하지 않는다", async () => {
    const f=fixture();await active(f);await f.service.tick();
    const previous=f.service.snapshot();
    await f.service.close();
    const paper=createPaperTradingBroker({database:f.database,marketData:f.broker,now:f.now});
    const service=new TradingService({database:f.database,broker:paper,artifacts:f.artifacts,engine:f.engine,now:f.now});
    cleanup.unshift(()=>service.close());
    await service.tick();
    expect(service.snapshot()).toMatchObject({deployment:{status:"INACTIVE",artifactHash:oldHash},positions:[],orders:[],blockers:[]});
    expect(service.snapshot().deployment?.id).not.toBe(previous.deployment?.id);
    expect(f.database.sqlite.prepare("SELECT status FROM trading_orders WHERE id = ?").get(previous.orders[0]!.id)).toEqual({status:"OPEN"});
    expect(f.broker.place).toHaveBeenCalledTimes(1);
    expect(f.broker.cancel).not.toHaveBeenCalled();
    expect(()=>new TradingService({database:f.database,broker:f.broker,artifacts:f.artifacts,engine:f.engine})).toThrow(/실매매 실행기/);
  });
  it("시세 대기 중 OFF 전환을 원장에 반영하고 체결을 만들지 않는다", async () => {
    const f=fixture(true);await paperActive(f);
    const original=f.broker.quotes.getMockImplementation()!;
    let reached!:()=>void;
    const ready=new Promise<void>(resolve=>{reached=resolve;});
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;});
    let count=0;
    f.broker.quotes.mockImplementation(async symbols=>{
      if(++count===3){reached();await wait;}
      return original(symbols);
    });
    const ticking=f.service.tick();await ready;
    f.service.deactivate(f.service.snapshot().revision,"user");release();await ticking;await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({n:0});
    expect(f.service.snapshot().positions).toEqual([]);
  });
  it("모의 체결 중 잔고 조회가 들어와도 정상 체결을 수량 불일치로 중지하지 않는다", async () => {
    const f=fixture(true);await paperActive(f);
    const original=f.broker.quotes.getMockImplementation()!;
    let reached!:()=>void, release!:()=>void;
    const ready=new Promise<void>(resolve=>{reached=resolve;});
    const wait=new Promise<void>(resolve=>{release=resolve;});
    let count=0;
    f.broker.quotes.mockImplementation(async symbols=>{if(++count===3){reached();await wait;}return original(symbols);});
    const ticking=f.service.tick();await ready;
    const refreshing=f.service.refresh();release();
    await Promise.all([ticking,refreshing]);
    expect(f.service.snapshot()).toMatchObject({deployment:{status:"ACTIVE",lastError:null},positions:[{quantity:10}],orders:[{status:"FILLED"}]});
  });
  it("다른 서비스의 잔고 조회 중 체결해도 원장과 전략 수량을 함께 대조한다", async () => {
    const f=fixture(true);await paperActive(f);await f.service.tick();await f.service.refresh();
    const broker=createPaperTradingBroker({database:f.database,marketData:f.broker,now:f.now});
    const other=new TradingService({database:f.database,broker,artifacts:f.artifacts,engine:f.engine,now:f.now});
    cleanup.unshift(()=>other.close());
    const original=f.broker.quotes.getMockImplementation()!;
    let reached!:()=>void,release!:()=>void;
    const ready=new Promise<void>(resolve=>{reached=resolve;});
    const wait=new Promise<void>(resolve=>{release=resolve;});
    f.broker.quotes.mockImplementationOnce(async symbols=>{reached();await wait;return original(symbols);});
    const refreshing=other.refresh();await ready;
    const previous=f.service.snapshot().orders[0]!;
    const id="22222222-2222-4222-8222-222222222222";
    const order={...previous,id,brokerOrderId:null,status:"SENDING",quantity:1,filledQuantity:0,averageFillPrice:null};
    f.database.sqlite.prepare("INSERT INTO trading_orders (id,deployment_id,account_id,decision_key,payload_json,status,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)").run(id,previous.deploymentId,"PAPER","second",JSON.stringify(order),"SENDING",f.now(),f.now());
    await broker.place("PAPER",{clientOrderId:id,symbol:"005930",side:"BUY",quantity:1,price:1000});
    release();await refreshing;
    expect(other.snapshot()).toMatchObject({deployment:{status:"ACTIVE",lastError:null},positions:[{quantity:11}]});
    expect(other.snapshot().orders.find(item=>item.id===id)).toMatchObject({status:"FILLED",filledQuantity:1});
  });
  it("체결 직전 손실 한도에 걸리면 주문 롤백 뒤 OFF 상태를 확정한다", async () => {
    const f=fixture(true);await paperActive(f);
    const original=f.broker.quotes.getMockImplementation()!;
    let count=0;
    f.broker.quotes.mockImplementation(async symbols=>{
      if(++count===3)f.database.sqlite.prepare("UPDATE trading_deployments SET daily_base_json = ? WHERE slot = 1").run(JSON.stringify({date:kstDateOf(f.now()),pnl:999_999}));
      return original(symbols);
    });
    await f.service.tick();
    expect(f.service.snapshot().deployment).toMatchObject({status:"INACTIVE",lastError:null});
    expect(f.database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({n:0});
  });
  it("임대를 넘긴 일봉 모의 실행기의 늦은 시세 오류는 재개된 계좌를 중지시키지 않는다", async () => {
    const f = fixture(true);
    await paperActive(f);
    await f.service.tick();
    const next = new TradingService({ database: f.database, artifacts: f.artifacts, engine: f.engine, now: f.now,
      broker: createPaperTradingBroker({ database: f.database, marketData: f.broker, now: f.now }) });
    cleanup.unshift(() => next.close());
    let enter!: () => void, rejectQuote!: (error: Error) => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const quote = new Promise<never>((_resolve, reject) => { rejectQuote = reject; });
    f.broker.quotes.mockImplementationOnce(async () => { enter(); return quote; });
    f.advance(30_001);
    const delayed = f.service.tick();
    await entered;
    try {
      f.advance(120_001);
      await next.tick();
    } finally {
      rejectQuote(new Error("이전 실행기의 시세 조회 실패"));
      await delayed;
    }
    expect(next.snapshot()).toMatchObject({
      broker: { error: null }, deployment: { status: "ACTIVE", lastError: null },
      orders: [{ status: "FILLED", filledQuantity: 10 }], positions: [{ quantity: 10 }],
    });
  });
  it("일봉 모의계좌 재시작 시 원장을 대조하고 다음 신호부터 자동매매를 이어간다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "daily-paper-restart-"));
    const path = join(dir, "operations.sqlite");
    const f = fixture(true, path);
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await paperActive(f);
    await f.service.tick();
    const order = f.service.snapshot().orders[0]!;
    f.database.sqlite.prepare("UPDATE trading_orders SET status = 'SENDING', broker_order_id = NULL, payload_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...order, status: "SENDING", brokerOrderId: null }), order.id);
    // 같은 판단에서 저장만 하고 아직 전송하지 못한 두 번째 주문을 남긴다.
    const unsentId = "b346b960-11fb-4558-b040-d062ec3e5480";
    f.database.sqlite.prepare("INSERT INTO trading_orders (id, deployment_id, account_id, decision_key, payload_json, status, created_at_ms, updated_at_ms) VALUES (?, ?, 'PAPER', '2:1', ?, 'CREATED', ?, ?)")
      .run(unsentId, order.deploymentId, JSON.stringify({ ...order, id: unsentId, status: "CREATED", brokerOrderId: null }), f.now(), f.now());
    await f.service.close();

    const database = openDatabase(path);
    const broker = createPaperTradingBroker({ database, marketData: f.broker, now: f.now });
    const service = new TradingService({ database, broker, artifacts: f.artifacts, engine: f.engine, now: f.now });
    cleanup.unshift(async () => { await service.close(); database.close(); });
    await service.tick();
    const resumed = service.snapshot();
    expect(resumed.deployment).toMatchObject({ id: order.deploymentId, status: "ACTIVE", lastDecisionAtMs: 2, lastError: null });
    expect(resumed.positions).toMatchObject([{ quantity: 10 }]);
    expect(resumed.orders.find(o => o.id === order.id)).toMatchObject({ status: "FILLED", filledQuantity: 10 });
    expect(resumed.orders.find(o => o.id === unsentId)?.status).toBe("CANCELLED");
    expect(database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({ n: 1 });

    vi.mocked(f.engine.evaluate).mockResolvedValue({ checkpoint: "next", barTsMs: 3, orders: [{ side: "BUY", symbol: "005930", quantity: 1 }] });
    await service.tick();
    expect(await service.refresh()).toMatchObject({ deployment: { status: "ACTIVE", lastDecisionAtMs: 3 }, positions: [{ quantity: 11 }] });
    expect(database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({ n: 2 });
    service.deactivate(service.snapshot().revision, "user");
    expect(service.snapshot().deployment?.status).toBe("INACTIVE");
  });

  it("활성 일봉 모의계좌는 새 아티팩트를 워밍업하고 원장을 유지하며 다음 봉부터 실행한다", async () => {
    const f = fixture(true);
    await paperActive(f);
    await f.service.tick();
    const before = await f.service.refresh();
    expect(before).toMatchObject({ deployment: { status: "ACTIVE", artifactHash: oldHash, lastDecisionAtMs: 2 }, positions: [{ quantity: 10 }] });
    const oldOrders = before.orders;
    const cash = before.account?.cashBuyingPower;
    vi.mocked(f.engine.evaluate).mockClear();
    let nextBar = 2;
    vi.mocked(f.engine.evaluate).mockImplementation(async ({ warmupOnly }) => ({
      checkpoint: warmupOnly ? "new-warmup" : "new-next", barTsMs: warmupOnly ? 2 : nextBar,
      orders: warmupOnly ? [] : [{ symbol: "005930", side: "BUY", quantity: 1 }],
    }));
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    await f.service.tick();
    const warmup = vi.mocked(f.engine.evaluate).mock.calls.find(([input]) => input.warmupOnly)?.[0];
    expect(warmup).toMatchObject({ deployment: { artifactHash: newHash }, checkpoint: null, warmupOnly: true, throughBarMs: 2,
      previousArtifact: { hash: oldHash, checkpoint: "checkpoint" } });
    const upgraded = await f.service.refresh();
    expect(upgraded).toMatchObject({ deployment: { status: "ACTIVE", artifactHash: newHash, lastDecisionAtMs: 2 }, positions: [{ quantity: 10 }] });
    expect(upgraded.account?.cashBuyingPower).toBe(cash);
    expect(upgraded.orders).toEqual(oldOrders);
    nextBar = 3;
    await f.service.tick();
    expect(f.engine.evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ deployment: expect.objectContaining({ artifactHash: newHash }), checkpoint: "new-warmup", warmupOnly: false }));
    expect(await f.service.refresh()).toMatchObject({ deployment: { status: "ACTIVE", artifactHash: newHash, lastDecisionAtMs: 3 }, positions: [{ quantity: 11 }] });
    expect(f.database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({ n: 2 });
  });

  it("꺼진 일봉 모의계좌는 새 아티팩트가 나와도 자동으로 켜지지 않는다", async () => {
    const f = fixture(true);
    await paperActive(f);
    f.service.deactivate(f.service.snapshot().revision, "user");
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    vi.mocked(f.engine.evaluate).mockClear();
    await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.engine.evaluate).not.toHaveBeenCalled();
  });

  it("일봉 버전 갱신 중 데이터 준비가 2분을 넘어도 소유 임대를 연장해 완료한다", async () => {
    const f = fixture(true);
    await paperActive(f);
    await f.service.tick();
    const before = await f.service.refresh();
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const preparing = new Promise<void>(resolve => { started = resolve; });
    let shouldStop!: () => boolean;
    f.prepareData.mockImplementationOnce(async (_need, _progress, stopped) => {
      shouldStop = stopped;
      started();
      await gate;
    });
    vi.mocked(f.engine.evaluate).mockRejectedValueOnce(new TradingDataRequired("데이터 결손", repairNeed));
    vi.mocked(f.engine.evaluate).mockImplementation(async ({ warmupOnly }) => ({
      checkpoint: "new-checkpoint", barTsMs: 2,
      orders: warmupOnly ? [] : [{ symbol: "005930", side: "BUY", quantity: 1 }],
    }));
    const ticking = f.service.tick();
    try {
      await preparing;
      expect(f.prepareData.mock.calls[0]?.[0]).toEqual(repairNeed);
      f.advance(70_000);
      void f.service.tick();
      expect(shouldStop()).toBe(false);
      f.advance(70_000);
      void f.service.tick();
      expect(shouldStop()).toBe(false);
    } finally { release(); await ticking; }
    const after = await f.service.refresh();
    expect(after.deployment).toMatchObject({ status: "ACTIVE", artifactHash: newHash, lastDecisionAtMs: 2 });
    expect(after.orders).toEqual(before.orders);
    expect(after.positions).toEqual(before.positions);
    expect(after.account?.cashBuyingPower).toBe(before.account?.cashBuyingPower);
    expect(f.database.sqlite.prepare("SELECT count(*) AS n FROM paper_trading_orders").get()).toEqual({ n: 1 });
  });

  it("일봉 버전 갱신 워밍업 중 OFF하면 늦은 결과로 다시 활성화하거나 주문하지 않는다", async () => {
    const f = fixture(true);
    await paperActive(f);
    await f.service.tick();
    const before = await f.service.refresh();
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    let started!: () => void, release!: () => void;
    const warming = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.engine.evaluate).mockImplementationOnce(async () => {
      started();
      await gate;
      return { checkpoint: "late-new-checkpoint", barTsMs: 2, orders: [] };
    });
    const ticking = f.service.tick();
    try {
      await warming;
      f.service.deactivate(f.service.snapshot().revision, "user");
      expect(f.service.snapshot().deployment).toMatchObject({ status: "INACTIVE", artifactHash: oldHash, lastDecisionAtMs: 2 });
    } finally { release(); await ticking; }
    const after = await f.service.refresh();
    expect(after.deployment).toMatchObject({ status: "INACTIVE", artifactHash: oldHash, lastDecisionAtMs: 2 });
    expect(after.orders).toEqual(before.orders);
    expect(after.positions).toEqual(before.positions);
    expect(after.account?.cashBuyingPower).toBe(before.account?.cashBuyingPower);
    expect(f.database.sqlite.prepare("SELECT checkpoint FROM trading_deployments WHERE slot = 1").get()).toEqual({ checkpoint: "checkpoint" });
  });

  it("일봉 모의계좌를 켤 때 같은 전략의 최신 아티팩트로 준비한다", async () => {
    const f = fixture(true);
    await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    await f.service.activate(f.service.snapshot().revision, "user");
    expect(f.engine.evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ deployment: expect.objectContaining({ artifactHash: newHash }), checkpoint: null, warmupOnly: true }));
    expect(f.service.snapshot()).toMatchObject({ deployment: { status: "ACTIVE", artifactHash: newHash }, orders: [] });
  });
});

describe("실매매 전략 생명주기", () => {
  it.each([[false, undefined], [false, 12.5], [true, 12.5]] as const)("백테스트 비중과 체결 설정을 가져온다 (모의 %s, 비중 %s)", async (paper, cap) => {
    const f = fixture(paper);
    const request = {
      strategyId: "alpha", parameters: {}, universeRule: setup.universeRule,
      period: { from: "2026-01-01", to: "2026-12-31" },
      capital: { initialCash: setup.budgetKrw, currency: "KRW" },
      execution: { fillTiming: "NEXT_BAR_OPEN", commissionProfileId: paper ? "zero-cost" : "kr-equity-default", slippageProfileId: "fixed-5bps" },
      risk: { maxPositions: 10, maxPositionWeightPercent: cap }, randomSeed: 42,
    };
    f.database.db.insert(backtestJobs).values({
      id: "source", status: "COMPLETED", requestJson: JSON.stringify(request), strategyId: "alpha",
      universeRuleJson: JSON.stringify(setup.universeRule), universeScheduleJson: "[]",
      runnerVersion: "1", createdAtMs: 1,
    }).run();
    f.database.db.insert(backtestRuns).values({
      id: "run", jobId: "source", strategyId: "alpha", strategyVersion: "1", strategySourceHash: "test",
      parameterJson: "{}", universeRuleJson: JSON.stringify(setup.universeRule), scheduleHash: "test",
      universeHash: "test", universeJson: "[]", engineVersion: "1", executionVersion: "1",
      feeModelVersion: "1", slippageModelVersion: "1", randomSeed: 42, gitCommitSha: "test", startedAtMs: 1,
    }).run();
    const source = await f.service.source("source");
    expect(source.setup?.maxPositionPercent).toBe(cap ?? 100);
    if (paper) {
      expect(source.setup).toMatchObject({ paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "fixed-5bps" });
      await f.service.tick();
      await expect(f.service.register({ ...source.setup!, paperCommissionProfileId: "kr-equity-default" }, f.service.snapshot().revision, "user")).rejects.toThrow(/원본/);
      const {paperCommissionProfileId: _commission, paperSlippageProfileId: _slippage, ...legacy}=source.setup!;
      await f.service.register(legacy, f.service.snapshot().revision, "user");
      await f.service.update(legacy, f.service.snapshot().revision, "user");
      await expect(f.service.update({ ...source.setup!, paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user")).rejects.toThrow(/변경할 수 없습니다/);
      f.database.sqlite.prepare("UPDATE trading_deployments SET setup_json = ? WHERE slot = 1").run(JSON.stringify(legacy));
      const reopened = new TradingService({ database: f.database, broker: createPaperTradingBroker({ database: f.database, marketData: f.broker, now: f.now }), artifacts: f.artifacts, engine: f.engine, now: f.now });
      cleanup.unshift(() => reopened.close());
      expect(reopened.snapshot().deployment).toMatchObject({ paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "fixed-5bps" });
      expect(JSON.parse((f.database.sqlite.prepare("SELECT setup_json FROM trading_deployments WHERE slot = 1").get() as {setup_json:string}).setup_json)).toMatchObject({ paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "fixed-5bps" });
    }
  });

  it("동시 등록은 단일 슬롯과 리비전을 지키고 고정 버전은 최신 변경 후에도 유지된다", async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.service.register(setup, 0, "a"), f.service.register(setup, 0, "b")]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(f.service.snapshot().revision).toBe(1);
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    expect(f.service.snapshot().deployment).toMatchObject({ artifactHash: oldHash, version: "1", latestArtifactHash: newHash });
    await expect(f.service.update(setup, 0, "a")).rejects.toMatchObject({ code: "STALE_REVISION" });
    await f.service.tick();
    expect(f.broker.place).not.toHaveBeenCalled();
  });
  it("활성 상태에서는 편집·제거·버전 변경을 거부한다", async () => {
    const f = fixture(); await active(f);
    f.setArtifacts([artifact(oldHash, "1", false), artifact(newHash, "2", true)]);
    const revision = f.service.snapshot().revision;
    await expect(f.service.update(setup, revision, "user")).rejects.toThrow();
    expect(() => f.service.remove(revision, "user")).toThrow();
    await expect(f.service.version(newHash, {}, revision, "user")).rejects.toThrow();
    const deployment = f.service.snapshot().deployment;
    expect(deployment?.timeframe).toBe("1d");
    if (!deployment || deployment.timeframe !== "1d") throw new Error("일봉 배포가 아닙니다.");
    expect(deployment.artifactHash).toBe(oldHash);
    await f.service.tick();
    expect(f.engine.evaluate).toHaveBeenCalledWith(expect.objectContaining({ deployment: expect.objectContaining({ artifactHash: newHash }), checkpoint: null, warmupOnly: true, throughBarMs: 1 }));
    expect(f.engine.evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ deployment: expect.objectContaining({ artifactHash: newHash }), warmupOnly: false }));
  });
  it.each([[200_000, 1_188], [-200_000, 792]])("실현 손익 %i원을 전략 현금과 주문 수량에 반영한다", async (pnl, quantity) => {
    const f = fixture();
    f.broker.buyingPower.mockResolvedValue(2_000_000);
    await active(f, { ...setup, maxOrderKrw: 2_000_000 });
    f.database.sqlite.prepare("UPDATE trading_deployments SET realized_pnl = ?").run(pnl);
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "profit", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 2_000 }] });
    await f.service.tick();
    expect(f.engine.evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ cashKrw: 1_000_000 + pnl, warmupOnly: false }));
    expect(f.broker.place).toHaveBeenCalledWith("account", expect.objectContaining({ quantity, price: 1_000 }), expect.any(Function));
  });
  it("기존 보유 원가와 이미 반영한 수수료를 전략 현금에서 각각 한 번 차감한다", async () => {
    const f = fixture();
    f.broker.buyingPower.mockResolvedValue(2_000_000);
    await active(f, { ...setup, maxOrderKrw: 2_000_000 });
    f.database.sqlite.prepare("UPDATE trading_deployments SET realized_pnl = ?, portfolio_json = ?").run(-100, JSON.stringify({ "005930": { quantity: 100, cost: 80_000, enteredAtMs: 1 } }));
    f.setHoldings([{ ...holding(100), averagePrice: 800, unrealizedPnl: 20_000 }]);
    await f.service.refresh();
    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "holding", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 2_000 }] });
    await f.service.tick();
    expect(f.engine.evaluate).toHaveBeenLastCalledWith(expect.objectContaining({ cashKrw: 919_900 }));
    expect(f.broker.place).toHaveBeenCalledWith("account", expect.objectContaining({ quantity: 910, price: 1_000 }), expect.any(Function));
  });
  it("부분 체결 누계를 한 번만 반영하고 중지 후 잔량 취소·수동 보유를 유지한다", async () => {
    const f = fixture(); await active(f); await f.service.tick();
    expect(f.broker.place).toHaveBeenCalledTimes(1);
    const order = f.getRemote()[0]!;
    f.setRemote([{ ...order, filledQuantity: 4, averageFillPrice: 1000, commission: 10, status: "PARTIAL" }]);
    f.setHoldings([holding(4)]);
    await f.service.refresh(); await f.service.refresh();
    expect(f.service.snapshot().positions[0]).toMatchObject({ quantity: 4, deploymentId: f.service.snapshot().deployment!.id });
    expect(f.service.snapshot().performance).toMatchObject({ realizedPnl: -10, unrealizedPnl: 0, totalPnl: -10 });
    f.service.deactivate(f.service.snapshot().revision, "user"); await f.service.tick();
    expect(f.broker.cancel).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.service.snapshot().orders[0]).toMatchObject({ status: "CANCELLED", filledQuantity: 4 });
    f.service.remove(f.service.snapshot().revision, "user");
    expect(f.service.snapshot().positions[0]).toMatchObject({ quantity: 4, deploymentId: null });
    await f.service.tick(); expect(f.broker.place).toHaveBeenCalledTimes(1);
  });
  it("접수 불명은 재전송하지 않고 시간과 증권사 내역을 확인해야 수동 미접수 처리한다", async () => {
    const f = fixture(); await active(f);
    f.broker.place.mockImplementationOnce(async (_account, _order, beforeSend) => { beforeSend?.(); throw new BrokerRequestError("응답 유실", true); });
    await f.service.tick();
    let snapshot = f.service.snapshot();
    expect(snapshot.deployment?.status).toBe("ERROR");
    expect(snapshot.orders[0]?.status).toBe("UNKNOWN");
    const order = snapshot.orders[0]!;
    await f.service.tick(); expect(f.broker.place).toHaveBeenCalledTimes(1);
    snapshot = f.service.snapshot();
    await expect(f.service.resolveOrder(order.id, null, snapshot.revision, "user")).rejects.toThrow(/10분/);
    f.advance(10 * 60_000);
    f.setRemote([{ id: "possible", clientOrderId: null, symbol: order.symbol, side: order.side, quantity: order.quantity, filledQuantity: 0, averageFillPrice: null, commission: 0, tax: 0, status: "OPEN" }]);
    await expect(f.service.resolveOrder(order.id, null, snapshot.revision, "user")).rejects.toThrow(/주문/);
    f.setRemote([]);
    snapshot = await f.service.resolveOrder(order.id, null, snapshot.revision, "user");
    expect(snapshot.orders[0]?.status).toBe("REJECTED");
    expect(f.broker.place).toHaveBeenCalledTimes(1);
  });
  it("미확인 주문은 종목·방향·수량·가격·시간이 맞는 증권사 주문에만 연결한다", async () => {
    const f = fixture(); await active(f);
    f.broker.place.mockImplementationOnce(async (_account, _order, beforeSend) => { beforeSend?.(); throw new BrokerRequestError("응답 유실", true); });
    await f.service.tick();
    const snapshot = f.service.snapshot(), order = snapshot.orders[0]!;
    const candidate: BrokerOrder = { id: "broker-1", clientOrderId: null, symbol: order.symbol, side: order.side, quantity: order.quantity, price: order.price + 1, orderedAtMs: order.createdAtMs, filledQuantity: 0, averageFillPrice: null, commission: 0, tax: 0, status: "OPEN" };
    f.setRemote([candidate]);
    await expect(f.service.resolveOrder(order.id, candidate.id, snapshot.revision, "user")).rejects.toThrow(/일치하지/);
    f.setRemote([{ ...candidate, price: order.price }]);
    const resolved = await f.service.resolveOrder(order.id, candidate.id, snapshot.revision, "user");
    expect(resolved.orders[0]).toMatchObject({ brokerOrderId: candidate.id, status: "OPEN" });
    expect(f.broker.place).toHaveBeenCalledTimes(1);
  });
  it("판단 중 수동 보유와 현금이 바뀌면 최신 계좌를 재조회해 해당 매수를 막는다", async () => {
    const f = fixture(); await active(f);
    vi.mocked(f.engine.evaluate).mockImplementationOnce(async () => {
      f.setHoldings([holding(2)]);
      f.broker.buyingPower.mockResolvedValue(0);
      return { checkpoint: "next", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 10 }] };
    });
    await f.service.tick();
    expect(f.service.snapshot().positions[0]).toMatchObject({ quantity: 2, deploymentId: null });
    expect(f.service.snapshot().account?.cashBuyingPower).toBe(0);
    expect(f.broker.place).not.toHaveBeenCalled();
  });
  it.each([false, true])("전송 직전 잔고·시세가 지연되면 미확인으로 남기지 않는다 (429 이후: %s)", async (rateLimited) => {
    const f = fixture(); await active(f);
    let sent = 0;
    f.broker.place.mockImplementationOnce(async (_account, _order, beforeSend) => {
      if (rateLimited) { beforeSend?.(); sent++; }
      f.advance(30_001); beforeSend?.(); sent++; return { orderId: "unexpected" };
    });
    await f.service.tick();
    expect(sent).toBe(Number(rateLimited));
    expect(f.service.snapshot().orders[0]?.status).toBe("REJECTED");
    expect(f.service.snapshot().orders[0]?.error).toMatch(/최신 상태/);
  });
  it("부분 매수 미체결 중 일일 손실 한도에 도달하면 잔량을 취소하고 체결 주식은 유지한다", async () => {
    const f = fixture(); await active(f, { ...setup, dailyLossLimitPercent: 0.1 }); await f.service.tick();
    const order = f.getRemote()[0]!;
    f.setRemote([{ ...order, filledQuantity: 4, averageFillPrice: 1000, status: "PARTIAL" }]);
    f.setHoldings([{ ...holding(4), price: 700, marketValue: 2800, unrealizedPnl: -1200 }]);
    await f.service.refresh(); await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("STOPPING");
    await f.service.tick();
    expect(f.broker.cancel).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.service.snapshot().orders[0]).toMatchObject({ status: "CANCELLED", filledQuantity: 4 });
    expect(f.service.snapshot().positions[0]).toMatchObject({ quantity: 4 });
    expect(f.broker.place).toHaveBeenCalledTimes(1);
  });
  it("다른 실행기의 임대 교체 뒤 다시 임대를 얻으면 고아 전송을 미확인으로 복구한다", async () => {
    const f = fixture(); await active(f); await f.service.tick();
    const order = f.service.snapshot().orders[0]!;
    const second = new TradingService({ database: f.database, broker: f.broker, artifacts: f.artifacts, engine: f.engine, now: f.now });
    try {
      f.advance(120_001); await second.tick();
      expect(f.service.snapshot().deployment?.status).toBe("ERROR");
      f.database.sqlite.prepare("UPDATE trading_orders SET status = 'SENDING', broker_order_id = NULL, payload_json = json_set(payload_json, '$.status', 'SENDING', '$.brokerOrderId', NULL) WHERE id = ?").run(order.id);
      f.advance(120_001); await f.service.tick();
      expect(f.service.snapshot().orders[0]?.status).toBe("UNKNOWN");
      expect(f.broker.place).toHaveBeenCalledTimes(1);
    } finally { await second.close(); }
  });
  it("취소 접수 후 원주문이 열려 있으면 중지 상태를 유지하고 종료 확인 후 비활성화한다", async () => {
    const f = fixture(); await active(f); await f.service.tick();
    f.broker.cancel.mockImplementation(async () => {});
    await f.service.requestToggle("deactivate", f.service.snapshot().revision, "user"); await f.service.tick();
    expect(f.broker.cancel).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot().deployment?.status).toBe("STOPPING");
    expect(f.service.snapshot().orders[0]?.status).not.toBe("CANCELLED");
    expect(f.service.snapshot().toggleJob).toMatchObject({ action: "deactivate", status: "RUNNING" });
    await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("STOPPING");
    expect(f.broker.place).toHaveBeenCalledTimes(1);
    f.setRemote(f.getRemote().map(order => ({ ...order, status: "CANCELLED" })));
    f.advance(15_001); await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.service.snapshot().orders[0]?.status).toBe("CANCELLED");
    expect(f.service.snapshot().toggleJob).toMatchObject({ action: "deactivate", status: "COMPLETED" });
    expect(f.broker.place).toHaveBeenCalledTimes(1);
  });

  it.each(["잔고 조회", "미체결 취소"])("서버 종료가 %s 대기를 끊어도 오류 알림을 남기지 않는다", async (phase) => {
    const f = fixture(); await active(f);
    let entered!: () => void, abort!: (error: Error) => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<never>((_resolve, reject) => { abort = reject; });
    if (phase === "미체결 취소") {
      await f.service.tick();
      f.broker.cancel.mockImplementationOnce(async () => { entered(); return blocked; });
      f.service.deactivate(f.service.snapshot().revision, "user");
    } else {
      f.advance(30_001);
      f.broker.accounts.mockImplementationOnce(async () => { entered(); return blocked; });
    }
    const tick = f.service.tick(); await waiting;
    const events = f.service.snapshot().events;
    const closing = f.service.close();
    abort(new BrokerRequestError("토스 요청 대기가 취소되었습니다", false));
    await Promise.all([tick, closing]);
    expect(f.service.snapshot().broker.error).toBeNull();
    expect(f.service.snapshot().events).toEqual(events);
    expect(f.service.snapshot().deployment).toMatchObject({ status: phase === "미체결 취소" ? "STOPPING" : "ACTIVE", lastError: null });
  });
  it("한 주문의 일시 취소 오류가 다른 주문의 취소를 막지 않으며 다음 재시도에 완료한다", async () => {
    const f = fixture(); await active(f);
    vi.mocked(f.engine.evaluate).mockImplementationOnce(async () => ({ checkpoint: "two", barTsMs: 2, orders: [{ symbol: "005930", side: "BUY", quantity: 2 }, { symbol: "000660", side: "BUY", quantity: 2 }] }));
    f.broker.place.mockImplementation(async (_account, request, beforeSend) => {
      beforeSend?.(); const id = `broker-${f.getRemote().length + 1}`;
      f.setRemote([...f.getRemote(), { id, ...request, filledQuantity: 0, averageFillPrice: null, commission: 0, tax: 0, status: "OPEN" }]);
      return { orderId: id };
    });
    await f.service.tick();
    expect(f.service.snapshot().orders).toHaveLength(2);
    const first = f.getRemote()[0]!.id, second = f.getRemote()[1]!.id;
    let firstFailed = false;
    f.broker.cancel.mockImplementation(async (_account, id) => {
      if (id === first && !firstFailed) { firstFailed = true; throw new Error("일시 오류"); }
      f.setRemote(f.getRemote().map(order => order.id === id ? { ...order, status: "CANCELLED" } : order));
    });
    f.service.deactivate(f.service.snapshot().revision, "user"); await f.service.tick();
    expect(f.broker.cancel.mock.calls.map(([, id]) => id)).toContain(second);
    expect(f.service.snapshot().deployment?.status).toBe("STOPPING");
    f.advance(15_001); await f.service.tick();
    expect(f.broker.cancel.mock.calls.filter(([, id]) => id === first).length).toBeGreaterThanOrEqual(2);
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.service.snapshot().orders.every(order => order.status === "CANCELLED")).toBe(true);
    expect(f.broker.place).toHaveBeenCalledTimes(2);
  });
  it("활성 미체결 중 계좌 동기화 오류가 나도 다음 틱에서 잔량을 취소하고 재매수하지 않는다", async () => {
    const f = fixture(); await active(f); await f.service.tick();
    f.broker.holdings.mockRejectedValueOnce(new Error("잔고 일시 오류"));
    await expect(f.service.refresh()).rejects.toThrow();
    expect(f.service.snapshot().deployment?.status).toBe("ERROR");
    await f.service.tick();
    expect(f.broker.cancel).toHaveBeenCalledTimes(1);
    expect(f.service.snapshot().orders[0]?.status).toBe("CANCELLED");
    expect(f.broker.place).toHaveBeenCalledTimes(1);
  });
  it("종결 체결의 후속 수수료를 한 번 반영하고 동일 수량의 체결 금액 변경을 거부한다", async () => {
    const f = fixture(); await active(f); await f.service.tick();
    const order = f.getRemote()[0]!;
    f.setRemote([{ ...order, filledQuantity: 10, averageFillPrice: 1000, commission: 0, status: "FILLED" }]);
    f.setHoldings([holding(10)]); await f.service.refresh();
    expect(f.service.snapshot().performance?.realizedPnl).toBe(0);
    f.setRemote(f.getRemote().map(o => ({ ...o, commission: 10 })));
    f.advance(300_001); await f.service.refresh();
    expect(f.service.snapshot().performance?.realizedPnl).toBe(-10);
    f.advance(300_001); await f.service.refresh();
    expect(f.service.snapshot().performance?.realizedPnl).toBe(-10);
    f.setRemote(f.getRemote().map(o => ({ ...o, averageFillPrice: 1100 })));
    f.advance(300_001);
    await expect(f.service.refresh()).rejects.toThrow();
    expect(f.service.snapshot().performance?.realizedPnl).toBe(-10);
    expect(f.service.snapshot().orders[0]?.averageFillPrice).toBe(1000);
  });
  it("전송 직전 비활성화는 네트워크 전송을 막고 중지 완료한다", async () => {
    const f = fixture(); await active(f);
    let release!: () => void; let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let networkCalls = 0;
    f.broker.place.mockImplementationOnce(async (_account, _order, beforeSend) => { entered(); await waiting; beforeSend?.(); networkCalls++; return { orderId: "unexpected" }; });
    const tick = f.service.tick(); await started;
    const stopping = f.service.deactivate(f.service.snapshot().revision, "user");
    expect(stopping.deployment?.status).toBe("STOPPING");
    release(); await tick; await f.service.tick();
    expect(networkCalls).toBe(0);
    expect(f.service.snapshot().deployment?.status).toBe("INACTIVE");
    expect(f.service.snapshot().orders[0]?.status).toBe("REJECTED");
  });

  it("개장 직후 체결 시세가 오래됐거나 동시호가면 중지 없이 실행 창 안에서 재조회해 주문한다", async () => {
    const f = fixture(true);
    await f.service.tick();
    await f.service.register({ ...setup, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    const orderbook = vi.fn(async (symbol: string) => ({
      symbol,
      timestampMs: f.now() - 1_000,
      asks: [{ price: 1_000, volume: 100 }],
      bids: [{ price: 1_000, volume: 100 }], // 동시호가 교차 상태
    }));
    const paperBroker = createPaperTradingBroker({
      database: f.database,
      marketData: { quotes: f.broker.quotes, orderbook, dailyCandles: f.broker.dailyCandles },
      now: f.now,
    });
    const service = new TradingService({ database: f.database, broker: paperBroker, artifacts: f.artifacts, engine: f.engine, notify: f.notify, now: f.now });
    cleanup.unshift(() => service.close());
    await f.service.close();

    vi.mocked(f.engine.evaluate).mockClear();
    vi.mocked(f.engine.evaluate).mockResolvedValue({ checkpoint: "open-wait", barTsMs: 2, orders: [{ symbol: "003490", side: "BUY", quantity: 10 }] });
    f.broker.quotes.mockImplementation(async (symbols) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: f.now() - 13 * 3_600_000 })));

    await service.tick();
    expect(service.snapshot().deployment).toMatchObject({
      status: "ACTIVE",
      lastError: null,
      lastDecisionAtMs: 1,
      activity: expect.stringContaining("최신 시세 대기 중 · 003490"),
    });
    expect(f.notify).not.toHaveBeenCalled();
    expect(service.snapshot().orders).toEqual([]);
    expect(f.engine.evaluate).toHaveBeenCalledTimes(1);

    // 5초 뒤 첫 체결이 들어오면 전략 재평가 없이 즉시 주문한다.
    f.advance(5_000);
    f.broker.quotes.mockImplementation(async (symbols) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: f.now() })));
    await service.tick();
    const after = await service.refresh();
    expect(f.engine.evaluate).toHaveBeenCalledTimes(1);
    expect(after.deployment).toMatchObject({ status: "ACTIVE", lastError: null, lastDecisionAtMs: 2 });
    expect(after.orders).toMatchObject([{ symbol: "003490", side: "BUY", quantity: 10, filledQuantity: 10, status: "FILLED" }]);
    expect(after.events.some(e => e.message.includes("최신 시세 확인 완료"))).toBe(true);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("장중 체결이 30초 넘게 비어도 정상 양방향 최신 호가가 있으면 호가 보조로 주문한다", async () => {
    const f = fixture(true);
    await f.service.tick();
    await f.service.register({ ...setup, maxSlippageBps: 50, paperCommissionProfileId: "zero-cost", paperSlippageProfileId: "zero-slippage" }, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    const orderbook = vi.fn(async (symbol: string) => ({
      symbol,
      timestampMs: f.now() - 2_000,
      asks: [{ price: 1_010, volume: 100 }],
      bids: [{ price: 990, volume: 100 }],
    }));
    const paperBroker = createPaperTradingBroker({
      database: f.database,
      marketData: { quotes: f.broker.quotes, orderbook, dailyCandles: f.broker.dailyCandles },
      now: f.now,
    });
    const service = new TradingService({ database: f.database, broker: paperBroker, artifacts: f.artifacts, engine: f.engine, notify: f.notify, now: f.now });
    cleanup.unshift(() => service.close());
    await f.service.close();

    vi.mocked(f.engine.evaluate).mockResolvedValueOnce({ checkpoint: "ob-fallback", barTsMs: 2, orders: [{ symbol: "003490", side: "BUY", quantity: 10 }] });
    f.broker.quotes.mockImplementation(async (symbols) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: f.now() - 75_000 })));

    await service.tick();
    const after = await service.refresh();
    expect(after.deployment).toMatchObject({ status: "ACTIVE", lastError: null, lastDecisionAtMs: 2 });
    expect(after.orders).toMatchObject([{ symbol: "003490", side: "BUY", quantity: 10, averageFillPrice: 1_000, filledQuantity: 10, status: "FILLED" }]);
    expect(after.events.some(e => e.message.includes("호가 보조"))).toBe(true);
    expect(orderbook).toHaveBeenCalledWith("003490");
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("시세 대기 중 09:00~09:10 실행 창이 종료되면 소급 주문 없이 중지·알림하고, 대기 중 OFF하면 오류 없이 종료한다", async () => {
    const f = fixture(true);
    await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    f.broker.quotes.mockImplementation(async (symbols) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: f.now() - 60_000 })));

    await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("ACTIVE");
    expect(f.notify).not.toHaveBeenCalled();

    // 실행 창 종료 시 중지 및 알림
    f.setCanTrade(false);
    await f.service.tick();
    expect(f.service.snapshot().deployment).toMatchObject({
      status: "INACTIVE",
      lastError: expect.stringContaining("09:00~09:10"),
    });
    expect(f.service.snapshot().deployment?.lastError).toContain("005930");
    expect(f.service.snapshot().orders).toEqual([]);
    expect(f.notify).toHaveBeenCalledTimes(1);

    // 다시 활성화해 대기 진입 후 사용자가 OFF하면 창이 닫혀도 오류·알림이 없다.
    f.setCanTrade(true);
    await f.service.activate(f.service.snapshot().revision, "user");
    await f.service.tick();
    expect(f.service.snapshot().deployment?.status).toBe("ACTIVE");
    f.service.deactivate(f.service.snapshot().revision, "user");
    f.setCanTrade(false);
    await f.service.tick();
    expect(f.service.snapshot().deployment).toMatchObject({ status: "INACTIVE", lastError: null });
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it("시세 시각이 서버보다 5초 초과 앞선 경우 대기하지 않고 즉시 중지·알림한다", async () => {
    const f = fixture(true);
    await f.service.tick();
    await f.service.register(setup, f.service.snapshot().revision, "user");
    await f.service.activate(f.service.snapshot().revision, "user");
    f.broker.quotes.mockImplementation(async (symbols) => symbols.map(symbol => ({ symbol, price: 1_000, timestampMs: f.now() + 10_000 })));

    await f.service.tick();
    expect(f.service.snapshot().deployment).toMatchObject({
      status: "INACTIVE",
      lastError: expect.stringContaining("서버보다"),
    });
    expect(f.service.snapshot().orders).toEqual([]);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it("스냅샷은 최근 10건 미리보기와 전체 건수를 반환하고, 이벤트 조회는 커서·심각도 필터·슬롯 격리와 복합 인덱스를 만족한다", async () => {
    const f = fixture(true);
    await f.service.register(setup, f.service.snapshot().revision, "user");
    const paperDepId = f.service.snapshot().deployment!.id;

    // 기존 등록 이벤트 1건(INFO) 외에 다양한 심각도의 이벤트를 추가한다.
    const insertEvent = f.database.sqlite.prepare(
      "INSERT INTO trading_events(account_slot, deployment_id, actor, severity, message, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const severities = ["INFO", "WARNING", "ERROR"] as const;
    for (let i = 1; i <= 24; i += 1) {
      const severity = severities[i % 3]!;
      insertEvent.run(1, paperDepId, "system", severity, `paper-event-${i}`, 1_800_000_000_000 + i * 1_000);
    }

    // 실매매 배포 이벤트와 다른 슬롯 이벤트는 모의투자 조회·집계에서 제외되어야 한다.
    f.database.sqlite
      .prepare(
        "INSERT INTO trading_deployments(id, slot, account_slot, mode, setup_json, name, version, status, created_at_ms, updated_at_ms, activity, return_base) VALUES (?, NULL, 1, 'LIVE', '{}', 'live', '1', 'INACTIVE', 1, 1, '', 1000000)",
      )
      .run("live-dep-id");
    insertEvent.run(1, "live-dep-id", "system", "ERROR", "live-only-event", 1_800_000_999_000);
    insertEvent.run(2, paperDepId, "system", "ERROR", "other-slot-event", 1_800_000_999_500);

    // 1. 스냅샷 미리보기 상한(10건)과 심각도별 전체 건수 검증
    const snap = f.service.snapshot();
    expect(snap.events).toHaveLength(10);
    expect(snap.events[0]!.message).toBe("paper-event-24");
    expect(snap.events[9]!.message).toBe("paper-event-15");
    // 등록 시 1건(INFO) + 루프 24건(각 8건씩) = 총 25건 (INFO 9, WARNING 8, ERROR 8)
    expect(snap.eventCounts).toEqual({ total: 25, info: 9, warning: 8, error: 8 });

    // 2. 커서 기반 전체 순회: 중복·누락 없이 최신순 25건
    const walked: number[] = [];
    let cursor: number | undefined;
    let pageCount = 0;
    while (true) {
      const page = f.service.events({ cursor, limit: 8 });
      pageCount += 1;
      expect(page.counts).toEqual({ total: 25, info: 9, warning: 8, error: 8 });
      walked.push(...page.events.map(e => e.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).toBe(page.events[page.events.length - 1]!.id);
      cursor = page.nextCursor!;
    }
    expect(pageCount).toBe(4);
    expect(walked).toHaveLength(25);
    expect(new Set(walked).size).toBe(25);
    for (let i = 1; i < walked.length; i += 1) {
      expect(walked[i]!).toBeLessThan(walked[i - 1]!);
    }

    // 3. 심각도 필터 검증 (counts는 필터와 무관하게 전체 건수 유지)
    const errorsOnly = f.service.events({ severities: ["ERROR"], limit: 50 });
    expect(errorsOnly.events).toHaveLength(8);
    expect(errorsOnly.events.every(e => e.severity === "ERROR")).toBe(true);
    expect(errorsOnly.hasMore).toBe(false);
    expect(errorsOnly.counts).toEqual({ total: 25, info: 9, warning: 8, error: 8 });

    const warnAndErr = f.service.events({ severities: ["WARNING", "ERROR"], limit: 10 });
    expect(warnAndErr.events).toHaveLength(10);
    expect(warnAndErr.hasMore).toBe(true);
    expect(warnAndErr.events.every(e => e.severity === "WARNING" || e.severity === "ERROR")).toBe(true);

    // 4. 마이그레이션 0041 복합 인덱스 존재 확인
    const indexNames = (f.database.sqlite.prepare("PRAGMA index_list('trading_events')").all() as Array<{ name: string }>).map(r => r.name);
    expect(indexNames).toEqual(expect.arrayContaining(["trading_events_slot_id", "trading_events_slot_severity_id"]));
  });
});
