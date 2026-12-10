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

/** 1단계 최대 백테스트 기간(일). 5분봉 기준 약 51,840봉 이내로 제한한다. */
export const CRYPTO_MAX_BACKTEST_DAYS = 180;

export const CRYPTO_STRATEGY_IDS = [
  "crypto-donchian-breakout",
  "crypto-vol-target-trend",
  "crypto-squeeze-breakout",
  "crypto-btc-rs-breakout",
] as const;
export type CryptoStrategyId = (typeof CRYPTO_STRATEGY_IDS)[number];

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
  breakoutBars: z.number().int().min(5).max(120).default(40),
  exitChannelBars: z.number().int().min(3).max(60).default(10),
  breakoutBps: z.number().finite().min(0).max(200).default(10),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(2),
  trendEmaBars: z.number().int().min(0).max(240).default(200),
});

export const cryptoVolTargetTrendParamsSchema = cryptoCommonRiskSchema.extend({
  fastEmaBars: z.number().int().min(3).max(60).default(12),
  slowEmaBars: z.number().int().min(10).max(200).default(36),
  atrBars: z.number().int().min(5).max(60).default(14),
  /** 목표 일일 변동성(%). 최근 ATR 변동성이 커질수록 투입 비중을 낮춘다. */
  targetDailyVolPct: z.number().finite().min(0.5).max(10).default(2),
  /** 변동성 급등 시에도 유지할 최소 매수 비중(%). */
  minAllocationPct: z.number().finite().min(5).max(100).default(20),
});

export const cryptoSqueezeBreakoutParamsSchema = cryptoCommonRiskSchema.extend({
  bandBars: z.number().int().min(10).max(60).default(20),
  bbStdDev: z.number().finite().min(1).max(3.5).default(2),
  kcAtrMult: z.number().finite().min(0.5).max(3.5).default(1.5),
  /** 돌파 직전 몇 봉 이내에 변동성 압축(스퀴즈)이 발생했는지 확인한다. */
  squeezeLookbackBars: z.number().int().min(1).max(24).default(6),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(1.8),
  trendEmaBars: z.number().int().min(0).max(240).default(100),
});

export const cryptoBtcRsBreakoutParamsSchema = cryptoCommonRiskSchema.extend({
  rsBreakoutBars: z.number().int().min(5).max(120).default(36),
  rsExitBars: z.number().int().min(3).max(60).default(12),
  rsBreakoutBps: z.number().finite().min(0).max(200).default(20),
  /** 동일 타임프레임 KRW-BTC 추세 확인 EMA(봉). 0이면 비활성. */
  btcTrendEmaBars: z.number().int().min(0).max(240).default(50),
  volumeBars: z.number().int().min(5).max(120).default(20),
  volumeMultiplier: z.number().finite().min(0.5).max(10).default(1.8),
});

export const cryptoExecutionSchema = z.object({
  /** 업비트 KRW 마켓 기본 수수료 5bps (0.05%). */
  feeBps: z.number().finite().min(0).max(500).default(5),
  /** 보수적 슬리피지 가정(bps). */
  slippageBps: z.number().finite().min(0).max(500).default(5),
  /** 직전 확정 봉 거래대금 대비 최대 주문 참여율(%). */
  maxParticipationPct: z.number().finite().min(0.5).max(100).default(10),
});

const baseRequestFields = {
  /** 1단계는 단일 종목 지정형이며 향후 2단계 하이브리드 확장을 위해 모드를 명시한다. */
  mode: z.literal("SINGLE").default("SINGLE"),
  market: cryptoMarketSchema,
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
  if (input.strategyId === "crypto-btc-rs-breakout") {
    if (input.market === "KRW-BTC") {
      ctx.addIssue({
        code: "custom",
        path: ["market"],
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
  if (days > CRYPTO_MAX_BACKTEST_DAYS) {
    ctx.addIssue({
      code: "custom",
      path: ["endDate"],
      message: `백테스트 기간은 최대 ${CRYPTO_MAX_BACKTEST_DAYS}일입니다`,
    });
  }
  validateCryptoStrategyInvariants(input, ctx);
});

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

/** 다중 블록 분할 평가 최대 기간(일, 약 6년). */
export const CRYPTO_MAX_BLOCK_EVALUATION_DAYS = 2200;

const blockDaysField = z
  .number()
  .int()
  .min(30)
  .max(CRYPTO_MAX_BACKTEST_DAYS)
  .default(CRYPTO_MAX_BACKTEST_DAYS);

export const cryptoBlockEvaluationRequestSchema = z
  .discriminatedUnion("strategyId", [
    z.object({
      ...baseRequestFields,
      strategyId: z.literal("crypto-donchian-breakout"),
      parameters: cryptoDonchianParamsSchema,
      /** 블록 1개당 기간(일). 기본 180일. */
      blockDays: blockDaysField,
    }),
    z.object({
      ...baseRequestFields,
      strategyId: z.literal("crypto-vol-target-trend"),
      parameters: cryptoVolTargetTrendParamsSchema,
      blockDays: blockDaysField,
    }),
    z.object({
      ...baseRequestFields,
      strategyId: z.literal("crypto-squeeze-breakout"),
      parameters: cryptoSqueezeBreakoutParamsSchema,
      blockDays: blockDaysField,
    }),
    z.object({
      ...baseRequestFields,
      strategyId: z.literal("crypto-btc-rs-breakout"),
      parameters: cryptoBtcRsBreakoutParamsSchema,
      blockDays: blockDaysField,
    }),
  ])
  .superRefine((input, ctx) => {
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
    if (days > CRYPTO_MAX_BLOCK_EVALUATION_DAYS) {
      ctx.addIssue({
        code: "custom",
        path: ["endDate"],
        message: `다중 블록 평가 기간은 최대 ${CRYPTO_MAX_BLOCK_EVALUATION_DAYS}일입니다`,
      });
    }
    validateCryptoStrategyInvariants(input, ctx);
  });
export type CryptoBlockEvaluationRequest = z.infer<typeof cryptoBlockEvaluationRequestSchema>;

export interface CryptoDateBlock {
  index: number;
  startDate: string;
  endDate: string;
  days: number;
}

/** [startDate, endDate] 구간을 연속된 비중복 블록(최대 blockDays일)으로 분할한다. */
export function splitCryptoDateBlocks(
  startDate: string,
  endDate: string,
  blockDays = CRYPTO_MAX_BACKTEST_DAYS,
): CryptoDateBlock[] {
  const dayMs = 86_400_000;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs || blockDays < 1) {
    return [];
  }
  const blocks: CryptoDateBlock[] = [];
  let cursor = startMs;
  let index = 1;
  while (cursor <= endMs) {
    const blockEnd = Math.min(endMs, cursor + (blockDays - 1) * dayMs);
    const days = Math.floor((blockEnd - cursor) / dayMs) + 1;
    blocks.push({
      index,
      startDate: new Date(cursor).toISOString().slice(0, 10),
      endDate: new Date(blockEnd).toISOString().slice(0, 10),
      days,
    });
    cursor = blockEnd + dayMs;
    index++;
  }
  return blocks;
}

export const cryptoBlockItemSchema = z.object({
  index: z.number().int().positive(),
  startDate: isoDateSchema,
  endDate: isoDateSchema,
  days: z.number().int().positive(),
  totalReturn: z.number().finite(),
  grossReturn: z.number().finite(),
  doubleSlippageReturn: z.number().finite(),
  maxDrawdown: z.number().finite().min(0).max(1),
  sharpe: z.number().finite().nullable(),
  completedTrades: z.number().int().nonnegative(),
  winRate: z.number().finite().min(0).max(1),
  totalFees: z.number().finite().nonnegative(),
  processedBars: z.number().int().nonnegative(),
  evaluatedDays: z.number().int().nonnegative(),
});
export type CryptoBlockItem = z.infer<typeof cryptoBlockItemSchema>;

export const cryptoBlockEvaluationResultSchema = z.object({
  blocks: z.array(cryptoBlockItemSchema).min(1),
  blockCount: z.number().int().positive(),
  avgReturn: z.number().finite(),
  stdDevReturn: z.number().finite().nonnegative(),
  positiveBlocks: z.number().int().nonnegative(),
  worstDrawdown: z.number().finite().min(0).max(1),
  avgTrades: z.number().finite().nonnegative(),
  avgGrossReturn: z.number().finite(),
  avgDoubleSlippageReturn: z.number().finite(),
  doubleSlippageBps: z.number().finite().min(0),
});
export type CryptoBlockEvaluationResult = z.infer<typeof cryptoBlockEvaluationResultSchema>;

export type CryptoBlockEvaluationStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface CryptoBlockEvaluationSummary {
  id: string;
  request: CryptoBlockEvaluationRequest;
  strategyVersion: string;
  status: CryptoBlockEvaluationStatus;
  completedBlocks: number;
  totalBlocks: number;
  createdAtMs: number;
  updatedAtMs: number;
  error: string | null;
  summary: {
    blockCount: number;
    avgReturn: number;
    stdDevReturn: number;
    positiveBlocks: number;
    worstDrawdown: number;
    avgTrades: number;
    avgGrossReturn: number;
    avgDoubleSlippageReturn: number;
  } | null;
}

export interface CryptoBlockEvaluationDetail extends CryptoBlockEvaluationSummary {
  result: CryptoBlockEvaluationResult | null;
}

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

/** 코인 모의투자 다중 계좌 프리셋 요청 스키마. */
export const cryptoPaperCreateSchema = z
  .object({
    sourceRunId: z.uuid(),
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
  revision: number;
  request: CryptoBacktestRequest;
  cash: number;
  realizedPnl: number;
  unrealizedPnl: number;
  holding: CryptoPaperHolding | null;
  trades: CryptoTrade[];
  events: CryptoPaperEvent[];
  lastBarMs: number | null;
  valuedAtMs: number | null;
  warning: string | null;
}
