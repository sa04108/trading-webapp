import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchUpbitMinuteCandles,
  fetchUpbitQuotes,
  formatUpbitUtcParam,
  listUpbitKrwMarkets,
} from "../../src/server/modules/crypto/upbit-client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("업비트 공개 시세 클라이언트", () => {
  it("원화 마켓 목록과 투자유의종목 여부를 파싱한다", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse([
          { market: "BTC-ETH", korean_name: "이더리움", english_name: "Ethereum" },
          {
            market: "KRW-BTC",
            korean_name: "비트코인",
            english_name: "Bitcoin",
            market_event: { warning: false },
          },
          {
            market: "KRW-RISK",
            korean_name: "유의코인",
            english_name: "RiskCoin",
            market_event: { warning: true },
          },
        ]),
      ),
    );
    await expect(listUpbitKrwMarkets()).resolves.toEqual([
      { market: "KRW-BTC", koreanName: "비트코인", englishName: "Bitcoin", warning: false },
      { market: "KRW-RISK", koreanName: "유의코인", englishName: "RiskCoin", warning: true },
    ]);
  });

  it("분봉 조회 시 밀리초 없는 UTC to 파라미터를 사용하고 확정 지연 이내 미확정 봉을 제외한다", async () => {
    const nowMs = Date.parse("2026-03-01T01:00:05.000Z"); // 00:45~01:00 봉 종료 후 5초 경과 → 확정 지연(15초) 이내
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          market: "KRW-BTC",
          candle_date_time_utc: "2026-03-01T00:30:00",
          opening_price: 100_000_000,
          high_price: 101_000_000,
          low_price: 99_000_000,
          trade_price: 100_500_000,
          candle_acc_trade_volume: 12.5,
          candle_acc_trade_price: 1_250_000_000,
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const bars = await fetchUpbitMinuteCandles(
      "KRW-BTC",
      "15m",
      Date.parse("2026-03-01T00:00:00Z"),
      Date.parse("2026-03-01T01:00:00Z"),
      { nowMs },
    );
    expect(bars).toHaveLength(1);
    expect(bars[0]!.startMs).toBe(Date.parse("2026-03-01T00:30:00Z"));
    expect(bars[0]!.endMs).toBe(Date.parse("2026-03-01T00:45:00Z"));
    const requestedUrl = new URL(fetchMock.mock.calls[0]![0] as string);
    // 00:45 봉은 미확정 구간이므로 00:45:00Z 이전까지만 조회해야 한다.
    expect(requestedUrl.searchParams.get("to")).toBe("2026-03-01T00:45:00Z");
    expect(formatUpbitUtcParam(Date.parse("2026-03-01T00:45:00.123Z"))).toBe("2026-03-01T00:45:00Z");
  });

  it("현재가 배치 조회에 상장폐지 404 마켓이 섞여도 개별 폴백으로 정상 마켓 시세를 보존한다", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      const markets = url.searchParams.get("markets");
      if (markets === "KRW-BTC,KRW-DELISTED") return jsonResponse({ error: { name: "not_found" } }, 404);
      if (markets === "KRW-BTC") {
        return jsonResponse([
          { market: "KRW-BTC", trade_price: 120_000_000, trade_timestamp: 1750000000000 },
        ]);
      }
      return jsonResponse({ error: { name: "not_found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const quotes = await fetchUpbitQuotes(["KRW-BTC", "KRW-DELISTED"]);
    expect(quotes.size).toBe(1);
    expect(quotes.get("KRW-BTC")).toEqual({ price: 120_000_000, atMs: 1750000000000 });
    expect(quotes.has("KRW-DELISTED")).toBe(false);
  });
});
