import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/runtime/shared/db/database.js";
import {
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
} from "../../src/shared/crypto.js";
import { CryptoCandleStore } from "../../src/server/modules/crypto/crypto-candle-store.js";
import { CryptoBacktestService } from "../../src/server/modules/crypto/crypto-backtest-service.js";
import { CryptoPaperService } from "../../src/server/modules/crypto/crypto-paper-service.js";
import { registerCryptoRoutes } from "../../src/server/modules/crypto/routes.js";
import { waitForCondition } from "../helpers/wait-for-condition.js";

const UNIT_15M = CRYPTO_TIMEFRAME_MS["15m"];
const BASE_MS = Date.parse("2026-03-01T00:00:00.000Z");

function buildCandles(prices: number[], startMs: number): CryptoCandle[] {
  return prices.map((price, index) => {
    const s = startMs + index * UNIT_15M;
    return {
      market: "KRW-BTC",
      startMs: s,
      endMs: s + UNIT_15M,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 10,
      turnover: 10 * price,
    };
  });
}

const sampleRequest: CryptoBacktestRequest = {
  mode: "SINGLE",
  strategyId: "crypto-donchian-breakout",
  market: "KRW-BTC",
  timeframe: "15m",
  startDate: "2026-03-01",
  endDate: "2026-03-01",
  initialCash: 10_000_000,
  parameters: {
    breakoutBars: 5,
    exitChannelBars: 3,
    breakoutBps: 10,
    volumeBars: 5,
    volumeMultiplier: 1.0,
    trendEmaBars: 5,
    allocationPct: 80,
    stopLossPct: 5,
    takeProfitPct: 0,
    trailingStopPct: 2,
    cooldownMinutes: 0,
    maxHoldingMinutes: 0,
    dailyLossLimitPct: 4,
    btcRegimeEmaDays: 0,
  },
  execution: {
    feeBps: 5,
    slippageBps: 5,
    maxParticipationPct: 50,
  },
};

describe("코인 백테스트·다중 모의투자 통합 흐름", () => {
  it("월별 캔들 캐시를 재사용하고 격리 워커 백테스트 → 다중 모의계좌 생성·체결·재시작 복구·삭제를 수행한다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-"));
    const dbPath = path.join(dir, "app.sqlite");
    const dataRoot = path.join(dir, "market-data");
    const tempRoot = path.join(dir, "temp");

    const allPrices = [
      100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000,
      105_000, 110_000, 120_000, 117_000, 116_000, 116_000,
    ];
    const candles = buildCandles(allPrices, BASE_MS - 10 * UNIT_15M);
    let now = BASE_MS + 10 * UNIT_15M;
    let fetchCalls = 0;

    const fetcher = async (_market: string, _tf: string, fromMs: number, toMs: number) => {
      fetchCalls++;
      return candles.filter((c) => c.startMs >= fromMs && c.endMs <= toMs);
    };

    let db = openDatabase(dbPath);
    const store = new CryptoCandleStore({ dataRoot, fetcher, now: () => now });
    const backtests = new CryptoBacktestService({
      db: db.sqlite,
      candleStore: store,
      tempRoot,
      now: () => now,
      inlineExecute: false,
    });
    let paper = new CryptoPaperService({
      db: db.sqlite,
      candleStore: store,
      now: () => now,
      // 업비트 체결 시각이 로컬보다 3초 앞서도(+5초 허용치 이내) 정상 평가되어야 한다.
      quotes: async () => new Map([["KRW-BTC", { price: 112_000, atMs: now + 3_000 }]]),
    });

    const app = Fastify();
    registerCryptoRoutes(app, backtests, paper, async (request, reply) => {
      const owner = request.headers["x-test-owner"];
      if (typeof owner !== "string") {
        await reply.code(401).send({ error: "인증이 필요합니다" });
        return;
      }
      request.authUser = { id: owner, username: owner };
    });

    try {
      backtests.start();

      // 1. 백테스트 제출 → 격리 자식 워커 완료 확인
      const submitRes = await app.inject({
        method: "POST",
        url: "/crypto/backtests",
        headers: { "x-test-owner": "user-a" },
        payload: sampleRequest,
      });
      expect(submitRes.statusCode).toBe(202);
      const { id: runId } = submitRes.json() as { id: string };

      const completed = await waitForCondition(
        () => backtests.detail("user-a", runId),
        (row) => row?.status === "COMPLETED" || row?.status === "FAILED",
        { signal: AbortSignal.timeout(20_000), timeoutMs: 15_000, label: "코인 백테스트" },
      );
      expect(completed?.status).toBe("COMPLETED");
      expect(completed?.result?.completedTrades).toBe(1);
      expect(backtests.detail("user-b", runId)).toBeNull();

      // 2. 동일 기간 재실행 시 월별 gzip 캔들 캐시를 재사용해 업비트 fetcher 추가 호출이 0이어야 한다.
      const callsAfterFirst = fetchCalls;
      const submitRes2 = await app.inject({
        method: "POST",
        url: "/crypto/backtests",
        headers: { "x-test-owner": "user-a" },
        payload: sampleRequest,
      });
      const { id: runId2 } = submitRes2.json() as { id: string };
      const completed2 = await waitForCondition(
        () => backtests.detail("user-a", runId2),
        (row) => row?.status === "COMPLETED" || row?.status === "FAILED",
        { signal: AbortSignal.timeout(20_000), timeoutMs: 15_000, label: "캐시 재사용 백테스트" },
      );
      expect(completed2?.status).toBe("COMPLETED");
      expect(fetchCalls).toBe(callsAfterFirst);

      // 2-1. 전략 그룹·정렬·복제·내보내기·일괄 삭제 API 계약 검증
      const groupsRes = await app.inject({
        method: "GET",
        url: "/crypto/backtests/groups",
        headers: { "x-test-owner": "user-a" },
      });
      expect(groupsRes.statusCode).toBe(200);
      expect(groupsRes.json()).toEqual({
        groups: [{ strategyId: "crypto-donchian-breakout", total: 2 }],
      });

      const badSortRes = await app.inject({
        method: "GET",
        url: "/crypto/backtests?sort=cagrPct",
        headers: { "x-test-owner": "user-a" },
      });
      expect(badSortRes.statusCode).toBe(400);

      const sortedRes = await app.inject({
        method: "GET",
        url: "/crypto/backtests?strategyId=crypto-donchian-breakout&sort=returnPct&dir=desc&limit=10&offset=0",
        headers: { "x-test-owner": "user-a" },
      });
      expect(sortedRes.statusCode).toBe(200);
      expect(sortedRes.json().total).toBe(2);
      expect(sortedRes.json().runs).toHaveLength(2);

      const exportRes = await app.inject({
        method: "GET",
        url: `/crypto/backtests/${runId}/export`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(exportRes.headers["content-disposition"]).toContain(`crypto-${runId}.json`);
      expect(exportRes.json().id).toBe(runId);

      const cloneRes = await app.inject({
        method: "POST",
        url: `/crypto/backtests/${runId}/clone`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(cloneRes.statusCode).toBe(202);
      const { id: clonedId } = cloneRes.json() as { id: string };
      const cloned = await waitForCondition(
        () => backtests.detail("user-a", clonedId),
        (row) => row?.status === "COMPLETED" || row?.status === "FAILED",
        { signal: AbortSignal.timeout(20_000), timeoutMs: 15_000, label: "복제 코인 백테스트" },
      );
      expect(cloned?.status).toBe("COMPLETED");

      // 다른 사용자의 일괄 삭제는 404로 거부되고 원본이 유지되어야 한다.
      const forbiddenDel = await app.inject({
        method: "POST",
        url: "/crypto/history/delete",
        headers: { "x-test-owner": "user-b" },
        payload: { ids: [runId2, clonedId] },
      });
      expect(forbiddenDel.statusCode).toBe(404);
      expect(backtests.detail("user-a", clonedId)).not.toBeNull();

      // 소유자의 일괄 삭제는 선택한 두 기록을 한 번에 제거한다.
      const batchDel = await app.inject({
        method: "POST",
        url: "/crypto/history/delete",
        headers: { "x-test-owner": "user-a" },
        payload: { ids: [runId2, clonedId] },
      });
      expect(batchDel.statusCode).toBe(204);
      expect(backtests.detail("user-a", runId2)).toBeNull();
      expect(backtests.detail("user-a", clonedId)).toBeNull();
      expect(backtests.detail("user-a", runId)).not.toBeNull();

      // 전략 전체 선택 목록 집계 및 제외 삭제는 해당 전략의 제외하지 않은 종료 기록만 삭제한다.
      const cloneForAllRes = await app.inject({
        method: "POST",
        url: `/crypto/backtests/${runId}/clone`,
        headers: { "x-test-owner": "user-a" },
      });
      expect(cloneForAllRes.statusCode).toBe(202);
      const { id: extraRunId } = cloneForAllRes.json() as { id: string };
      await waitForCondition(
        () => backtests.detail("user-a", extraRunId),
        (row) => row?.status === "COMPLETED" || row?.status === "FAILED",
        { signal: AbortSignal.timeout(20_000), timeoutMs: 15_000, label: "전체 선택 삭제 대상 복제" },
      );

      const listWithExclude = await app.inject({
        method: "POST",
        url: "/crypto/backtests/list",
        headers: { "x-test-owner": "user-a" },
        payload: { strategyId: sampleRequest.strategyId, limit: 1, offset: 0, excludeIds: [runId] },
      });
      expect(listWithExclude.statusCode).toBe(200);
      expect(listWithExclude.json()).toMatchObject({ total: 2, deletableCount: 2, selectionCount: 1 });

      const deleteAllRes = await app.inject({
        method: "POST",
        url: "/crypto/history/delete",
        headers: { "x-test-owner": "user-a" },
        payload: { all: true, strategyId: sampleRequest.strategyId, excludeIds: [runId] },
      });
      expect(deleteAllRes.statusCode).toBe(204);
      expect(backtests.detail("user-a", extraRunId)).toBeNull();
      expect(backtests.detail("user-a", runId)).not.toBeNull();

      // 3. 완료된 백테스트로 독립 모의계좌 2개 생성
      const acc1Res = await app.inject({
        method: "POST",
        url: "/crypto/paper/accounts",
        headers: { "x-test-owner": "user-a" },
        payload: { sourceRunId: runId, title: "BTC 돌파 A", initialCash: 5_000_000 },
      });
      expect(acc1Res.statusCode).toBe(201);
      const acc1 = acc1Res.json().account;

      const acc2Res = await app.inject({
        method: "POST",
        url: "/crypto/paper/accounts",
        headers: { "x-test-owner": "user-a" },
        payload: { sourceRunId: runId, title: "BTC 돌파 B", initialCash: 3_000_000 },
      });
      expect(acc2Res.statusCode).toBe(201);
      const acc2 = acc2Res.json().account;

      // 4. 계좌 활성화 (BASE_MS 시점 기준) 후 확정 캔들 도달 시 체결 확인
      now = BASE_MS;
      const on1 = await app.inject({
        method: "POST",
        url: `/crypto/paper/accounts/${acc1.id}/active`,
        headers: { "x-test-owner": "user-a" },
        payload: { active: true, expectedRevision: acc1.revision },
      });
      expect(on1.statusCode).toBe(200);
      expect(on1.json().account.active).toBe(true);

      // 잘못된 revision 요청은 409로 거부한다.
      const stale = await app.inject({
        method: "POST",
        url: `/crypto/paper/accounts/${acc1.id}/active`,
        headers: { "x-test-owner": "user-a" },
        payload: { active: false, expectedRevision: acc1.revision },
      });
      expect(stale.statusCode).toBe(409);

      // 11번째 봉(체결 봉)이 확정된 시각으로 전진 후 tick 실행
      now = candles[11]!.endMs + 20_000;
      await paper.tick();

      const afterBuy = paper.get("user-a", acc1.id)!;
      expect(afterBuy.holding).not.toBeNull();
      expect(afterBuy.holding!.market).toBe("KRW-BTC");
      expect(afterBuy.trades).toHaveLength(1);
      expect(afterBuy.trades[0]!.side).toBe("BUY");
      // 60초 시세 평가에서 +3초 시계 오차 시세(112,000원)가 정상 반영되었는지 확인한다.
      expect(afterBuy.holding!.lastPrice).toBe(112_000);

      // 5. 서버 재시작(DB 재오픈) 후 ON 상태 및 보유 자산이 이어지고 트레일링 스탑으로 청산되는지 검증
      await paper.close();
      await backtests.close();
      db.close();

      db = openDatabase(dbPath);
      const store2 = new CryptoCandleStore({ dataRoot, fetcher, now: () => now });
      paper = new CryptoPaperService({
        db: db.sqlite,
        candleStore: store2,
        now: () => now,
        quotes: async () => new Map([["KRW-BTC", { price: 116_000, atMs: now }]]),
      });

      now = candles[14]!.endMs + 20_000;
      await paper.tick();

      const afterSell = paper.get("user-a", acc1.id)!;
      expect(afterSell.active).toBe(true);
      expect(afterSell.holding).toBeNull();
      expect(afterSell.trades).toHaveLength(2);
      expect(afterSell.trades[0]!.side).toBe("SELL");
      expect(afterSell.trades[0]!.reason).toBe("TRAILING_STOP");
      expect(afterSell.realizedPnl).toBeGreaterThan(0);

      // 6. OFF 상태인 두 번째 계좌는 삭제 가능, ON 상태인 첫 번째 계좌는 삭제 불가(409)
      expect(() => paper.remove("user-a", acc1.id)).toThrow();
      paper.remove("user-a", acc2.id);
      expect(paper.get("user-a", acc2.id)).toBeNull();

      // 7. 백테스트 없이 직접 코인 모의계좌 생성 및 OFF 상태 설정 수정 검증
      const directAcc = paper.createDirect("user-a", {
        request: sampleRequest,
        title: "직접 코인 모의투자",
        initialCash: 15_000_000,
      });
      expect(directAcc.sourceRunId).toBeNull();
      expect(directAcc.initialCash).toBe(15_000_000);
      expect(directAcc.canEditInitialCash).toBe(true);
      expect(directAcc.canChangeTarget).toBe(true);

      const editedAcc = paper.update("user-a", directAcc.id, {
        expectedRevision: directAcc.revision,
        title: "수정된 코인 모의투자",
        initialCash: 25_000_000,
        request: {
          ...sampleRequest,
          market: "KRW-ETH",
          timeframe: "15m",
          parameters: { ...sampleRequest.parameters, stopLossPct: 3 },
        },
      });
      expect(editedAcc.title).toBe("수정된 코인 모의투자");
      expect(editedAcc.market).toBe("KRW-ETH");
      expect(editedAcc.timeframe).toBe("15m");
      expect(editedAcc.initialCash).toBe(25_000_000);
      expect(editedAcc.cash).toBe(25_000_000);
      expect(editedAcc.request.parameters.stopLossPct).toBe(3);
      expect(editedAcc.revision).toBe(directAcc.revision + 1);
    } finally {
      await app.close();
      await paper.close();
      await backtests.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
