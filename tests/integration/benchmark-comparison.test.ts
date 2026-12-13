import { and, eq } from "drizzle-orm";
import { describe, expect } from "vitest";
import { authenticatedTest as it } from "../helpers/test-fixtures.js";
import { createTestAdmin } from "../helpers/test-app.js";
import { backtestJobs } from "../../src/runtime/shared/db/operations-schema.js";
import { benchmarkDailyValues } from "../../src/runtime/shared/db/data-schema.js";
import { backtestMetrics } from "../../src/server/shared/db/backtest-result-schema.js";
import {
  backtestBenchmarkSelections,
  cryptoBenchmarkSelections,
  intradayBenchmarkSelections,
} from "../../src/server/shared/db/backtest-benchmark-schema.js";
import { intradayRuns } from "../../src/server/shared/db/intraday-schema.js";
import { cryptoRuns } from "../../src/server/shared/db/crypto-schema.js";

const period = { from: "2026-01-05", to: "2026-01-07" };

describe("결과 화면의 벤치마크 비교", () => {
  // 기존 pin 비교 테스트는 선택 저장·현재 데이터 재조회·원본 불변성을 확인하지 못했다.
  it("옛 결과는 미선택으로 열고 ID만 저장해 현재 가격으로 비교하며 원본을 보존한다", async ({ ctx, cookie }) => {
    const db = ctx.container.database.db;
    const legacy = { id: "legacy", strategyId: "range-breakout", status: "COMPLETED", requestJson: JSON.stringify({ period, benchmarkId: "KOSPI" }), universeRuleJson: "{}", universeScheduleJson: "[]", createdAtMs: 1 };
    db.insert(backtestJobs).values(legacy).run();
    db.insert(backtestMetrics).values({ jobId: legacy.id, totalReturnPct: 25, maxDrawdownPct: -5, tradeCount: 1, metricsJson: JSON.stringify({ totalReturnPct: 25 }) }).run();
    for (const [benchmarkId, closes] of [["KOSPI", [100, 80, 110]], ["SP500", [100, 120, 108]]] as const) {
      db.insert(benchmarkDailyValues).values(closes.map((close, i) => ({ benchmarkId, date: `2026-01-0${5 + i}`, close, syncedAtMs: 1 }))).run();
    }
    const get = () => ctx.app.inject({ method: "GET", url: "/api/v1/backtests/legacy/benchmarks", cookies: { session: cookie } });
    const save = (benchmarkIds: string[]) => ctx.app.inject({ method: "PATCH", url: "/api/v1/backtests/legacy/benchmarks", cookies: { session: cookie }, payload: { benchmarkIds } });
    expect((await get()).json()).toMatchObject({ benchmarkIds: [], comparisons: [] });
    expect((await save(["KOSPI", "SP500", "KOSDAQ"])).statusCode).toBe(200);
    const result = (await get()).json();
    expect(result.benchmarkIds).toEqual(["KOSPI", "SP500", "KOSDAQ"]);
    const [kospi, sp500, kosdaq] = result.comparisons;
    expect(kospi.totalReturnPct).toBeCloseTo(10);
    expect(kospi.maxDrawdownPct).toBeCloseTo(-20);
    expect(kospi.excessReturnPct).toBeCloseTo(15);
    expect(kospi.points[0]).toEqual({ tsMs: Date.parse("2026-01-05T00:00:00Z"), value: 0 });
    expect(kospi.points[1].value).toBeCloseTo(-20);
    expect(sp500.totalReturnPct).toBeCloseTo(8);
    expect(sp500.maxDrawdownPct).toBeCloseTo(-10);
    expect(kosdaq).toMatchObject({ available: false, totalReturnPct: null, points: [] });
    expect(db.select().from(backtestBenchmarkSelections).all()).toEqual([{ userId: expect.any(String), jobId: "legacy", benchmarkIdsJson: '["KOSPI","SP500","KOSDAQ"]' }]);
    const exported = (await ctx.app.inject({ method: "GET", url: "/api/v1/backtests/legacy/export", cookies: { session: cookie } })).json();
    expect(exported.benchmarkIds).toEqual(["KOSPI", "SP500", "KOSDAQ"]);
    expect(exported).not.toHaveProperty("benchmark");
    expect(exported.metrics.totalReturnPct).toBe(25);
    db.update(benchmarkDailyValues).set({ close: 115 }).where(and(eq(benchmarkDailyValues.benchmarkId, "KOSPI"), eq(benchmarkDailyValues.date, period.to))).run();
    expect((await get()).json().comparisons[0].totalReturnPct).toBeCloseTo(15);
    expect(db.select().from(backtestJobs).where(eq(backtestJobs.id, "legacy")).get()).toMatchObject(legacy);
    await save([]);
    expect((await get()).json()).toMatchObject({ benchmarkIds: [], comparisons: [] });
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/backtests/legacy", cookies: { session: cookie } })).json().metrics.totalReturnPct).toBe(25);
  });

  // 인증만 확인하던 기존 결과 API 테스트는 새 개인 보기 설정의 교차 사용자 덮어쓰기를 다루지 않는다.
  it("개인별 선택을 분리하고 완료 상태·입력 범위를 검사하며 결과 삭제 시 설정도 정리한다", async ({ ctx, cookie }) => {
    const db = ctx.container.database.db;
    for (const id of ["done", "pending"]) db.insert(backtestJobs).values({ id, strategyId: "test", status: id === "done" ? "COMPLETED" : "FAILED", requestJson: JSON.stringify({ period }), universeRuleJson: "{}", universeScheduleJson: "[]", createdAtMs: 1 }).run();
    const url = "/api/v1/backtests/done/benchmarks";
    expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "PATCH", url, payload: { benchmarkIds: [] } })).statusCode).toBe(401);
    for (const [id, status] of [["missing", 404], ["pending", 409]] as const) {
      for (const method of ["GET", "PATCH"] as const) expect((await ctx.app.inject({ method, url: `/api/v1/backtests/${id}/benchmarks`, cookies: { session: cookie }, ...(method === "PATCH" ? { payload: { benchmarkIds: [] } } : {}) })).statusCode).toBe(status);
    }
    for (const payload of [{ benchmarkIds: ["bad"] }, { benchmarkIds: ["KOSPI", "KOSPI"] }, { benchmarkIds: [], userId: "someone" }]) expect((await ctx.app.inject({ method: "PATCH", url, cookies: { session: cookie }, payload })).statusCode).toBe(400);
    await ctx.app.inject({ method: "PATCH", url, cookies: { session: cookie }, payload: { benchmarkIds: ["KOSPI"] } });
    const other = await createTestAdmin(ctx.container, { username: "second" });
    const login = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: other.username, password: other.password } });
    const otherCookie = login.cookies.find((item) => item.name === "session")!.value;
    expect((await ctx.app.inject({ method: "GET", url, cookies: { session: otherCookie } })).json().benchmarkIds).toEqual([]);
    await ctx.app.inject({ method: "PATCH", url, cookies: { session: otherCookie }, payload: { benchmarkIds: ["SP500"] } });
    expect((await ctx.app.inject({ method: "GET", url, cookies: { session: cookie } })).json().benchmarkIds).toEqual(["KOSPI"]);
    db.delete(backtestJobs).where(eq(backtestJobs.id, "done")).run();
    expect(db.select().from(backtestBenchmarkSelections).all()).toEqual([]);
  });

  it("분봉 및 코인 백테스트에서도 BTC·ETH 포함 벤치마크 비교·소유권 격리·삭제 연쇄 정리를 수행한다", async ({ ctx, cookie, admin }) => {
    const db = ctx.container.database.db;
    const ownerId = ctx.container.userRepository.findByUsername(admin.username)!.id;
    for (const [benchmarkId, closes] of [
      ["KOSPI", [100, 105, 110]],
      ["BTC", [100_000_000, 90_000_000, 120_000_000]],
      ["ETH", [4_000_000, 4_400_000, 4_200_000]],
    ] as const) {
      db.insert(benchmarkDailyValues).values(
        closes.map((close, i) => ({ benchmarkId, date: `2026-01-0${5 + i}`, close, syncedAtMs: 1 })),
      ).run();
    }

    // 분봉 완료/미완료 실행 준비
    db.insert(intradayRuns).values([
      {
        id: "intraday-done",
        ownerId,
        status: "COMPLETED",
        requestJson: JSON.stringify({ mode: "intraday", strategyId: "intraday-ema", symbol: "005930", period }),
        resultJson: JSON.stringify({ metrics: { returnPct: 18, maxDrawdownPct: -4, dailyMaxDrawdownPct: -2 } }),
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      {
        id: "intraday-running",
        ownerId,
        status: "RUNNING",
        requestJson: JSON.stringify({ mode: "intraday", strategyId: "intraday-ema", symbol: "005930", period }),
        resultJson: null,
        createdAtMs: 2,
        updatedAtMs: 2,
      },
    ]).run();

    // 코인 완료/미완료 실행 준비 (totalReturn은 비율 0.30 = +30%)
    db.insert(cryptoRuns).values([
      {
        id: "crypto-done",
        ownerId,
        strategyId: "crypto-donchian-breakout",
        market: "KRW-BTC",
        timeframe: "15m",
        requestJson: JSON.stringify({ strategyId: "crypto-donchian-breakout", market: "KRW-BTC", timeframe: "15m", startDate: period.from, endDate: period.to }),
        status: "COMPLETED",
        strategyVersion: "1.0.0",
        resultJson: JSON.stringify({ totalReturn: 0.3, maxDrawdown: 0.05 }),
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      {
        id: "crypto-running",
        ownerId,
        strategyId: "crypto-donchian-breakout",
        market: "KRW-BTC",
        timeframe: "15m",
        requestJson: JSON.stringify({ strategyId: "crypto-donchian-breakout", market: "KRW-BTC", timeframe: "15m", startDate: period.from, endDate: period.to }),
        status: "RUNNING",
        strategyVersion: "1.0.0",
        resultJson: null,
        createdAtMs: 2,
        updatedAtMs: 2,
      },
    ]).run();

    // 분봉 벤치마크 비교 검증
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/intraday/runs/intraday-done/benchmarks" })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/intraday/runs/intraday-running/benchmarks", cookies: { session: cookie } })).statusCode).toBe(409);
    expect((await ctx.app.inject({ method: "PATCH", url: "/api/v1/intraday/runs/intraday-done/benchmarks", cookies: { session: cookie }, payload: { benchmarkIds: ["KOSPI", "BTC"] } })).statusCode).toBe(200);
    const intradayRes = (await ctx.app.inject({ method: "GET", url: "/api/v1/intraday/runs/intraday-done/benchmarks", cookies: { session: cookie } })).json();
    expect(intradayRes.benchmarkIds).toEqual(["KOSPI", "BTC"]);
    expect(intradayRes.comparisons[0]).toMatchObject({ benchmarkId: "KOSPI", available: true });
    expect(intradayRes.comparisons[0].totalReturnPct).toBeCloseTo(10);
    expect(intradayRes.comparisons[0].excessReturnPct).toBeCloseTo(8);
    expect(intradayRes.comparisons[1]).toMatchObject({ benchmarkId: "BTC", available: true });
    expect(intradayRes.comparisons[1].totalReturnPct).toBeCloseTo(20);
    expect(intradayRes.comparisons[1].maxDrawdownPct).toBeCloseTo(-10);
    expect(intradayRes.comparisons[1].excessReturnPct).toBeCloseTo(-2);

    // 코인 벤치마크 비교 검증 (totalReturn 0.3 -> 30% 환산)
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/crypto/backtests/crypto-done/benchmarks" })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/crypto/backtests/crypto-running/benchmarks", cookies: { session: cookie } })).statusCode).toBe(409);
    expect((await ctx.app.inject({ method: "PATCH", url: "/api/v1/crypto/backtests/crypto-done/benchmarks", cookies: { session: cookie }, payload: { benchmarkIds: ["BTC", "ETH"] } })).statusCode).toBe(200);
    const cryptoRes = (await ctx.app.inject({ method: "GET", url: "/api/v1/crypto/backtests/crypto-done/benchmarks", cookies: { session: cookie } })).json();
    expect(cryptoRes.benchmarkIds).toEqual(["BTC", "ETH"]);
    expect(cryptoRes.comparisons[0].totalReturnPct).toBeCloseTo(20);
    expect(cryptoRes.comparisons[0].excessReturnPct).toBeCloseTo(10);
    expect(cryptoRes.comparisons[1].totalReturnPct).toBeCloseTo(5);
    expect(cryptoRes.comparisons[1].excessReturnPct).toBeCloseTo(25);

    // 다른 사용자는 타인의 분봉·코인 실행 벤치마크에 접근할 수 없다(404).
    const other = await createTestAdmin(ctx.container, { username: "other-owner" });
    const login = await ctx.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: other.username, password: other.password } });
    const otherCookie = login.cookies.find((item) => item.name === "session")!.value;
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/intraday/runs/intraday-done/benchmarks", cookies: { session: otherCookie } })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: "GET", url: "/api/v1/crypto/backtests/crypto-done/benchmarks", cookies: { session: otherCookie } })).statusCode).toBe(404);

    // 실행 삭제 시 선택 테이블도 외래키 연쇄 삭제된다.
    db.delete(intradayRuns).where(eq(intradayRuns.id, "intraday-done")).run();
    db.delete(cryptoRuns).where(eq(cryptoRuns.id, "crypto-done")).run();
    expect(db.select().from(intradayBenchmarkSelections).all()).toEqual([]);
    expect(db.select().from(cryptoBenchmarkSelections).all()).toEqual([]);
  });

  // 기존 비교 테스트는 3일 구간만 검사해 1,000일 초과 시 지수별 독립 LTTB로 날짜가 어긋나는 결함을 놓쳤다.
  it("1,000일 초과 구간에서도 벤치마크별 독립 다운샘플링 없이 전체 일봉 날짜를 보존한다", async ({ ctx, cookie }) => {
    const db = ctx.container.database.db;
    const totalDays = 1_005;
    const startMs = Date.parse("2023-01-01T00:00:00Z");
    const dayMs = 86_400_000;
    const dates = Array.from({ length: totalDays }, (_, i) =>
      new Date(startMs + i * dayMs).toISOString().slice(0, 10),
    );
    const longPeriod = { from: dates[0]!, to: dates.at(-1)! };
    db.insert(backtestJobs).values({
      id: "long-period",
      strategyId: "range-breakout",
      status: "COMPLETED",
      requestJson: JSON.stringify({ period: longPeriod }),
      universeRuleJson: "{}",
      universeScheduleJson: "[]",
      createdAtMs: 1,
    }).run();
    db.insert(backtestMetrics).values({
      jobId: "long-period",
      totalReturnPct: 50,
      maxDrawdownPct: -10,
      tradeCount: 10,
      metricsJson: JSON.stringify({ totalReturnPct: 50 }),
    }).run();
    db.insert(benchmarkDailyValues).values(
      dates.flatMap((date, i) => [
        { benchmarkId: "BTC", date, close: 100 + Math.sin(i / 5) * 10 + i * 0.1, syncedAtMs: 1 },
        { benchmarkId: "ETH", date, close: 100 + Math.cos(i / 7) * 20 + i * 0.05, syncedAtMs: 1 },
      ]),
    ).run();

    expect(
      (
        await ctx.app.inject({
          method: "PATCH",
          url: "/api/v1/backtests/long-period/benchmarks",
          cookies: { session: cookie },
          payload: { benchmarkIds: ["BTC", "ETH"] },
        })
      ).statusCode,
    ).toBe(200);

    const res = (
      await ctx.app.inject({
        method: "GET",
        url: "/api/v1/backtests/long-period/benchmarks",
        cookies: { session: cookie },
      })
    ).json();
    const [btc, eth] = res.comparisons;
    expect(btc.points).toHaveLength(totalDays);
    expect(eth.points).toHaveLength(totalDays);
    expect(btc.points.map((p: { tsMs: number }) => p.tsMs)).toEqual(
      eth.points.map((p: { tsMs: number }) => p.tsMs),
    );
  });
});
