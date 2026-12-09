import { describe, expect, it, vi } from "vitest";
import { createUpbitBenchmarkSource } from "../../src/server/modules/market-data/infrastructure/upbit/upbit-benchmark-source.js";
import { UpbitBenchmarkContractError } from "../../src/runtime/modules/market-data/application/ports.js";
import type { Logger } from "../../src/server/shared/logger.js";

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function upbitDay(market: string, date: string, close: number) {
  return {
    market,
    candle_date_time_utc: `${date}T00:00:00`,
    trade_price: close,
  };
}

describe("업비트 공개 일봉 벤치마크 소스", () => {
  it("여러 페이지에 걸친 BTC·ETH 일봉을 역방향 페이지네이션해 오름차순으로 반환한다", async () => {
    const requestedUrls: string[] = [];
    // 200개 페이지 경계를 테스트하기 위해 첫 페이지는 200개, 두 번째 페이지는 부분 페이지를 반환한다.
    const page1 = Array.from({ length: 200 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 7, 20 - i)).toISOString().slice(0, 10);
      return upbitDay("KRW-BTC", d, 100_000_000 - i * 1_000);
    });
    const page2 = [
      upbitDay("KRW-BTC", "2026-02-01", 90_000_000),
      upbitDay("KRW-BTC", "2026-01-31", 89_000_000),
      upbitDay("KRW-BTC", "2026-01-30", 88_000_000),
    ];
    let call = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      requestedUrls.push(String(input));
      call++;
      return Response.json(call === 1 ? page1 : page2);
    });
    const source = createUpbitBenchmarkSource(logger, {
      fetchImpl,
      sleep: async () => {},
      now: () => 1_000,
    });

    const points = await source.fetchBenchmarkRange("BTC", "2026-01-31", "2026-08-20");
    expect(requestedUrls).toEqual([
      "https://api.upbit.com/v1/candles/days?market=KRW-BTC&to=2026-08-21T00%3A00%3A00Z&count=200",
      "https://api.upbit.com/v1/candles/days?market=KRW-BTC&to=2026-02-02T00%3A00%3A00Z&count=200",
    ]);
    expect(points).toHaveLength(202);
    expect(points[0]).toEqual({ date: "2026-01-31", close: 89_000_000 });
    expect(points.at(-1)).toEqual({ date: "2026-08-20", close: 100_000_000 });
  });

  it("ETH 마켓 조회 시 429 응답을 재시도하고 계약 위반 응답은 거부한다", async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      attempt++;
      if (attempt === 1) {
        return new Response("too many", {
          status: 429,
          headers: { "remaining-req": "group=candles; min=10; sec=0" },
        });
      }
      return Response.json([
        upbitDay("KRW-ETH", "2026-03-02", 4_200_000),
        upbitDay("KRW-ETH", "2026-03-01", 4_000_000),
      ]);
    });
    const source = createUpbitBenchmarkSource(logger, {
      fetchImpl,
      sleep: async (ms) => { sleeps.push(ms); },
      now: () => 10_000,
    });

    const points = await source.fetchBenchmarkRange("ETH", "2026-03-01", "2026-03-02");
    expect(points).toEqual([
      { date: "2026-03-01", close: 4_000_000 },
      { date: "2026-03-02", close: 4_200_000 },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);

    const brokenSource = createUpbitBenchmarkSource(logger, {
      fetchImpl: async () => Response.json([upbitDay("KRW-BTC", "2026-03-02", 0)]),
      sleep: async () => {},
      now: () => 10_000,
    });
    await expect(
      brokenSource.fetchBenchmarkRange("BTC", "2026-03-01", "2026-03-02"),
    ).rejects.toThrow(UpbitBenchmarkContractError);
  });
});
