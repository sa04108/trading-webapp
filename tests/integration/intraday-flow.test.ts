import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import {
  IntradayService,
  type IntradaySource,
  type IntradayTerminalEvent,
} from "../../src/server/modules/intraday/application/intraday-service.js";
import { ParquetIntradayStore } from "../../src/server/modules/intraday/infrastructure/parquet-intraday-store.js";
import { TossIntradaySource } from "../../src/server/modules/intraday/infrastructure/toss-intraday-source.js";
import { createTossClient } from "../../src/server/modules/broker/infrastructure/toss/toss-client.js";
import { registerIntradayRoutes } from "../../src/server/modules/intraday/presentation/intraday-routes.js";
import { intradayCollections } from "../../src/server/shared/db/intraday-schema.js";
import type { IntradayBar } from "../../src/shared/schemas/intraday.js";

const date = "2026-11-12";
const now = Date.parse("2026-11-14T12:00:00+09:00");
const bars: IntradayBar[] = Array.from({ length: 380 }, (_, i) => {
  const endMs = Date.parse(`${date}T09:00:00+09:00`) + (i + 1) * 60_000;
  return { endMs, open: 1000, high: 1010, low: 995, close: 1005, volume: 1000 };
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(
  fetch: IntradaySource["fetch"] = async (_s, _f, _t, options) => {
    options?.onProgress?.({
      pages: 2,
      fetchedBars: bars.length,
      oldestEndMs: bars[0]!.endMs,
    });
    return bars;
  },
  options: {
    now?: number | (() => number);
    classify?: (date: string) => { state: string };
    closedDates?: string[];
    onRecoveryFailure?: () => void;
    onTerminal?: (event: IntradayTerminalEvent) => void;
    validateSymbol?: (symbol: string) => Promise<{ listDate: string; isinCode: string }>;
  } = {},
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intraday-flow-"));
  const database = openDatabase(":memory:");
  const store = new ParquetIntradayStore(dir);
  const services: IntradayService[] = [];
  const terminalEvents: IntradayTerminalEvent[] = [];
  const makeService = (sourceFetch: IntradaySource["fetch"]) => {
    const instance = new IntradayService({
      db: database.db,
      store,
      source: { fetch: sourceFetch },
      onRecoveryFailure: options.onRecoveryFailure,
      onTerminal: (event) => {
        terminalEvents.push(event);
        options.onTerminal?.(event);
      },
      validateSymbol: options.validateSymbol,
      now: () => (typeof options.now === "function" ? options.now() : (options.now ?? now)),
      calendar: {
        classify: (d) =>
          options.classify?.(d) ?? {
            state: options.closedDates?.includes(d) ? "CLOSED" : "OPEN",
          },
      },
      search: async () => [{ symbol: "005930", name: "삼성전자" }],
    });
    services.push(instance);
    return instance;
  };
  const service = makeService(fetch);
  const app = Fastify();
  registerIntradayRoutes(app, service, async (req, reply) => {
    if (!req.headers.authorization) {
      await reply.code(401).send({ error: "인증 필요" });
      return;
    }
    req.authUser = { id: req.headers.authorization, username: "tester" };
  });
  cleanups.push(async () => {
    for (const instance of services) await instance.close();
    await app.close();
    database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { app, service, database, store, makeService, terminalEvents };
}

const headers = { authorization: "owner" };

function rateLimitedSource() {
  let clock = now;
  let release!: () => void;
  let waiting!: () => void;
  const entered = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    if (String(input).endsWith("/oauth2/token")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    if (fetchImpl.mock.calls.filter(([url]) => String(url).includes("/candles?")).length === 1) {
      return Response.json(
        { error: { code: "rate-limit-exceeded" } },
        { status: 429, headers: { "Retry-After": "1" } },
      );
    }
    return Response.json({ result: { candles: [], nextBefore: null } });
  });
  const client = createTossClient(
    { baseUrl: "https://toss.test", clientId: "client", clientSecret: "secret" },
    pino({ enabled: false }),
    {
      fetchImpl,
      now: () => clock,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          release = () => {
            clock += ms;
            resolve();
          };
          waiting();
        }),
    },
  );
  cleanups.unshift(async () => {
    client.close();
  });
  const source = new TossIntradaySource(client, () => now);
  return { fetch: source.fetch.bind(source), fetchImpl, entered, release: () => release(), client };
}

describe("분봉 시세 수집·차트 집계·복구", () => {
  it("마이그레이션 후 분봉 백테스트 테이블은 제거되고 시세 수집 테이블은 유지된다", async () => {
    const { database } = await fixture();
    const tables = (
      database.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(tables).toContain("intraday_collections");
    for (const removed of [
      "intraday_runs",
      "intraday_validations",
      "intraday_validation_trials",
      "intraday_benchmark_selections",
    ]) {
      expect(tables).not.toContain(removed);
    }
  });

  // 과거 2,000봉 제한으로 1년 보관 자료를 앞부분부터 탐색할 수 없던 회귀를 보호한다.
  it("시세 API는 저장된 전체 기간과 확장 주기를 반환한다", async () => {
    const { app, store } = await fixture();
    const first = Date.parse("2026-11-02T09:00:00+09:00");
    const storedBars = Array.from({ length: 6 }, (_, day) =>
      bars.map((b, minute) => ({ ...b, endMs: first + day * 86_400_000 + (minute + 1) * 60_000 })),
    ).flat();
    await store.merge("005930", storedBars, now);
    const get = (timeframe: string) =>
      app.inject({
        method: "GET",
        url: `/intraday/chart?symbol=005930&from=2026-11-02&to=2026-11-07&timeframe=${timeframe}`,
        headers,
      });
    const raw = (await get("1m")).json();
    expect(raw.bars).toHaveLength(2280);
    expect(raw.truncated).toBe(false);
    for (const [tf, count] of [
      ["10m", 228],
      ["30m", 78],
      ["1h", 42],
      ["1d", 6],
      ["1w", 1],
      ["1mo", 1],
    ] as const) {
      const response = await get(tf);
      expect(response.statusCode).toBe(200);
      expect(response.json().bars).toHaveLength(count);
    }
  });

  // 반복 조회 재사용과 정정·기간·주기 변경 및 반환값 변이에 대한 격리를 확인한다.
  it("시세 집계를 재사용하고 데이터와 조회 조건이 바뀌면 다시 계산한다", async () => {
    let current = now;
    const classify = vi.fn(() => ({ state: "OPEN" }));
    const { service, store } = await fixture(undefined, { now: () => current, classify });
    await store.merge("005930", bars, now);
    const period = { from: date, to: date };
    const first = await service.chart("005930", period, "5m");
    const original = structuredClone(first);
    first.bars[0]!.close = -1;
    current += 1_000;
    expect(await service.chart("005930", period, "5m")).toEqual(original);
    expect(classify).toHaveBeenCalledTimes(1);
    expect((await service.chart("005930", period, "1m")).bars).toHaveLength(380);
    expect(classify).toHaveBeenCalledTimes(2);
    await service.chart("005930", { from: "2026-11-11", to: date }, "5m");
    expect(classify).toHaveBeenCalledTimes(4);
    await store.merge("005930", [{ ...bars[0]!, close: 999, low: 999 }], now);
    const corrected = await service.chart("005930", period, "1m");
    expect(corrected.revision).not.toBe(original.revision);
    expect(corrected.bars[0]!.close).toBe(999);
    expect(classify).toHaveBeenCalledTimes(5);
  });

  // 저장 버전이 그대로여도 1년 이전 과거 봉은 유지되고 확정된 최신 봉 경계는 시간에 맞춰 확장된다.
  it("시간이 지나면 과거 봉을 유지한 채 확정된 최신 조회 경계의 봉을 갱신한다", async () => {
    let current = Date.parse("2026-11-14T09:03:00+09:00");
    const old = current - 365 * 86_400_000;
    const ends = [old, old + 60_000, current - 60_000, current];
    const { service, store } = await fixture(undefined, { now: () => current });
    await store.merge(
      "005930",
      ends.map((endMs) => ({ ...bars[0]!, endMs })),
      current,
    );
    const period = { from: "2025-11-14", to: "2026-11-14" };
    const first = await service.chart("005930", period, "1m");
    expect(first.bars.map((bar) => bar.endMs)).toEqual(ends.slice(0, 3));
    current += 60_000;
    const second = await service.chart("005930", period, "1m");
    expect(second.revision).toBe(first.revision);
    expect(second.bars.map((bar) => bar.endMs)).toEqual(ends);
  });

  // 시간 경과에 따라 현재 거래일의 누락 구간은 같은 저장 버전에서도 확장된다.
  it("저장 버전이 같아도 경과한 시간에 맞춰 누락 구간을 갱신한다", async () => {
    const today = "2026-11-14";
    let current = Date.parse(`${today}T09:03:00+09:00`);
    const { service } = await fixture(undefined, { now: () => current });
    const period = { from: today, to: today };
    const first = await service.chart("005930", period, "1m");
    current += 3 * 60_000;
    const second = await service.chart("005930", period, "1m");
    expect(second.revision).toBe(first.revision);
    expect(second.gaps[0]!.missingMinutes).toBeGreaterThan(first.gaps[0]!.missingMinutes);
    second.gaps[0]!.missingMinutes = -1;
    expect((await service.chart("005930", period, "1m")).gaps[0]!.missingMinutes).toBeGreaterThan(0);
  });

  // 기존 수집 흐름 검사는 저장된 분봉 재사용과 날짜별 요청 범위를 검증하지 않는다.
  it("완전한 날짜와 휴장일을 건너뛰고 누락 날짜별로 수집한 뒤 반복 수집을 생략한다", async () => {
    const dayBars = (day: string) =>
      bars.map((bar) => ({
        ...bar,
        endMs: bar.endMs + (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)),
      }));
    const fetch = vi.fn<IntradaySource["fetch"]>(async (_symbol, from, _to, options) => {
      const day = new Date(from + 9 * 3_600_000).toISOString().slice(0, 10);
      const result = dayBars(day);
      options?.onProgress?.({ pages: 2, fetchedBars: result.length, oldestEndMs: result[0]!.endMs });
      return result;
    });
    const { service, store } = await fixture(fetch, { closedDates: ["2026-11-11"] });
    await store.merge("005930", dayBars("2026-11-10"), now);
    const period = { from: "2026-11-09", to: date };
    const first = service.collect("owner", { symbol: "005930", period });
    await vi.waitFor(() => expect(service.getCollection("owner", first.id).status).toBe("COMPLETED"));
    expect(fetch.mock.calls.map(([, from, to]) => [from, to])).toEqual(
      ["2026-11-09", date].map((day) => [
        Date.parse(`${day}T00:00:00+09:00`),
        Date.parse(`${day}T23:59:59.999+09:00`),
      ]),
    );
    expect(service.getCollection("owner", first.id)).toMatchObject({ pages: 4, fetchedBars: 760 });
    const second = service.collect("owner", { symbol: "005930", period });
    await vi.waitFor(() => expect(service.getCollection("owner", second.id).status).toBe("COMPLETED"));
    expect(service.getCollection("owner", second.id)).toMatchObject({ pages: 0, fetchedBars: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("오늘의 미확정 분봉은 누락으로 수집하지 않는다", async () => {
    const today = "2026-11-14";
    const current = Date.parse(`${today}T09:03:00+09:00`);
    const fetch = vi.fn<IntradaySource["fetch"]>();
    const { service, store } = await fixture(fetch, { now: current });
    const available = bars.slice(0, 2).map((bar) => ({ ...bar, endMs: bar.endMs + 2 * 86_400_000 }));
    await store.merge("005930", available, current);
    const collection = service.collect("owner", { symbol: "005930", period: { from: today, to: today } });
    await vi.waitFor(() => expect(service.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(service.getCollection("owner", collection.id)).toMatchObject({ pages: 0, fetchedBars: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("개장 구간이 비어 있으면 재조회 후에도 누락을 표시하고 기존 저장 봉을 보존한다", async () => {
    const day = "2026-01-02";
    const open = Date.parse(`${day}T10:00:00+09:00`);
    const stored = bars.slice(0, 320).map((bar, i) => ({ ...bar, endMs: open + (i + 1) * 60_000 }));
    const fetch = vi.fn<IntradaySource["fetch"]>(async () => []);
    const { service, store } = await fixture(fetch);
    await store.merge("005930", stored, now);
    const period = { from: day, to: day };
    const chart = await service.chart("005930", period, "1h");
    expect(chart.gaps).toEqual([{ fromMs: open - 60 * 60_000, toMs: open, missingMinutes: 60 }]);
    expect(chart.bars).toHaveLength(6);
    expect(chart.bars[0]!.endMs).toBe(Date.parse(`${day}T11:00:00+09:00`));
    const collection = service.collect("owner", { symbol: "005930", period });
    await vi.waitFor(() => expect(service.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(service.getCollection("owner", collection.id)).toMatchObject({
      fetchedBars: 0,
      pages: 0,
      oldestEndMs: null,
      error: null,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect((await service.chart("005930", period, "1m")).bars).toHaveLength(320);
  });

  it("독립 수집은 빈 응답 다음 날짜를 계속 수집한다", async () => {
    const emptyDay = "2026-11-11";
    const fetch = vi.fn<IntradaySource["fetch"]>(async (_symbol, from) =>
      from === Date.parse(`${date}T00:00:00+09:00`) ? bars : [],
    );
    const { service } = await fixture(fetch);
    const collection = service.collect("owner", { symbol: "005930", period: { from: emptyDay, to: date } });
    await vi.waitFor(() => expect(service.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(service.getCollection("owner", collection.id)).toMatchObject({
      fetchedBars: 380,
      oldestEndMs: bars[0]!.endMs,
      error: null,
    });
    expect(fetch.mock.calls.map(([, from]) => from)).toEqual(
      [emptyDay, date].map((day) => Date.parse(`${day}T00:00:00+09:00`)),
    );
  });

  it("알림 전달 오류가 완료된 수집의 상태를 실패로 바꾸지 않는다", async () => {
    const onTerminal = vi.fn(() => {
      throw new Error("notification unavailable");
    });
    const { service } = await fixture(undefined, { onTerminal });
    const collection = service.collect("owner", { symbol: "005930", period: { from: date, to: date } });
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce());
    expect(service.getCollection("owner", collection.id).status).toBe("COMPLETED");
  });

  it("나중 날짜 수집 실패 후 앞서 저장한 날짜를 재요청하지 않는다", async () => {
    let fail = true;
    const fetch = vi.fn<IntradaySource["fetch"]>(async (_symbol, from, _to, options) => {
      const day = new Date(from + 9 * 3_600_000).toISOString().slice(0, 10);
      if (day === date && fail) throw new Error("later day failed");
      const result = bars.map((bar) => ({
        ...bar,
        endMs: bar.endMs + (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)),
      }));
      options?.onProgress?.({ pages: 1, fetchedBars: result.length, oldestEndMs: result[0]!.endMs });
      return result;
    });
    const { service, terminalEvents } = await fixture(fetch, { closedDates: ["2026-11-11"] });
    const period = { from: "2026-11-10", to: date };
    const first = service.collect("owner", { symbol: "005930", period });
    await vi.waitFor(() => expect(service.getCollection("owner", first.id).status).toBe("FAILED"));
    expect(service.getCollection("owner", first.id)).toMatchObject({
      pages: 1,
      fetchedBars: 380,
      error: "later day failed",
    });
    fail = false;
    const retry = service.collect("owner", { symbol: "005930", period });
    await vi.waitFor(() => expect(service.getCollection("owner", retry.id).status).toBe("COMPLETED"));
    expect(fetch.mock.calls.map(([, from]) => from)).toEqual(
      ["2026-11-10", date, date].map((day) => Date.parse(`${day}T00:00:00+09:00`)),
    );
    expect(service.getCollection("owner", retry.id)).toMatchObject({ pages: 1, fetchedBars: 380 });
    expect(terminalEvents.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: first.id, status: "FAILED" },
      { id: retry.id, status: "COMPLETED" },
    ]);
  });

  // 재시작은 중단한 수집의 식별자와 날짜별 영속화를 함께 보호한다.
  it("토스 429 대기 중 수집을 유지하고 재시도 성공 후 완료 알림을 보낸다", async () => {
    const source = rateLimitedSource();
    const { service, terminalEvents } = await fixture(source.fetch);
    const collection = service.collect("owner", { symbol: "005930", period: { from: date, to: date } });
    await source.entered;
    expect(service.getCollection("owner", collection.id)).toMatchObject({ status: "RUNNING", error: null });
    expect(terminalEvents).toEqual([]);
    source.release();
    await vi.waitFor(() => expect(service.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(terminalEvents).toEqual([
      expect.objectContaining({ kind: "collection", id: collection.id, status: "COMPLETED" }),
    ]);
    expect(source.fetchImpl).toHaveBeenCalledTimes(3);
    source.client.close();
  });

  it("토스 429 대기 중 서버가 종료되면 수집을 대기열로 돌리고 재시작 후 복구한다", async () => {
    const source = rateLimitedSource();
    const { service, makeService, terminalEvents } = await fixture(source.fetch);
    const collection = service.collect("owner", { symbol: "005930", period: { from: date, to: date } });
    await source.entered;
    expect(service.getCollection("owner", collection.id)).toMatchObject({ status: "RUNNING", error: null });
    expect(terminalEvents).toEqual([]);
    await service.close();
    expect(service.getCollection("owner", collection.id)).toMatchObject({ status: "QUEUED", error: null });
    expect(terminalEvents).toEqual([]);
    source.client.close();
    const resumed = rateLimitedSource();
    const restarted = makeService(resumed.fetch);
    restarted.recover();
    await resumed.entered;
    resumed.release();
    await vi.waitFor(() => expect(restarted.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(terminalEvents).toEqual([
      expect.objectContaining({ kind: "collection", id: collection.id, status: "COMPLETED" }),
    ]);
    resumed.client.close();
  });

  it("종료 후 수집을 같은 ID로 복구하고 이미 저장한 날짜를 재요청하지 않는다", async () => {
    const firstDay = bars.map((bar) => ({ ...bar, endMs: bar.endMs - 2 * 86_400_000 }));
    const initial = vi.fn<IntradaySource["fetch"]>(async (_symbol, from, _to, options) => {
      if (from === Date.parse("2026-11-10T00:00:00+09:00")) return firstDay;
      return new Promise<IntradayBar[]>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const { service, makeService, terminalEvents } = await fixture(initial, { closedDates: ["2026-11-11"] });
    const collection = service.collect("owner", { symbol: "005930", period: { from: "2026-11-10", to: date } });
    await vi.waitFor(() => expect(initial).toHaveBeenCalledTimes(2));
    await service.close();
    expect(service.getCollection("owner", collection.id)).toMatchObject({ status: "QUEUED", error: null });
    expect(terminalEvents).toEqual([]);
    const resumed = vi.fn<IntradaySource["fetch"]>(async () => bars);
    const restarted = makeService(resumed);
    restarted.recover();
    restarted.recover();
    await vi.waitFor(() => expect(restarted.getCollection("owner", collection.id).status).toBe("COMPLETED"));
    expect(resumed).toHaveBeenCalledOnce();
    expect(terminalEvents).toEqual([
      expect.objectContaining({ kind: "collection", id: collection.id, status: "COMPLETED" }),
    ]);
    expect(resumed.mock.calls[0]!.slice(0, 3)).toEqual([
      "005930",
      Date.parse(`${date}T00:00:00+09:00`),
      Date.parse(`${date}T23:59:59.999+09:00`),
    ]);
  });

  it("사용자가 취소한 수집은 재시작해도 복구하지 않는다", async () => {
    const initial = vi.fn<IntradaySource["fetch"]>(async (_symbol, _from, _to, options) =>
      new Promise<IntradayBar[]>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    );
    const { service, makeService, terminalEvents } = await fixture(initial);
    const collection = service.collect("owner", { symbol: "005930", period: { from: date, to: date } });
    await vi.waitFor(() => expect(initial).toHaveBeenCalledOnce());
    service.cancelCollection("owner", collection.id);
    await service.close();
    const resumed = vi.fn<IntradaySource["fetch"]>(async () => bars);
    const restarted = makeService(resumed);
    restarted.recover();
    expect(restarted.getCollection("owner", collection.id).status).toBe("CANCELLED");
    expect(resumed).not.toHaveBeenCalled();
    expect(terminalEvents).toEqual([]);
  });

  it("잘못 저장된 복구 요청은 실패 처리하고 알림을 보낸다", async () => {
    const notify = vi.fn();
    const { service, database, terminalEvents } = await fixture(undefined, { onRecoveryFailure: notify });
    database.db
      .insert(intradayCollections)
      .values({
        id: "invalid-collection",
        ownerId: "owner",
        symbol: "005930",
        periodJson: "{",
        status: "RUNNING",
        createdAtMs: now,
        updatedAtMs: now,
      })
      .run();
    service.recover();
    expect(service.getCollection("owner", "invalid-collection").status).toBe("FAILED");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(terminalEvents).toEqual([
      expect.objectContaining({ kind: "collection", id: "invalid-collection", status: "FAILED" }),
    ]);
  });

  it("인증과 소유권을 검증하고 수집·차트·현황 API가 동작한다", async () => {
    const { app, service } = await fixture();
    expect((await app.inject({ method: "GET", url: "/intraday/data" })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/intraday/collections",
          headers,
          payload: { symbol: "005930", period: { from: date, to: date } },
        })
      ).statusCode,
    ).toBe(202);
    const overview = await service.overview("owner");
    const collectionId = overview.collections[0]!.id;
    await vi.waitFor(() => expect(service.getCollection("owner", collectionId).status).toBe("COMPLETED"));
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/intraday/collections/${collectionId}`,
          headers: { authorization: "other" },
        })
      ).statusCode,
    ).toBe(404);
    const chart = await service.chart("005930", { from: date, to: date }, "5m");
    expect(chart.bars).toHaveLength(76);
    expect(chart.gaps).toEqual([]);
  });
});
