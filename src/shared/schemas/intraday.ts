import { z } from "zod";

export const INTRADAY_RETENTION_DAYS = 365;
export const MINUTE_MS = 60_000;
export const intradaySymbolSchema = z
  .string()
  .regex(/^\d{6}$/, "국내 종목 코드 6자리를 입력하세요.");
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return (
      Number.isFinite(time) &&
      new Date(time).toISOString().slice(0, 10) === value
    );
  }, "올바른 날짜를 입력하세요.");
export const intradayPeriodSchema = z
  .object({ from: dateSchema, to: dateSchema })
  .strict()
  .refine((p) => p.from <= p.to, "종료일은 시작일 이후여야 합니다.");
export const intradayTimeframeSchema = z.enum(["1m", "5m", "15m"]);
/** 시세 표시 주기. */
export const intradayChartTimeframeSchema = z.enum(["1m", "5m", "10m", "15m", "30m", "1h", "1d", "1w", "1mo"]);
export type IntradayChartTimeframe = z.infer<typeof intradayChartTimeframeSchema>;
export const intradayBarSchema = z
  .object({
    endMs: z
      .number()
      .int()
      .positive()
      .refine((n) => n % MINUTE_MS === 0),
    open: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    high: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    low: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    close: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    volume: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine(
    (b) =>
      b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close),
    "봉 가격 범위가 올바르지 않습니다.",
  );
export type IntradayBar = z.infer<typeof intradayBarSchema>;
export const intradayCollectSchema = z
  .object({ symbol: intradaySymbolSchema, period: intradayPeriodSchema })
  .strict();
export type IntradayTimeframe = z.infer<typeof intradayTimeframeSchema>;
export type IntradayPeriod = z.infer<typeof intradayPeriodSchema>;

export interface IntradaySymbolData {
  symbol: string;
  bars: number;
  firstEndMs: number | null;
  lastEndMs: number | null;
  revision: string;
  updatedAtMs: number;
}
export interface IntradayCollection {
  id: string;
  symbol: string;
  period: IntradayPeriod;
  status: "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  fetchedBars: number;
  pages: number;
  oldestEndMs: number | null;
  error: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}
export interface IntradayDataOverview {
  configured: boolean;
  retentionDays: number | null;
  quoteScope: "TOSS_UNSPECIFIED";
  symbols: IntradaySymbolData[];
  collections: IntradayCollection[];
}
export interface IntradayGap {
  fromMs: number;
  toMs: number;
  missingMinutes: number;
}
export interface IntradayChart {
  symbol: string;
  timeframe: IntradayChartTimeframe;
  bars: IntradayBar[];
  revision: string;
  gaps: IntradayGap[];
  totalBars: number;
  truncated: boolean;
}

export function intradayDate(endMs: number): string {
  return new Date(endMs + 9 * 3_600_000).toISOString().slice(0, 10);
}
export function intradayPeriodMs(period: IntradayPeriod): {
  fromMs: number;
  toMs: number;
} {
  return {
    fromMs: Date.parse(`${period.from}T00:00:00+09:00`),
    toMs: Date.parse(`${period.to}T23:59:59.999+09:00`),
  };
}
export function intradayRetentionDate(now = Date.now()): string {
  return intradayDate(now - INTRADAY_RETENTION_DAYS * 86_400_000);
}
