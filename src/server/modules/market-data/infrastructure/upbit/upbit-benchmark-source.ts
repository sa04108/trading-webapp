import type {
  BenchmarkPoint,
  CryptoBenchmarkId,
} from "../../../../../shared/schemas/benchmark.js";
import { addCalendarDays } from "../../../../../runtime/modules/market-data/domain/kst-date.js";
import {
  UpbitBenchmarkContractError,
  type CryptoBenchmarkSource,
} from "../../../../../runtime/modules/market-data/application/ports.js";
import type { Logger } from "../../../../shared/logger.js";

const DEFAULT_BASE_URL = "https://api.upbit.com/v1";
const REQUEST_INTERVAL_MS = 130;
const PAGE_LIMIT = 200;

const UPBIT_BENCHMARK_MARKETS: Readonly<Record<CryptoBenchmarkId, string>> = {
  BTC: "KRW-BTC",
  ETH: "KRW-ETH",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 업비트 공개 일봉 API(/v1/candles/days)로 BTC·ETH KRW 벤치마크 일별 종가를 조회한다.
 * 별도 API 키가 필요하지 않으며 UTC 일봉 종가(trade_price)를 사용한다.
 */
export function createUpbitBenchmarkSource(
  logger: Logger,
  options: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): CryptoBenchmarkSource {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let nextRequestAt = 0;

  async function pace(): Promise<void> {
    const delay = Math.max(0, nextRequestAt - now());
    if (delay > 0) await sleep(delay);
    nextRequestAt = now() + REQUEST_INTERVAL_MS;
  }

  function applyRemainingReqHeader(header: string | null): void {
    if (!header) return;
    const match = /sec=(\d+)/.exec(header);
    if (match && Number(match[1]) === 0) {
      nextRequestAt = Math.max(nextRequestAt, now() + 1_050);
    }
  }

  async function getJson(path: string): Promise<unknown> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await pace();
      try {
        const response = await fetchImpl(`${baseUrl}${path}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        applyRemainingReqHeader(response.headers.get("remaining-req"));
        if (response.ok) return await response.json();
        if (response.status !== 429 && response.status < 500) {
          throw new Error(`업비트 벤치마크 요청 실패: HTTP ${response.status}`);
        }
        if (attempt === 2) {
          throw new Error(
            `업비트 벤치마크 요청 재시도 실패: HTTP ${response.status}`,
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith("업비트 벤치마크 요청 실패: HTTP ")
        ) {
          throw error;
        }
        if (attempt === 2) {
          throw error instanceof Error
            ? error
            : new Error("업비트 벤치마크 요청 재시도 실패");
        }
      }
      await sleep(500 * 2 ** attempt);
    }
    throw new Error("업비트 벤치마크 요청 실패");
  }

  return {
    async fetchBenchmarkRange(
      benchmarkId: CryptoBenchmarkId,
      from: string,
      to: string,
    ): Promise<readonly BenchmarkPoint[]> {
      if (from > to) return [];
      const market = UPBIT_BENCHMARK_MARKETS[benchmarkId];
      const points = new Map<string, number>();

      // 업비트 to 파라미터는 exclusive이므로 종료일 다음 날 00:00:00Z부터 역방향 조회한다.
      let cursorDate = addCalendarDays(to, 1);
      const totalDays =
        Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
      const maxPages = Math.ceil(totalDays / PAGE_LIMIT) + 5;

      for (let page = 0; page < maxPages && cursorDate > from; page++) {
        const query = new URLSearchParams({
          market,
          to: `${cursorDate}T00:00:00Z`,
          count: String(PAGE_LIMIT),
        });
        const payload = await getJson(`/candles/days?${query}`);
        if (!Array.isArray(payload) || payload.length > PAGE_LIMIT) {
          throw new UpbitBenchmarkContractError();
        }
        if (payload.length === 0) break;

        let previousDate = cursorDate;
        for (const row of payload) {
          if (
            !isRecord(row) ||
            row.market !== market ||
            typeof row.candle_date_time_utc !== "string" ||
            !/^\d{4}-\d{2}-\d{2}T00:00:00$/.test(row.candle_date_time_utc)
          ) {
            throw new UpbitBenchmarkContractError();
          }
          const date = row.candle_date_time_utc.slice(0, 10);
          if (date >= previousDate) {
            throw new UpbitBenchmarkContractError(
              "업비트 일봉 벤치마크 날짜 순서가 올바르지 않습니다.",
            );
          }
          const close = row.trade_price;
          if (typeof close !== "number" || !Number.isFinite(close) || close <= 0) {
            throw new UpbitBenchmarkContractError(
              "업비트 일봉 벤치마크 종가가 올바르지 않습니다.",
            );
          }
          previousDate = date;
          if (date >= from && date <= to) {
            points.set(date, close);
          }
        }

        cursorDate = previousDate;
        if (previousDate <= from || payload.length < PAGE_LIMIT) break;
      }

      const result = [...points.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, close]) => ({ date, close }));
      logger.info(
        {
          module: "market-data",
          event: "upbit.benchmark-fetch",
          benchmarkId,
          market,
          from,
          to,
          rows: result.length,
        },
        "upbit benchmark fetch ok",
      );
      return result;
    },
  };
}
