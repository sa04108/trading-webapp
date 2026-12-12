import { z } from "zod";
import type { SymbolDirectoryEntry, SymbolLibrary } from "./symbol-library.js";

/** 기본 폴백 종목(삼성전자). */
export const DEFAULT_QUOTE_FALLBACK_SYMBOL = "005930";

/** 시가총액 상위 탭 1회 최대 조회 개수. */
export const QUOTE_TOP_PAGE_SIZE = 20;

/** 최근 시세에서 지원하는 자산 유형. */
export const QUOTE_ASSET_TYPES = ["stock", "coin"] as const;
export type QuoteAssetType = (typeof QUOTE_ASSET_TYPES)[number];
export const quoteAssetTypeSchema = z.enum(QUOTE_ASSET_TYPES);

/** 최근 시세에서 지원하는 봉 주기(분봉 드롭다운 + 1시간·4시간·일·주·월). */
export const QUOTE_TIMEFRAMES = [
  "1m",
  "5m",
  "10m",
  "15m",
  "30m",
  "1h",
  "4h",
  "1d",
  "1w",
  "1mo",
] as const;
export type QuoteTimeframe = (typeof QUOTE_TIMEFRAMES)[number];
export const quoteTimeframeSchema = z.enum(QUOTE_TIMEFRAMES);

/** 분봉 드롭다운에 묶어 표시하는 주기 목록. */
export const QUOTE_MINUTE_TIMEFRAMES: readonly QuoteTimeframe[] = [
  "1m",
  "5m",
  "10m",
  "15m",
  "30m",
];

export const STOCK_SYMBOL_REGEX = /^\d{6}$/;
export const COIN_SYMBOL_REGEX = /^KRW-[A-Z0-9]+$/;

/** 국내 주식 6자리 코드 또는 업비트 원화 마켓 심볼. */
export const quoteSymbolSchema = z
  .string()
  .refine(
    (value) => STOCK_SYMBOL_REGEX.test(value) || COIN_SYMBOL_REGEX.test(value),
    "국내 종목 코드 6자리 또는 업비트 원화 마켓 심볼(KRW-*)을 입력하세요.",
  );

export const quoteAssetFilterSchema = z.enum(["all", "stock", "coin"]);
export type QuoteAssetFilter = z.infer<typeof quoteAssetFilterSchema>;

/** 심볼 형식으로 자산 유형을 판별한다. */
export function getQuoteAssetType(symbol: string): QuoteAssetType | null {
  if (STOCK_SYMBOL_REGEX.test(symbol)) return "stock";
  if (COIN_SYMBOL_REGEX.test(symbol)) return "coin";
  return null;
}

/** 최근 시세 차트 봉(OHLCV). */
export interface QuoteBar {
  /** 캔들 기준 시각(UTC epoch ms). */
  timeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 온디맨드 페이지네이션 차트 응답. */
export interface QuoteCandlesResponse {
  symbol: string;
  assetType: QuoteAssetType;
  timeframe: QuoteTimeframe;
  bars: QuoteBar[];
  /** 이전(더 과거) 구간을 요청할 때 전달하는 커서(epoch ms). 없으면 null. */
  nextBeforeMs: number | null;
  hasMore: boolean;
}

/** 현재가 및 오늘 하루 등락 정보(수정가격 우선 기준). */
export interface QuoteTickerResponse {
  symbol: string;
  assetType: QuoteAssetType;
  price: number;
  change: number;
  changePct: number;
  atMs: number | null;
}

/** 시가총액 상위 목록 항목. */
export interface QuoteTopItem extends SymbolDirectoryEntry {
  rank: number;
}

/** 시가총액 상위 무한 스크롤 응답. */
export interface QuoteTopResponse {
  assetType: QuoteAssetType;
  items: QuoteTopItem[];
  nextOffset: number | null;
  hasMore: boolean;
}

/** URL 파라미터가 없을 때 마지막 조회 → 관심 첫 번째 → 삼성전자 순으로 기본 종목을 결정한다. */
export function resolveInitialQuoteSymbol(
  urlSymbol: string,
  library: SymbolLibrary | undefined,
): string {
  if (getQuoteAssetType(urlSymbol) !== null) return urlSymbol;
  const lastViewed = library?.recent[0]?.symbol;
  if (lastViewed && getQuoteAssetType(lastViewed) !== null) return lastViewed;
  const firstFavorite = library?.favorites[0]?.symbol;
  if (firstFavorite && getQuoteAssetType(firstFavorite) !== null) return firstFavorite;
  return DEFAULT_QUOTE_FALLBACK_SYMBOL;
}

/**
 * 최신순 페이지 배열을 시간 오름차순 단일 봉 배열로 병합한다.
 * 페이지 경계에서 동일 버킷(주봉·월봉·시간봉 등)이 겹치면 OHLCV를 합쳐 연속성을 유지한다.
 */
export function mergeQuoteBarPages(pages: readonly QuoteCandlesResponse[]): QuoteBar[] {
  const byTime = new Map<number, QuoteBar>();
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i]!;
    for (const bar of page.bars) {
      const prev = byTime.get(bar.timeMs);
      if (!prev) {
        byTime.set(bar.timeMs, { ...bar });
      } else {
        byTime.set(bar.timeMs, {
          timeMs: bar.timeMs,
          open: prev.open,
          high: Math.max(prev.high, bar.high),
          low: Math.min(prev.low, bar.low),
          close: bar.close,
          volume: prev.volume + bar.volume,
        });
      }
    }
  }
  return [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}

const COMPACT_PRICE_THRESHOLD = 10_000_000;
const COMPACT_UNITS: readonly [number, string][] = [
  [1_000_000_000_000, "T"],
  [1_000_000_000, "B"],
  [1_000_000, "M"],
  [1_000, "K"],
];

function trimTrailingZeros(fixed: string): string {
  return fixed.replace(/\.?0+$/, "");
}

/**
 * 차트 가격 축 포맷터.
 * 천만원(8자리, 10,000,000) 이상이면 1000단위 축약 표기(M/B/T 등)를 적용하고,
 * 미만은 자릿수에 맞춘 일반 숫자 표기를 반환한다.
 */
export function formatCompactChartPrice(value: number): string {
  if (!Number.isFinite(value)) return "";
  const abs = Math.abs(value);
  if (abs >= COMPACT_PRICE_THRESHOLD) {
    const sign = value < 0 ? "-" : "";
    for (const [unit, suffix] of COMPACT_UNITS) {
      if (abs >= unit) {
        return `${sign}${trimTrailingZeros((abs / unit).toFixed(2))}${suffix}`;
      }
    }
  }
  const maxFrac = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return new Intl.NumberFormat("ko-KR", { maximumFractionDigits: maxFrac }).format(value);
}

/** 전봉 종가 대비 현재 봉 종가의 등락률(%)을 계산한다. 첫 봉이거나 기준가가 0 이하면 null. */
export function computeBarChangePct(bars: readonly QuoteBar[], index: number): number | null {
  if (index <= 0 || index >= bars.length) return null;
  const prevClose = bars[index - 1]!.close;
  if (!Number.isFinite(prevClose) || prevClose <= 0) return null;
  return ((bars[index]!.close - prevClose) / prevClose) * 100;
}
