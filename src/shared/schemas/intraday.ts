import { z } from "zod";

export const INTRADAY_STRATEGY_ID = "intraday-vwap-pullback-reclaim";
export const INTRADAY_STRATEGY_VERSION = "4.0.0";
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
/** 시세 표시 주기는 전략의 신호 주기와 별도로 확장한다. */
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
const riskParameters = {
  allocationPct: z.number().min(1).max(100),
  stopLossPct: z.number().min(0.1).max(50),
  takeProfitPct: z.number().min(0.1).max(100),
  // 이전 결과의 요청도 읽을 수 있도록 새 제어값은 선택 항목으로 보존한다.
  maxDailyEntries: z.number().int().min(1).max(10).optional(),
  cooldownMinutes: z.number().int().min(0).max(180).optional(),
  maxHoldingMinutes: z.number().int().min(5).max(380).optional(),
  // 최근 N거래일 장중 수익률(시가→종가) 합이 음수이면 신규 매수를 차단한다. 0은 미사용이다.
  intradayDriftLookbackDays: z.number().int().min(0).max(60).optional(),
};
const requestBase = z
  .object({
    mode: z.literal("intraday"),
    symbol: intradaySymbolSchema,
    period: intradayPeriodSchema,
    timeframe: intradayTimeframeSchema,
    initialCash: z.number().min(10_000).max(1_000_000_000),
    execution: z
      .object({
        holdingPolicy: z.enum(["DAY_ONLY", "ALLOW_OVERNIGHT"]),
        commissionBps: z.number().min(0).max(100),
        taxBps: z.number().min(0).max(100),
        slippageBps: z.number().min(0).max(100),
        latencyMs: z.number().int().min(1).max(60_000),
        orderExpiryMinutes: z.number().int().min(1).max(10),
        maxParticipationPct: z.number().min(0.1).max(10),
      })
      .strict(),
  })
  .strict();
const intradayEmaParamsSchema = z
  .object({
    ...riskParameters,
    fast: z.number().int().min(2).max(119),
    slow: z.number().int().min(3).max(120),
    volumePeriod: z.number().int().min(2).max(60).optional(),
    volumeMultiplier: z.number().min(1).max(5).optional(),
  })
  .strict()
  .refine(
    (p) => p.fast < p.slow,
    "단기 EMA는 장기 EMA보다 작아야 합니다.",
  );

const intradayOrbParamsSchema = z
  .object({
    ...riskParameters,
    openingMinutes: z.number().int().min(5).max(60),
    entryWindowMinutes: z.number().int().min(15).max(180),
    breakoutBps: z.number().min(0).max(100),
    volumeMultiplier: z.number().min(1).max(5),
  })
  .strict()
  .refine(
    (p) => p.openingMinutes < p.entryWindowMinutes,
    "진입 제한 시간은 시초 범위 형성 시간보다 길어야 합니다.",
  );

const intradayVwapReclaimParamsSchema = z
  .object({
    ...riskParameters,
    trendPeriod: z.number().int().min(3).max(120),
    volumePeriod: z.number().int().min(2).max(60),
    volumeMultiplier: z.number().min(1).max(5),
  })
  .strict();

const intradayBollingerRsiParamsSchema = z
  .object({
    ...riskParameters,
    bandPeriod: z.number().int().min(3).max(120),
    bandStdDev: z.number().min(1).max(3),
    rsiPeriod: z.number().int().min(2).max(60),
    oversold: z.number().min(5).max(45),
    recoveryBars: z.number().int().min(1).max(6).optional(),
  })
  .strict();

const intradayBreakoutSwingParamsSchema = z
  .object({
    ...riskParameters,
    breakoutDays: z.number().int().min(5).max(60),
    atrDays: z.number().int().min(5).max(60),
    stopAtrMultiplier: z.number().min(0.5).max(10),
    trailAtrMultiplier: z.number().min(0).max(10),
    trendMaDays: z.number().int().min(0).max(120),
    maxHoldingDays: z.number().int().min(0).max(60),
    cooldownDays: z.number().int().min(0).max(30),
    riskPerTradePercent: z.number().min(0.1).max(10),
  })
  .strict();

/** A1. VWAP 눌림 회복 (DAY_ONLY 고정, 5분봉 고정). */
const intradayVwapPullbackReclaimParamsSchema = z
  .object({
    entryStartMinutes: z.number().int().min(0).max(60),
    entryDeadlineMinutes: z.number().int().min(60).max(240),
    minExcursionPct: z.number().min(1).max(5),
    pullbackToleranceBps: z.number().min(0).max(100),
    maxDipFromHighPct: z.number().min(1).max(3),
    takeProfitPct: z.number().min(1).max(5),
    stopLossPct: z.number().min(0.5).max(2),
    maxHoldingMinutes: z.number().int().min(30).max(240),
    cooldownMinutes: z.number().int().min(0).max(180),
    allocationPct: z.number().min(10).max(100),
  })
  .strict()
  .refine(
    (p) => p.entryStartMinutes < p.entryDeadlineMinutes,
    "진입 마감 시각은 진입 시작 시각보다 늦어야 합니다.",
  );

/** A2. 오프닝 레인지 돌파 (DAY_ONLY 고정, 5분봉 고정). */
const intradayOpeningRangeBreakoutParamsSchema = z
  .object({
    openingMinutes: z
      .number()
      .int()
      .min(5)
      .max(30)
      .refine((n) => n % 5 === 0, "시초 범위 시간은 5분 단위여야 합니다."),
    breakoutBufferBps: z.number().min(0).max(50),
    minRangePct: z.number().min(0.5).max(2),
    maxRangePct: z.number().min(2).max(5),
    breakoutVolumeMultiple: z.number().min(1).max(3),
    entryDeadlineMinutes: z.number().int().min(30).max(180),
    takeProfitRangeMultiple: z.number().min(0.5).max(3),
    takeProfitPct: z.number().min(1).max(6),
    stopLossPct: z.number().min(0.5).max(2.5),
    maxHoldingMinutes: z.number().int().min(30).max(240),
    allocationPct: z.number().min(10).max(100),
  })
  .strict()
  .refine(
    (p) => p.openingMinutes < p.entryDeadlineMinutes,
    "진입 마감 시각은 시초 범위 형성 시간보다 늦어야 합니다.",
  )
  .refine(
    (p) => p.minRangePct < p.maxRangePct,
    "최소 레인지 폭은 최대 레인지 폭보다 작아야 합니다.",
  );

/** A3. 장중 급락 반등 (DAY_ONLY 고정, 5분봉 고정). */
const intradayDipReclaimParamsSchema = z
  .object({
    minExcursionPct: z.number().min(2).max(8),
    dipFromHighPct: z.number().min(3).max(6),
    entryDeadlineMinutes: z.number().int().min(120).max(330),
    takeProfitPct: z.number().min(1).max(5),
    stopLossPct: z.number().min(0.5).max(2),
    maxHoldingMinutes: z.number().int().min(30).max(240),
    cooldownMinutes: z.number().int().min(0).max(180),
    allocationPct: z.number().min(10).max(100),
  })
  .strict();

/** B1. 강세 마감 익일 지속 (ALLOW_OVERNIGHT 고정, 5분봉 고정). */
const intradayStrongCloseContinuationParamsSchema = z
  .object({
    dayReturnMinPct: z.number().min(1).max(8),
    closePositionMin: z.number().min(0.5).max(1),
    volumeLookbackDays: z.number().int().min(5).max(20),
    volumeSurgeMultiple: z.number().min(1).max(4),
    entryStartMinutes: z.number().int().min(300).max(365),
    exitDeadlineMinutes: z.number().int().min(10).max(60),
    takeProfitPct: z.number().min(0.5).max(4),
    gapStopPct: z.number().min(0.5).max(3),
    allocationPct: z.number().min(10).max(100),
  })
  .strict();

/** B2. 추세 눌림 스윙 (ALLOW_OVERNIGHT 고정, 5분봉 고정). */
const intradayTrendPullbackSwingParamsSchema = z
  .object({
    pullbackMinPct: z.number().min(2).max(10),
    pullbackMaxPct: z.number().min(6).max(20),
    entryStartMinutes: z.number().int().min(0).max(120),
    entryDeadlineMinutes: z.number().int().min(120).max(360),
    takeProfitPct: z.number().min(3).max(12),
    stopLossPct: z.number().min(1.5).max(5),
    trailingStopPct: z.number().min(2).max(8),
    maxHoldingDays: z.number().int().min(2).max(7),
    allocationPct: z.number().min(10).max(100),
  })
  .strict()
  .refine(
    (p) => p.pullbackMinPct < p.pullbackMaxPct,
    "최소 눌림 폭은 최대 눌림 폭보다 작아야 합니다.",
  )
  .refine(
    (p) => p.entryStartMinutes < p.entryDeadlineMinutes,
    "진입 마감 시각은 진입 시작 시각보다 늦어야 합니다.",
  );

/** B3. 변동성 확장 추종 스윙 (ALLOW_OVERNIGHT 고정, 5분봉 고정). */
const intradayVolatilityExpansionSwingParamsSchema = z
  .object({
    compressionRatio: z.number().min(0.4).max(1),
    rangeExpansionMultiple: z.number().min(1.1).max(2.5),
    entryStartMinutes: z.number().int().min(0).max(120),
    entryDeadlineMinutes: z.number().int().min(180).max(360),
    stopLossPct: z.number().min(1.5).max(5),
    trailingStopPct: z.number().min(2).max(8),
    maxHoldingDays: z.number().int().min(2).max(7),
    allocationPct: z.number().min(10).max(100),
  })
  .strict()
  .refine(
    (p) => p.entryStartMinutes < p.entryDeadlineMinutes,
    "진입 마감 시각은 진입 시작 시각보다 늦어야 합니다.",
  );

/** 폐기된 기존 분봉 5전략 ID 목록(저장 이력 역직렬화 전용). */
export const LEGACY_INTRADAY_STRATEGY_IDS = [
  "intraday-ema",
  "intraday-orb",
  "intraday-vwap-reclaim",
  "intraday-bollinger-rsi",
  "intraday-breakout-swing",
] as const;
export type LegacyIntradayStrategyId = (typeof LEGACY_INTRADAY_STRATEGY_IDS)[number];

/** 신규 실행을 허용하는 분봉 6전략 ID 목록. */
export const ACTIVE_INTRADAY_STRATEGY_IDS = [
  "intraday-vwap-pullback-reclaim",
  "intraday-opening-range-breakout",
  "intraday-dip-reclaim",
  "intraday-strong-close-continuation",
  "intraday-trend-pullback-swing",
  "intraday-volatility-expansion-swing",
] as const;
export type ActiveIntradayStrategyId = (typeof ACTIVE_INTRADAY_STRATEGY_IDS)[number];

/** 폐기된 분봉 전략 ID인지 판별한다. */
export function isLegacyIntradayStrategyId(
  id: string,
): id is LegacyIntradayStrategyId {
  return (LEGACY_INTRADAY_STRATEGY_IDS as readonly string[]).includes(id);
}

/** 전략별 파라미터 JSON Schema 생성과 검증에 공용으로 쓰는 활성 분봉 파라미터 스키마 맵. */
export const INTRADAY_PARAMETER_SCHEMAS = {
  "intraday-vwap-pullback-reclaim": intradayVwapPullbackReclaimParamsSchema,
  "intraday-opening-range-breakout": intradayOpeningRangeBreakoutParamsSchema,
  "intraday-dip-reclaim": intradayDipReclaimParamsSchema,
  "intraday-strong-close-continuation": intradayStrongCloseContinuationParamsSchema,
  "intraday-trend-pullback-swing": intradayTrendPullbackSwingParamsSchema,
  "intraday-volatility-expansion-swing": intradayVolatilityExpansionSwingParamsSchema,
} as const;

export const intradayRequestSchema = z
  .discriminatedUnion("strategyId", [
    requestBase.extend({
      strategyId: z.literal("intraday-vwap-pullback-reclaim"),
      parameters: intradayVwapPullbackReclaimParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-opening-range-breakout"),
      parameters: intradayOpeningRangeBreakoutParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-dip-reclaim"),
      parameters: intradayDipReclaimParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-strong-close-continuation"),
      parameters: intradayStrongCloseContinuationParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-trend-pullback-swing"),
      parameters: intradayTrendPullbackSwingParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-volatility-expansion-swing"),
      parameters: intradayVolatilityExpansionSwingParamsSchema,
    }),
    // 과거 저장 이력 역직렬화를 위해 폐기된 5전략 스키마를 유지한다.
    requestBase.extend({
      strategyId: z.literal("intraday-ema"),
      parameters: intradayEmaParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-orb"),
      parameters: intradayOrbParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-vwap-reclaim"),
      parameters: intradayVwapReclaimParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-bollinger-rsi"),
      parameters: intradayBollingerRsiParamsSchema,
    }),
    requestBase.extend({
      strategyId: z.literal("intraday-breakout-swing"),
      parameters: intradayBreakoutSwingParamsSchema,
    }),
  ])
  .superRefine((r, ctx) => {
    const minutes = Number.parseInt(r.timeframe, 10);
    if (
      r.strategyId === "intraday-orb" &&
      Math.floor(r.parameters.entryWindowMinutes / minutes) * minutes <=
        r.parameters.openingMinutes
    )
      ctx.addIssue({
        code: "custom",
        message:
          "시초 범위 형성 이후 진입 제한 시간 안에 신호 봉이 하나 이상 있어야 합니다.",
      });
    if (
      r.strategyId === "intraday-opening-range-breakout" &&
      Math.floor(r.parameters.entryDeadlineMinutes / minutes) * minutes <=
        r.parameters.openingMinutes
    )
      ctx.addIssue({
        code: "custom",
        message:
          "시초 범위 형성 이후 진입 마감 시간 안에 신호 봉이 하나 이상 있어야 합니다.",
      });
  });
export type IntradayRequest = z.infer<typeof intradayRequestSchema>;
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
export interface IntradaySignal {
  id: string;
  atMs: number;
  side: "BUY" | "SELL";
  reason:
    | "VWAP_PULLBACK"
    | "ORB_V2"
    | "DIP_RECLAIM"
    | "STRONG_CLOSE"
    | "TREND_PULLBACK"
    | "VOL_EXPANSION"
    | "GAP_STOP"
    | "TIME_EXIT"
    | "EMA"
    | "ORB"
    | "VWAP"
    | "BOLLINGER_RSI"
    | "BREAKOUT_SWING"
    | "STOP_LOSS"
    | "TRAILING_STOP"
    | "TAKE_PROFIT"
    | "DAY_EXIT"
    | "MAX_HOLD";
}
export interface IntradayFill {
  orderId: string;
  signalAtMs: number;
  eligibleAtMs: number;
  atMs: number;
  side: "BUY" | "SELL";
  qty: number;
  price: number;
  commission: number;
  tax: number;
  /** 체결가와 체결 봉 시가 차이에서 발생한 슬리피지·호가 반올림 비용이다. */
  slippage?: number;
  reason: IntradaySignal["reason"];
}
export interface IntradayOrderEvent {
  orderId: string;
  atMs: number;
  status: "EXPIRED" | "CANCELLED" | "UNFILLED";
  remainingQty: number;
  reason: string;
}
export interface IntradayEquity {
  endMs: number;
  equity: number;
  cash: number;
  quantity: number;
}
export interface IntradayDiagnostics {
  /** 가격·지표 조건은 충족했으나 거래량 조건에 미달해 탈락한 신호 횟수다. */
  volumeRejectedSignals: number;
  /** 최근 장중 수익률 필터에 의해 차단된 진입 신호 횟수다. */
  driftFilterRejectedSignals: number;
  /** ORB 시초 범위 분봉 누락으로 당일 진입을 생략한 거래일 수다. */
  orbIncompleteOpeningDays: number;
  /** 진입 마감·하루 한도·재진입 대기·포지션 보유 등으로 차단된 진입 신호 횟수다. */
  entryControlBlockedSignals: number;
  /** 자본변동(분할·병합 등)으로 포지션·지표를 보정한 횟수다. */
  corporateActionAdjustments?: number;
  /** 신호 봉 종가 대비 체결 시가 괴리(+0.5% 초과)로 취소된 진입 주문 횟수다. */
  chaseGuardBlocked?: number;
}
export interface IntradayResult {
  /** 이전 결과는 일별 관측 범위를 저장하지 않았으므로 이 필드가 없다. */
  dailyEvaluation?: import("./intraday-daily.js").IntradayDailyReport;
  /** v3.0.0부터 기록하는 진입 탈락·차단 진단 집계다. */
  diagnostics?: IntradayDiagnostics;
  executionVersion?: string;
  request: IntradayRequest;
  strategyVersion: string;
  dataRevision: string;
  quoteScope: "TOSS_UNSPECIFIED";
  adjusted: false;
  session: "09:00–15:20 Asia/Seoul" | "거래일별 개장–15:20 Asia/Seoul";
  fills: IntradayFill[];
  signals: IntradaySignal[];
  orderEvents: IntradayOrderEvent[];
  equity: IntradayEquity[];
  warnings: string[];
  processedBars: number;
  position: { quantity: number; averagePrice: number; lastPrice: number };
  metrics: {
    pnl: number;
    returnPct: number;
    totalCosts: number;
    /** 전체 체결의 매수·매도 수수료 합계다. */
    commissionCosts?: number;
    /** 전체 매도 체결의 거래세 합계다. */
    taxCosts?: number;
    /** 체결가와 체결 봉 시가 차이(슬리피지·호가 반올림) 합계다. */
    slippageCosts?: number;
    /** 고점 대비 최대 낙폭을 0 이하의 백분율로 기록한다. */
    maxDrawdownPct: number;
    /** 거래일말 자산을 기준으로 계산한 최대 낙폭이며 0 이하의 백분율이다. */
    dailyMaxDrawdownPct: number;
    sharpe: number | null;
    sharpeBasis?: import("./risk-free-rate.js").SharpeBasis;
    completedTrades: number;
    averageTradePnl: number | null;
    averageHoldingMinutes: number | null;
  };
}
export interface IntradayRun {
  id: string;
  request: IntradayRequest;
  status:
    | "QUEUED"
    | "PREPARING"
    | "RUNNING"
    | "COMPLETED"
    | "FAILED"
    | "CANCELLED";
  error: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  result?: IntradayResult;
}

/** 이력 목록에는 체결·자산 곡선을 전송하지 않고 필요한 지표만 포함한다. */
export interface IntradayRunSummary extends IntradayRun {
  symbolName: string | null;
  metrics: { returnPct: number; maxDrawdownPct: number; sharpe: number | null } | null;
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
/** 완전한 하루의 봉을 사용하는 백테스트는 부분 만료된 경계일 다음 날부터 허용한다. */
export function intradayFirstBacktestDate(now = Date.now()): string {
  return intradayDate(now - (INTRADAY_RETENTION_DAYS - 1) * 86_400_000);
}
