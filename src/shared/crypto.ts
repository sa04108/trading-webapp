import { z } from "zod";
import { isoDateSchema } from "./schemas/backtest-request.js";

/** 코인 트레이딩 지원 캔들 주기. */
export const CRYPTO_TIMEFRAMES = ["5m", "15m", "1h", "4h", "1d"] as const;
export type CryptoTimeframe = (typeof CRYPTO_TIMEFRAMES)[number];

export const CRYPTO_TIMEFRAME_MINUTES: Readonly<Record<CryptoTimeframe, number>> = {
  "5m": 5,
  "15m": 15,
  "1h": 60,
  "4h": 240,
  "1d": 1440,
};

export const CRYPTO_TIMEFRAME_MS: Readonly<Record<CryptoTimeframe, number>> = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 240 * 60_000,
  "1d": 1440 * 60_000,
};

/**
 * 봉 주기별 최대 백테스트 기간(일).
 * 5분봉·1시간봉 모두 약 52,000봉 이내로 유지하면서 1시간봉 이상은 최대 6년(2,200일)까지 지원한다.
 */
export const CRYPTO_MAX_BACKTEST_DAYS_BY_TIMEFRAME: Readonly<Record<CryptoTimeframe, number>> = {
  "5m": 180,
  "15m": 365,
  "1h": 2200,
  "4h": 2200,
  "1d": 2200,
};

/** 지정된 봉 주기의 최대 백테스트 기간(일)을 반환한다. */
export function cryptoMaxBacktestDays(timeframe: CryptoTimeframe): number {
  return CRYPTO_MAX_BACKTEST_DAYS_BY_TIMEFRAME[timeframe];
}

export const CRYPTO_STRATEGY_IDS = [
  "crypto-donchian-breakout",
  "crypto-vol-target-trend",
  "crypto-squeeze-breakout",
  "crypto-btc-rs-breakout",
] as const;
export type CryptoStrategyId = (typeof CRYPTO_STRATEGY_IDS)[number];

/** 전략별 허용 봉 주기. UI 선택지와 서버 요청 검증이 동일한 기준을 공유한다. */
export const CRYPTO_STRATEGY_TIMEFRAMES: Readonly<
  Record<CryptoStrategyId, readonly CryptoTimeframe[]>
> = {
  "crypto-donchian-breakout": ["5m", "15m", "1h", "4h", "1d"],
  "crypto-vol-target-trend": ["1h", "4h", "1d"],
  "crypto-squeeze-breakout": ["1h", "4h"],
  "crypto-btc-rs-breakout": ["4h", "1d"],
};

export const cryptoMarketSchema = z
  .string()
  .max(24)
  .regex(/^KRW-[A-Z0-9]+$/, "원화 마켓 형식이 올바르지 않습니다");

export const cryptoTimeframeSchema = z.enum(CRYPTO_TIMEFRAMES);

/** 24/7 전략 공통 거래 제어·리스크 파라미터. */
const cryptoCommonRiskSchema = z.object({
  /** 회당 매수 자금 비중(%). 변동성 타깃 전략에서는 최대 투입 비중 상한으로 사용한다. */
  allocationPct: z.number().finite().min(10).max(100).default(80),
  /** 진입가 대비 손절 기준(%). */
  stopLossPct: z.number().finite().min(0.2).max(30).default(2),
  /** 진입가 대비 익절 기준(%). 0이면 고정 익절을 사용하지 않는다. */
  takeProfitPct: z.number().finite().min(0).max(100).default(6),
  /** 진입 후 최고가 대비 트레일링 스탑(%). 0이면 사용하지 않는다. */
  trailingStopPct: z.number().finite().min(0).max(30).default(2),
  /** 청산 후 동일 종목 재진입 대기 시간(분). */
  cooldownMinutes: z.number().int().min(0).max(1440).default(30),
  /** 최대 보유 시간(분). 0이면 시간 제한 없이 전략/리스크 청산만 적용한다. */
  maxHoldingMinutes: z.number().int().min(0).max(10_080).default(1440),
  /** UTC 일자 기준 일일 손실 한도(%). 도달 시 당일 신규 진입을 중단한다. 0이면 비활성. */
  dailyLossLimitPct: z.number().finite().min(0).max(50).default(4),
  /** 직전 확정 UTC 일봉 기준 KRW-BTC N일 EMA 위에서만 신규 진입을 허용한다. 0이면 비활성. */
  btcRegimeEmaDays: z.number().int().min(0).max(200).default(0),
});

export const cryptoDonchianParamsSchema = cryptoCommonRiskSchema.extend({
  breakoutBars: z.number().int().min(5).max(120).default(30),
  exitChannelBars: z.number().int().min(3).max(60).default(20),
  breakoutBps: z.number().finite().min(0).max(200).default(100),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(2),
  trendEmaBars: z.number().int().min(0).max(240).default(200),
});

export const cryptoVolTargetTrendParamsSchema = cryptoCommonRiskSchema.extend({
  fastEmaBars: z.number().int().min(3).max(60).default(20),
  slowEmaBars: z.number().int().min(10).max(200).default(100),
  atrBars: z.number().int().min(5).max(60).default(28),
  /** 목표 일일 변동성(%). 최근 ATR 변동성이 커질수록 투입 비중을 낮춘다. */
  targetDailyVolPct: z.number().finite().min(0.5).max(10).default(2),
  /** 변동성 급등 시에도 유지할 최소 매수 비중(%). */
  minAllocationPct: z.number().finite().min(5).max(100).default(20),
  allocationPct: z.number().finite().min(10).max(100).default(90),
  stopLossPct: z.number().finite().min(0.2).max(30).default(4),
  takeProfitPct: z.number().finite().min(0).max(100).default(0),
  trailingStopPct: z.number().finite().min(0).max(30).default(4),
  cooldownMinutes: z.number().int().min(0).max(1440).default(240),
  maxHoldingMinutes: z.number().int().min(0).max(10_080).default(0),
  dailyLossLimitPct: z.number().finite().min(0).max(50).default(5),
  btcRegimeEmaDays: z.number().int().min(0).max(200).default(0),
});

export const cryptoSqueezeBreakoutParamsSchema = cryptoCommonRiskSchema.extend({
  bandBars: z.number().int().min(10).max(60).default(30),
  bbStdDev: z.number().finite().min(1).max(3.5).default(2.5),
  kcAtrMult: z.number().finite().min(0.5).max(3.5).default(1.5),
  /** 돌파 직전 몇 봉 이내에 변동성 압축(스퀴즈)이 발생했는지 확인한다. */
  squeezeLookbackBars: z.number().int().min(1).max(24).default(6),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(1.8),
  trendEmaBars: z.number().int().min(0).max(240).default(200),
  allocationPct: z.number().finite().min(10).max(100).default(80),
  stopLossPct: z.number().finite().min(0.2).max(30).default(3),
  takeProfitPct: z.number().finite().min(0).max(100).default(8),
  trailingStopPct: z.number().finite().min(0).max(30).default(3),
  cooldownMinutes: z.number().int().min(0).max(1440).default(240),
  maxHoldingMinutes: z.number().int().min(0).max(10_080).default(5760),
  dailyLossLimitPct: z.number().finite().min(0).max(50).default(4),
  btcRegimeEmaDays: z.number().int().min(0).max(200).default(0),
});

export const cryptoBtcRsBreakoutParamsSchema = cryptoCommonRiskSchema.extend({
  rsBreakoutBars: z.number().int().min(5).max(120).default(36),
  rsExitBars: z.number().int().min(3).max(60).default(12),
  rsBreakoutBps: z.number().finite().min(0).max(200).default(100),
  /** 동일 타임프레임 KRW-BTC 추세 확인 EMA(봉). 0이면 비활성. */
  btcTrendEmaBars: z.number().int().min(0).max(240).default(50),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(1),
  allocationPct: z.number().finite().min(10).max(100).default(70),
  stopLossPct: z.number().finite().min(0.2).max(30).default(3),
  takeProfitPct: z.number().finite().min(0).max(100).default(10),
  trailingStopPct: z.number().finite().min(0).max(30).default(3),
  cooldownMinutes: z.number().int().min(0).max(1440).default(240),
  maxHoldingMinutes: z.number().int().min(0).max(10_080).default(5760),
  dailyLossLimitPct: z.number().finite().min(0).max(50).default(4),
  btcRegimeEmaDays: z.number().int().min(0).max(200).default(50),
});

/** 전략별 파라미터 JSON Schema 생성에 공용으로 쓰는 코인 파라미터 스키마 맵. */
export const CRYPTO_PARAMETER_SCHEMAS = {
  "crypto-donchian-breakout": cryptoDonchianParamsSchema,
  "crypto-vol-target-trend": cryptoVolTargetTrendParamsSchema,
  "crypto-squeeze-breakout": cryptoSqueezeBreakoutParamsSchema,
  "crypto-btc-rs-breakout": cryptoBtcRsBreakoutParamsSchema,
} as const satisfies Readonly<Record<CryptoStrategyId, z.ZodType>>;

export const cryptoExecutionSchema = z.object({
  /** 업비트 KRW 마켓 기본 수수료 5bps (0.05%). */
  feeBps: z.number().finite().min(0).max(500).default(5),
  /** 보수적 슬리피지 가정(bps). */
  slippageBps: z.number().finite().min(0).max(500).default(5),
  /** 직전 확정 봉 거래대금 대비 최대 주문 참여율(%). */
  maxParticipationPct: z.number().finite().min(0.5).max(100).default(10),
});

/** 코인 포트폴리오 백테스트 최대 총 봉 수 예산 (자식 프로세스 384MiB 메모리 한도 보호). */
export const CRYPTO_PORTFOLIO_MAX_TOTAL_BARS = 600_000;

const baseRequestFields = {
  /** 단일 종목(SINGLE) 또는 다종목 포트폴리오(PORTFOLIO) 실행 모드. */
  mode: z.enum(["SINGLE", "PORTFOLIO"]).default("SINGLE"),
  /** 단일 모드 대상 마켓. 포트폴리오 모드에서는 대표 마켓(보통 markets[0])을 기록한다. */
  market: cryptoMarketSchema,
  /** 포트폴리오 모드 대상 마켓 목록(2~30개, 중복 불가). */
  markets: z.array(cryptoMarketSchema).min(2).max(30).optional(),
  /** 포트폴리오 동시 보유 최대 종목 수(기본 5). */
  maxPositions: z.number().int().min(1).max(20).optional(),
  /** 포트폴리오 종목당 최대 투입 비중(%)(기본 20). */
  maxPositionWeightPct: z.number().finite().min(5).max(100).optional(),
  timeframe: cryptoTimeframeSchema,
  startDate: isoDateSchema,
  endDate: isoDateSchema,
  initialCash: z.number().finite().min(10_000).max(1e15).default(10_000_000),
  execution: cryptoExecutionSchema.default({
    feeBps: 5,
    slippageBps: 5,
    maxParticipationPct: 10,
  }),
};

const rawCryptoBacktestRequestSchema = z.discriminatedUnion("strategyId", [
  z.object({
    ...baseRequestFields,
    strategyId: z.literal("crypto-donchian-breakout"),
    parameters: cryptoDonchianParamsSchema,
  }),
  z.object({
    ...baseRequestFields,
    strategyId: z.literal("crypto-vol-target-trend"),
    parameters: cryptoVolTargetTrendParamsSchema,
  }),
  z.object({
    ...baseRequestFields,
    strategyId: z.literal("crypto-squeeze-breakout"),
    parameters: cryptoSqueezeBreakoutParamsSchema,
  }),
  z.object({
    ...baseRequestFields,
    strategyId: z.literal("crypto-btc-rs-breakout"),
    parameters: cryptoBtcRsBreakoutParamsSchema,
  }),
]);

type RawCryptoBacktestInput = z.infer<typeof rawCryptoBacktestRequestSchema>;

function validateCryptoStrategyInvariants(input: RawCryptoBacktestInput, ctx: z.RefinementCtx): void {
  const allowedTimeframes = CRYPTO_STRATEGY_TIMEFRAMES[input.strategyId];
  if (!allowedTimeframes.includes(input.timeframe)) {
    ctx.addIssue({
      code: "custom",
      path: ["timeframe"],
      message: `이 전략은 ${allowedTimeframes.join(", ")} 봉 주기만 지원합니다`,
    });
  }
  if (
    input.strategyId === "crypto-donchian-breakout" &&
    input.parameters.exitChannelBars >= input.parameters.breakoutBars
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["parameters", "exitChannelBars"],
      message: "청산 채널 기간은 돌파 채널 기간보다 짧아야 합니다",
    });
  }
  if (input.strategyId === "crypto-vol-target-trend") {
    if (input.parameters.fastEmaBars >= input.parameters.slowEmaBars) {
      ctx.addIssue({
        code: "custom",
        path: ["parameters", "fastEmaBars"],
        message: "단기 EMA 기간은 장기 EMA 기간보다 짧아야 합니다",
      });
    }
    if (input.parameters.minAllocationPct > input.parameters.allocationPct) {
      ctx.addIssue({
        code: "custom",
        path: ["parameters", "minAllocationPct"],
        message: "최소 매수 비중은 회당 매수 비중 상한보다 클 수 없습니다",
      });
    }
  }
  if (input.mode === "PORTFOLIO") {
    if (!input.markets || input.markets.length < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["markets"],
        message: "포트폴리오 모드는 최소 2개 이상의 마켓을 지정해야 합니다",
      });
    } else if (new Set(input.markets).size !== input.markets.length) {
      ctx.addIssue({
        code: "custom",
        path: ["markets"],
        message: "포트폴리오 마켓 목록에 중복 종목이 있습니다",
      });
    }
  }
  if (input.strategyId === "crypto-btc-rs-breakout") {
    const targets = input.mode === "PORTFOLIO" && input.markets?.length ? input.markets : [input.market];
    if (targets.includes("KRW-BTC")) {
      ctx.addIssue({
        code: "custom",
        path: [input.mode === "PORTFOLIO" ? "markets" : "market"],
        message: "BTC 상대강도 돌파 전략은 KRW-BTC 외의 알트코인 마켓에서 사용할 수 있습니다",
      });
    }
    if (input.parameters.rsExitBars >= input.parameters.rsBreakoutBars) {
      ctx.addIssue({
        code: "custom",
        path: ["parameters", "rsExitBars"],
        message: "상대강도 청산 채널 기간은 돌파 채널 기간보다 짧아야 합니다",
      });
    }
  }
}

export const cryptoBacktestRequestSchema = rawCryptoBacktestRequestSchema.superRefine((input, ctx) => {
  if (input.startDate > input.endDate) {
    ctx.addIssue({
      code: "custom",
      path: ["endDate"],
      message: "종료일은 시작일보다 빠를 수 없습니다",
    });
  }
  const days =
    Math.floor((Date.parse(`${input.endDate}T00:00:00Z`) - Date.parse(`${input.startDate}T00:00:00Z`)) / 86_400_000) +
    1;
  const maxDays = cryptoMaxBacktestDays(input.timeframe);
  if (days > maxDays) {
    ctx.addIssue({
      code: "custom",
      path: ["endDate"],
      message: `${input.timeframe} 백테스트 기간은 최대 ${maxDays.toLocaleString("ko-KR")}일입니다`,
    });
  }
  if (input.mode === "PORTFOLIO" && input.markets?.length) {
    const barsPerMarket = Math.ceil((Math.max(1, days) * 1440) / CRYPTO_TIMEFRAME_MINUTES[input.timeframe]);
    if (barsPerMarket * input.markets.length > CRYPTO_PORTFOLIO_MAX_TOTAL_BARS) {
      ctx.addIssue({
        code: "custom",
        path: ["markets"],
        message: `포트폴리오 총 봉 수가 한도(${CRYPTO_PORTFOLIO_MAX_TOTAL_BARS.toLocaleString("ko-KR")}봉)를 초과합니다. 종목 수나 기간을 줄이거나 더 긴 봉 주기를 선택하세요`,
      });
    }
  }
  validateCryptoStrategyInvariants(input, ctx);
});

/** 요청에서 실제 실행 대상 마켓 목록을 반환한다. */
export function cryptoRequestMarkets(
  request: Pick<CryptoBacktestRequest, "mode" | "market" | "markets">,
): string[] {
  return request.mode === "PORTFOLIO" && request.markets?.length
    ? [...request.markets]
    : [request.market];
}

/** DB 저장용 대표 마켓 키를 반환한다. */
export function cryptoStoredMarketKey(
  request: Pick<CryptoBacktestRequest, "mode" | "market" | "markets">,
): string {
  return request.mode === "PORTFOLIO" && request.markets?.length
    ? `PORTFOLIO(${request.markets.length})`
    : request.market;
}

/** 화면 표시용 대상 마켓 요약을 반환한다. */
export function cryptoRequestTargetLabel(
  request: Pick<CryptoBacktestRequest, "mode" | "market" | "markets">,
): string {
  return request.mode === "PORTFOLIO" && request.markets?.length
    ? `포트폴리오 ${request.markets.length}종목 (${request.markets.slice(0, 3).join(", ")}${request.markets.length > 3 ? " 외" : ""})`
    : request.market;
}

export type CryptoBacktestRequest = z.infer<typeof cryptoBacktestRequestSchema>;
export type CryptoDonchianParams = z.infer<typeof cryptoDonchianParamsSchema>;
export type CryptoVolTargetTrendParams = z.infer<typeof cryptoVolTargetTrendParamsSchema>;
export type CryptoSqueezeBreakoutParams = z.infer<typeof cryptoSqueezeBreakoutParamsSchema>;
export type CryptoBtcRsBreakoutParams = z.infer<typeof cryptoBtcRsBreakoutParamsSchema>;

/** 업비트 원화 마켓 종목 정보. */
export interface UpbitKrwMarket {
  market: string;
  koreanName: string;
  englishName: string;
  warning: boolean;
}

/** 확정된 업비트 캔들 [startMs, endMs). */
export const cryptoCandleSchema = z.object({
  market: cryptoMarketSchema,
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  open: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
  turnover: z.number().finite().nonnegative(),
});
export type CryptoCandle = z.infer<typeof cryptoCandleSchema>;

export const CRYPTO_SIGNAL_REASONS = [
  "DONCHIAN_BREAKOUT",
  "DONCHIAN_EXIT",
  "TREND_EMA_ENTRY",
  "TREND_EMA_EXIT",
  "SQUEEZE_BREAKOUT",
  "SQUEEZE_EXIT",
  "BTC_RS_BREAKOUT",
  "BTC_RS_EXIT",
  "STOP_LOSS",
  "TRAILING_STOP",
  "TAKE_PROFIT",
  "MAX_HOLD",
] as const;
export type CryptoSignalReason = (typeof CRYPTO_SIGNAL_REASONS)[number];

export const cryptoTradeSchema = z.object({
  id: z.string().min(1),
  signalAtMs: z.number().int().positive(),
  filledAtMs: z.number().int().positive(),
  market: cryptoMarketSchema,
  side: z.enum(["BUY", "SELL"]),
  quantity: z.number().finite().positive(),
  price: z.number().finite().positive(),
  fee: z.number().finite().nonnegative(),
  reason: z.enum(CRYPTO_SIGNAL_REASONS),
  /** 매도 체결 시 실현 손익(수수료 포함). 매수 체결은 null. */
  pnl: z.number().finite().nullable(),
});
export type CryptoTrade = z.infer<typeof cryptoTradeSchema>;

export const cryptoCostScenarioSchema = z.object({
  feeBps: z.number().finite().min(0),
  slippageBps: z.number().finite().min(0),
  totalReturn: z.number().finite(),
  maxDrawdown: z.number().finite().min(0).max(1),
  sharpe: z.number().finite().nullable(),
  completedTrades: z.number().int().nonnegative(),
  winRate: z.number().finite().min(0).max(1),
  totalFees: z.number().finite().nonnegative(),
});
export type CryptoCostScenario = z.infer<typeof cryptoCostScenarioSchema>;

export const cryptoCostSensitivitySchema = z.object({
  gross: cryptoCostScenarioSchema,
  net: cryptoCostScenarioSchema,
  doubleSlippage: cryptoCostScenarioSchema,
});
export type CryptoCostSensitivity = z.infer<typeof cryptoCostSensitivitySchema>;

export const cryptoBacktestResultSchema = z.object({
  equityCurve: z.array(z.object({ tsMs: z.number().int().positive(), equity: z.number().finite().nonnegative() })).min(1),
  trades: z.array(cryptoTradeSchema),
  totalReturn: z.number().finite(),
  /** 최대 낙폭(0 이상 1 이하 비율, 예: 0.12 = 12% 하락). */
  maxDrawdown: z.number().finite().min(0).max(1),
  finalEquity: z.number().finite().nonnegative(),
  completedTrades: z.number().int().nonnegative(),
  winningTrades: z.number().int().nonnegative(),
  winRate: z.number().finite().min(0).max(1),
  totalFees: z.number().finite().nonnegative(),
  processedBars: z.number().int().nonnegative(),
  warnings: z.array(z.string().max(300)),
  /** UTC 일별 마크투마켓 수익률 기반 연율화 Sharpe(365일 기준, 무위험 0%). 기존 저장 결과 호환을 위해 선택 필드다. */
  sharpe: z.number().finite().nullable().optional(),
  /** 실제 체결이 발생한 UTC 일수. */
  activeDays: z.number().int().nonnegative().optional(),
  /** 확정 캔들이 관측된 UTC 일수. */
  evaluatedDays: z.number().int().nonnegative().optional(),
  /** 동일 캔들·파라미터 기준 비용 전(Gross) / 기본(Net) / 슬리피지 2배 비교 결과. */
  costSensitivity: cryptoCostSensitivitySchema.optional(),
});
export type CryptoBacktestResult = z.infer<typeof cryptoBacktestResultSchema>;

export type CryptoRunStatus = "COLLECTING" | "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface CryptoRunSummary {
  id: string;
  request: CryptoBacktestRequest;
  status: CryptoRunStatus;
  strategyVersion: string;
  createdAtMs: number;
  updatedAtMs: number;
  error: string | null;
  metrics: {
    totalReturn: number;
    maxDrawdown: number;
    completedTrades: number;
    winRate: number;
    sharpe?: number | null;
  } | null;
}

export interface CryptoRunDetail extends CryptoRunSummary {
  datasetHash: string | null;
  result: CryptoBacktestResult | null;
}

/** 코인 모의투자 다중 계좌 프리셋 생성 요청 스키마(백테스트 ID 기반 또는 직접 설정). */
export const cryptoPaperCreateSchema = z.union([
  z
    .object({
      sourceRunId: z.uuid(),
      title: z.string().trim().max(80).optional(),
      initialCash: z.number().finite().min(10_000).max(1e15).optional(),
    })
    .strict(),
  z
    .object({
      request: cryptoBacktestRequestSchema,
      title: z.string().trim().max(80).optional(),
      initialCash: z.number().finite().min(10_000).max(1e15).optional(),
      sourceRunId: z.uuid().nullable().optional(),
    })
    .strict(),
]);

/** OFF 상태 코인 모의투자 설정 수정 요청 스키마. */
export const cryptoPaperUpdateSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    request: cryptoBacktestRequestSchema,
    title: z.string().trim().max(80).optional(),
    initialCash: z.number().finite().min(10_000).max(1e15).optional(),
  })
  .strict();

export const cryptoPaperActiveSchema = z
  .object({
    active: z.boolean(),
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const cryptoPaperTitleSchema = z
  .object({
    title: z.string().trim().min(1).max(80),
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const cryptoPaperVersionSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    targetVersion: z.string().min(1).max(128),
  })
  .strict();

export interface CryptoPaperHolding {
  market: string;
  quantity: number;
  averagePrice: number;
  cost: number;
  lastPrice: number;
  enteredAtMs: number;
  highestPrice: number;
}

export type CryptoPaperStatus = "ACTIVE" | "INACTIVE" | "ERROR";

export interface CryptoPaperAccountSummary {
  id: string;
  title: string;
  status: CryptoPaperStatus;
  active: boolean;
  market: string;
  timeframe: CryptoTimeframe;
  strategyId: CryptoStrategyId;
  strategyVersion: string;
  initialCash: number;
  equity: number;
  totalReturnPct: number;
  error: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CryptoPaperEvent {
  id: number;
  severity: "INFO" | "WARNING" | "ERROR";
  message: string;
  createdAtMs: number;
}

export interface CryptoPaperAccountDetail extends CryptoPaperAccountSummary {
  sourceRunId: string | null;
  latestStrategyVersion: string;
  versionUpdateBlocker: string | null;
  /** OFF 상태이며 첫 체결·보유 포지션이 없어 초기 모의자금을 변경할 수 있는지 여부. */
  canEditInitialCash: boolean;
  /** OFF 상태이며 보유 포지션이 없어 전략·종목·봉 주기를 변경할 수 있는지 여부. */
  canChangeTarget: boolean;
  revision: number;
  request: CryptoBacktestRequest;
  cash: number;
  realizedPnl: number;
  unrealizedPnl: number;
  holding: CryptoPaperHolding | null;
  /** 포트폴리오 모드를 포함한 전체 보유 포지션 목록. */
  holdings?: CryptoPaperHolding[];
  trades: CryptoTrade[];
  events: CryptoPaperEvent[];
  lastBarMs: number | null;
  valuedAtMs: number | null;
  warning: string | null;
}
