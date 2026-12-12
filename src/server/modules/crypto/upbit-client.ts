import {
  CRYPTO_TIMEFRAME_MINUTES,
  CRYPTO_TIMEFRAME_MS,
  type CryptoCandle,
  type CryptoTimeframe,
  type UpbitKrwMarket,
} from "../../../shared/crypto.js";
import type { QuoteBar, QuoteTimeframe } from "../../../shared/schemas/recent-quotes.js";

const BASE_URL = "https://api.upbit.com/v1";
const REQUEST_INTERVAL_MS = 130;
/** 업비트 캔들 API 반영 지연 여유(15초). 진행 중이거나 막 닫힌 미확정 봉을 차단한다. */
export const UPBIT_CANDLE_FINALITY_DELAY_MS = 15_000;
const MARKET_REGEX = /^KRW-[A-Z0-9]+$/;

let nextRequestAt = 0;
let pacingQueue: Promise<void> = Promise.resolve();

function abortError(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  abortError(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pace(signal?: AbortSignal): Promise<void> {
  const turn = pacingQueue.then(async () => {
    abortError(signal);
    const delay = Math.max(0, nextRequestAt - Date.now());
    if (delay > 0) await wait(delay, signal);
    abortError(signal);
    nextRequestAt = Date.now() + REQUEST_INTERVAL_MS;
  });
  pacingQueue = turn.catch(() => {});
  if (!signal) return turn;
  abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    turn.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function applyRemainingReqHeader(header: string | null): void {
  if (!header) return;
  const match = /sec=(\d+)/.exec(header);
  if (match && Number(match[1]) === 0) {
    nextRequestAt = Math.max(nextRequestAt, Date.now() + 1_050);
  }
}

export class UpbitHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UpbitHttpError";
  }
}

async function getJson(path: string, signal?: AbortSignal): Promise<unknown> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await pace(signal);
    try {
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      const response = await fetch(`${BASE_URL}${path}`, {
        headers: { accept: "application/json" },
        signal: requestSignal,
      });
      applyRemainingReqHeader(response.headers.get("remaining-req"));
      if (response.ok) return await response.json();
      if (response.status !== 429 && response.status < 500) {
        throw new UpbitHttpError(response.status, `업비트 요청 실패: HTTP ${response.status}`);
      }
      if (attempt === 2) {
        throw new UpbitHttpError(response.status, `업비트 요청 재시도 실패: HTTP ${response.status}`);
      }
    } catch (error) {
      abortError(signal);
      if (error instanceof UpbitHttpError) throw error;
      if (attempt === 2) throw new Error("업비트 요청 재시도 실패", { cause: error });
    }
    await wait(500 * 2 ** attempt, signal);
  }
  throw new Error("업비트 요청 실패");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 업비트 공식 문서 예시(YYYY-MM-DDTHH:mm:ssZ)에 맞춰 밀리초를 제거한 UTC ISO 문자열. */
export function formatUpbitUtcParam(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** 현재 상장된 업비트 원화 마켓 목록과 투자유의종목 여부를 조회한다. */
export async function listUpbitKrwMarkets(signal?: AbortSignal): Promise<UpbitKrwMarket[]> {
  const data = await getJson("/market/all?is_details=true", signal);
  if (!Array.isArray(data)) throw new Error("업비트 마켓 응답이 올바르지 않습니다");
  const result: UpbitKrwMarket[] = [];
  for (const row of data) {
    if (!isRecord(row) || typeof row.market !== "string") {
      throw new Error("업비트 마켓 응답이 올바르지 않습니다");
    }
    if (!row.market.startsWith("KRW-")) continue;
    if (
      !MARKET_REGEX.test(row.market) ||
      typeof row.korean_name !== "string" ||
      !row.korean_name ||
      typeof row.english_name !== "string"
    ) {
      throw new Error("업비트 마켓 응답이 올바르지 않습니다");
    }
    const event = isRecord(row.market_event) ? row.market_event : null;
    const warning = event?.warning === true || row.market_warning === "CAUTION";
    result.push({
      market: row.market,
      koreanName: row.korean_name,
      englishName: row.english_name,
      warning,
    });
  }
  return result;
}

/**
 * 업비트 분봉 API(/v1/candles/minutes/{unit})로 [fromMs, toMs] 구간의 확정 캔들을 조회한다.
 * 진행 중이거나 확정 지연 이내의 캔들은 자동 제외한다.
 */
export async function fetchUpbitMinuteCandles(
  market: string,
  timeframe: CryptoTimeframe,
  fromMs: number,
  toMs: number,
  options: { signal?: AbortSignal; nowMs?: number } = {},
): Promise<CryptoCandle[]> {
  if (timeframe === "1d") {
    return fetchUpbitDailyCandles(market, fromMs, toMs, options);
  }
  if (!MARKET_REGEX.test(market)) throw new Error("원화 마켓 코드가 올바르지 않습니다");
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs > toMs) {
    throw new Error("업비트 캔들 조회 범위가 올바르지 않습니다");
  }
  const unit = CRYPTO_TIMEFRAME_MINUTES[timeframe];
  const unitMs = CRYPTO_TIMEFRAME_MS[timeframe];
  const nowMs = options.nowMs ?? Date.now();
  const latestFinalEndMs = Math.floor((nowMs - UPBIT_CANDLE_FINALITY_DELAY_MS) / unitMs) * unitMs;
  const effectiveToMs = Math.min(toMs, latestFinalEndMs);
  if (effectiveToMs < fromMs + unitMs) return [];

  const bars = new Map<number, CryptoCandle>();
  // 업비트 to 파라미터는 exclusive 이므로 마지막 봉 시작 시각 + unitMs (= effectiveToMs)부터 역방향 조회한다.
  let cursor = effectiveToMs;
  const maxPages = Math.ceil((effectiveToMs - fromMs) / (unitMs * 200)) + 20;

  for (let page = 0; page < maxPages && cursor > fromMs; page++) {
    abortError(options.signal);
    const query = new URLSearchParams({
      market,
      to: formatUpbitUtcParam(cursor),
      count: "200",
    });
    const data = await getJson(`/candles/minutes/${unit}?${query}`, options.signal);
    if (!Array.isArray(data) || data.length > 200) {
      throw new Error("업비트 분봉 응답이 올바르지 않습니다");
    }
    if (data.length === 0) break;

    let previousStart = cursor;
    for (const row of data) {
      if (!isRecord(row) || row.market !== market || typeof row.candle_date_time_utc !== "string") {
        throw new Error("업비트 분봉 응답이 올바르지 않습니다");
      }
      const stamp = row.candle_date_time_utc;
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(stamp)) {
        throw new Error("업비트 분봉 시각 형식이 올바르지 않습니다");
      }
      const startMs = Date.parse(`${stamp}Z`);
      if (!Number.isSafeInteger(startMs) || startMs >= previousStart) {
        throw new Error("업비트 분봉 순서가 올바르지 않습니다");
      }
      previousStart = startMs;
      const endMs = startMs + unitMs;
      const values = [
        row.opening_price,
        row.high_price,
        row.low_price,
        row.trade_price,
        row.candle_acc_trade_volume,
        row.candle_acc_trade_price,
      ];
      if (values.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
        throw new Error("업비트 분봉 OHLCV 값이 올바르지 않습니다");
      }
      const [open, high, low, close, volume, turnover] = values as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      if (
        open <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < Math.max(open, low, close) ||
        low > Math.min(open, close)
      ) {
        throw new Error("업비트 분봉 가격이 올바르지 않습니다");
      }
      if (startMs >= fromMs && endMs <= effectiveToMs) {
        bars.set(startMs, {
          market,
          startMs,
          endMs,
          open,
          high,
          low,
          close,
          volume,
          turnover,
        });
      }
    }
    cursor = previousStart;
    if (data.length < 200) break;
  }

  return [...bars.values()].sort((a, b) => a.startMs - b.startMs);
}

const DAY_MS = 86_400_000;

/**
 * 업비트 일봉 API(/v1/candles/days)로 [fromMs, toMs] 구간의 확정 UTC 일봉을 조회한다.
 * 진행 중인 당일 일봉은 제외한다.
 */
export async function fetchUpbitDailyCandles(
  market: string,
  fromMs: number,
  toMs: number,
  options: { signal?: AbortSignal; nowMs?: number } = {},
): Promise<CryptoCandle[]> {
  if (!MARKET_REGEX.test(market)) throw new Error("원화 마켓 코드가 올바르지 않습니다");
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs > toMs) {
    throw new Error("업비트 일봉 조회 범위가 올바르지 않습니다");
  }
  const nowMs = options.nowMs ?? Date.now();
  const latestFinalEndMs = Math.floor((nowMs - UPBIT_CANDLE_FINALITY_DELAY_MS) / DAY_MS) * DAY_MS;
  const effectiveToMs = Math.min(toMs, latestFinalEndMs);
  if (effectiveToMs < fromMs + DAY_MS) return [];

  const bars = new Map<number, CryptoCandle>();
  let cursor = effectiveToMs;
  const maxPages = Math.ceil((effectiveToMs - fromMs) / (DAY_MS * 200)) + 10;

  for (let page = 0; page < maxPages && cursor > fromMs; page++) {
    abortError(options.signal);
    const query = new URLSearchParams({
      market,
      to: formatUpbitUtcParam(cursor),
      count: "200",
    });
    const data = await getJson(`/candles/days?${query}`, options.signal);
    if (!Array.isArray(data) || data.length > 200) {
      throw new Error("업비트 일봉 응답이 올바르지 않습니다");
    }
    if (data.length === 0) break;

    let previousStart = cursor;
    for (const row of data) {
      if (!isRecord(row) || row.market !== market || typeof row.candle_date_time_utc !== "string") {
        throw new Error("업비트 일봉 응답이 올바르지 않습니다");
      }
      const stamp = row.candle_date_time_utc;
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(stamp)) {
        throw new Error("업비트 일봉 시각 형식이 올바르지 않습니다");
      }
      const rawStartMs = Date.parse(`${stamp}Z`);
      const startMs = Math.floor(rawStartMs / DAY_MS) * DAY_MS;
      if (!Number.isSafeInteger(startMs) || startMs >= previousStart) {
        throw new Error("업비트 일봉 순서가 올바르지 않습니다");
      }
      previousStart = startMs;
      const endMs = startMs + DAY_MS;
      const values = [
        row.opening_price,
        row.high_price,
        row.low_price,
        row.trade_price,
        row.candle_acc_trade_volume,
        row.candle_acc_trade_price,
      ];
      if (values.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
        throw new Error("업비트 일봉 OHLCV 값이 올바르지 않습니다");
      }
      const [open, high, low, close, volume, turnover] = values as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      if (
        open <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < Math.max(open, low, close) ||
        low > Math.min(open, close)
      ) {
        throw new Error("업비트 일봉 가격이 올바르지 않습니다");
      }
      if (startMs >= fromMs && endMs <= effectiveToMs) {
        bars.set(startMs, {
          market,
          startMs,
          endMs,
          open,
          high,
          low,
          close,
          volume,
          turnover,
        });
      }
    }
    cursor = previousStart;
    if (data.length < 200) break;
  }

  return [...bars.values()].sort((a, b) => a.startMs - b.startMs);
}

export interface UpbitQuote {
  price: number;
  atMs: number;
}

function parseTickerBatch(
  data: unknown,
  expected: readonly string[],
  out: Map<string, UpbitQuote>,
): void {
  if (!Array.isArray(data)) throw new Error("업비트 현재가 응답이 올바르지 않습니다");
  for (const row of data) {
    if (
      !isRecord(row) ||
      typeof row.market !== "string" ||
      !expected.includes(row.market) ||
      typeof row.trade_price !== "number" ||
      !Number.isFinite(row.trade_price) ||
      row.trade_price <= 0 ||
      typeof row.trade_timestamp !== "number" ||
      !Number.isSafeInteger(row.trade_timestamp) ||
      row.trade_timestamp <= 0
    ) {
      throw new Error("업비트 현재가 또는 체결 시각이 올바르지 않습니다");
    }
    out.set(row.market, { price: row.trade_price, atMs: row.trade_timestamp });
  }
}

/**
 * 업비트 현재가를 조회한다.
 * 배치 조회 중 상장폐지 마켓 등으로 404가 발생하면 개별 마켓으로 폴백해 정상 마켓을 격리 보존한다.
 */
export async function fetchUpbitQuotes(
  markets: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, UpbitQuote>> {
  const unique = [...new Set(markets)];
  const prices = new Map<string, UpbitQuote>();
  if (unique.length === 0) return prices;
  if (unique.some((m) => !MARKET_REGEX.test(m))) {
    throw new Error("원화 마켓 코드가 올바르지 않습니다");
  }
  for (let i = 0; i < unique.length; i += 80) {
    const batch = unique.slice(i, i + 80);
    try {
      const data = await getJson(`/ticker?${new URLSearchParams({ markets: batch.join(",") })}`, signal);
      parseTickerBatch(data, batch, prices);
    } catch (error) {
      if (!(error instanceof UpbitHttpError && error.status === 404) || batch.length === 1) {
        if (error instanceof UpbitHttpError && error.status === 404) continue;
        throw error;
      }
      // 404 마켓이 섞여 있으면 개별 조회로 정상 마켓만 복구한다.
      for (const market of batch) {
        try {
          const single = await getJson(`/ticker?${new URLSearchParams({ markets: market })}`, signal);
          parseTickerBatch(single, [market], prices);
        } catch (singleError) {
          if (singleError instanceof UpbitHttpError && singleError.status === 404) continue;
          throw singleError;
        }
      }
    }
  }
  return prices;
}

const UPBIT_CHART_PATHS: Record<QuoteTimeframe, string> = {
  "1m": "/candles/minutes/1",
  "5m": "/candles/minutes/5",
  "10m": "/candles/minutes/10",
  "15m": "/candles/minutes/15",
  "30m": "/candles/minutes/30",
  "1h": "/candles/minutes/60",
  "4h": "/candles/minutes/240",
  "1d": "/candles/days",
  "1w": "/candles/weeks",
  "1mo": "/candles/months",
};

/**
 * 최근 시세 차트용 업비트 캔들 1페이지를 조회한다.
 * 백테스트용 확정 봉 조회와 달리 진행 중인 최신 봉도 포함한다.
 */
export async function fetchUpbitChartCandlesPage(
  market: string,
  timeframe: QuoteTimeframe,
  options: { beforeMs?: number; count?: number; signal?: AbortSignal } = {},
): Promise<{ bars: QuoteBar[]; nextBeforeMs: number | null }> {
  if (!MARKET_REGEX.test(market)) throw new Error("원화 마켓 코드가 올바르지 않습니다");
  const count = Math.max(1, Math.min(200, options.count ?? 200));
  const query = new URLSearchParams({ market, count: String(count) });
  if (options.beforeMs !== undefined) {
    query.set("to", formatUpbitUtcParam(options.beforeMs));
  }
  const data = await getJson(`${UPBIT_CHART_PATHS[timeframe]}?${query}`, options.signal);
  if (!Array.isArray(data) || data.length > 200) {
    throw new Error("업비트 차트 캔들 응답이 올바르지 않습니다");
  }
  const byTime = new Map<number, QuoteBar>();
  for (const row of data) {
    if (!isRecord(row) || row.market !== market || typeof row.candle_date_time_utc !== "string") {
      continue;
    }
    const stamp = row.candle_date_time_utc;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(stamp)) continue;
    const timeMs = Date.parse(`${stamp}Z`);
    if (!Number.isFinite(timeMs)) continue;
    const open = row.opening_price;
    const high = row.high_price;
    const low = row.low_price;
    const close = row.trade_price;
    const volume = row.candle_acc_trade_volume;
    if (
      typeof open !== "number" ||
      typeof high !== "number" ||
      typeof low !== "number" ||
      typeof close !== "number" ||
      typeof volume !== "number" ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      !Number.isFinite(volume) ||
      open <= 0 ||
      low <= 0 ||
      close <= 0 ||
      volume < 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close)
    ) {
      continue;
    }
    byTime.set(timeMs, { timeMs, open, high, low, close, volume });
  }
  const bars = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
  const nextBeforeMs = data.length >= count && bars.length > 0 ? bars[0]!.timeMs : null;
  return { bars, nextBeforeMs };
}

export interface UpbitTickerSummary {
  price: number;
  change: number;
  changePct: number;
  atMs: number | null;
}

/** 업비트 원화 마켓의 현재가와 당일 등락액·등락률을 조회한다. */
export async function fetchUpbitTickerSummary(
  market: string,
  signal?: AbortSignal,
): Promise<UpbitTickerSummary> {
  if (!MARKET_REGEX.test(market)) throw new Error("원화 마켓 코드가 올바르지 않습니다");
  const data = await getJson(`/ticker?${new URLSearchParams({ markets: market })}`, signal);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("업비트 시세를 찾을 수 없습니다");
  }
  const row = data[0];
  if (
    !isRecord(row) ||
    row.market !== market ||
    typeof row.trade_price !== "number" ||
    !Number.isFinite(row.trade_price) ||
    row.trade_price <= 0 ||
    typeof row.signed_change_price !== "number" ||
    !Number.isFinite(row.signed_change_price) ||
    typeof row.signed_change_rate !== "number" ||
    !Number.isFinite(row.signed_change_rate)
  ) {
    throw new Error("업비트 시세 응답이 올바르지 않습니다");
  }
  const atMs =
    typeof row.trade_timestamp === "number" && Number.isSafeInteger(row.trade_timestamp) && row.trade_timestamp > 0
      ? row.trade_timestamp
      : null;
  return {
    price: row.trade_price,
    change: row.signed_change_price,
    changePct: row.signed_change_rate * 100,
    atMs,
  };
}

/** 업비트 원화 마켓의 24시간 거래대금(KRW)을 배치 조회한다(시가총액 보조 정렬용). */
export async function fetchUpbit24hTradingValues(
  markets: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const unique = [...new Set(markets)].filter((m) => MARKET_REGEX.test(m));
  const result = new Map<string, number>();
  for (let i = 0; i < unique.length; i += 80) {
    const batch = unique.slice(i, i + 80);
    try {
      const data = await getJson(`/ticker?${new URLSearchParams({ markets: batch.join(",") })}`, signal);
      if (!Array.isArray(data)) continue;
      for (const row of data) {
        if (!isRecord(row) || typeof row.market !== "string") continue;
        const val = row.acc_trade_price_24h;
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          result.set(row.market, val);
        }
      }
    } catch {
      // 보조 정렬 실패 시 나머지 배치는 계속 진행한다.
    }
  }
  return result;
}
