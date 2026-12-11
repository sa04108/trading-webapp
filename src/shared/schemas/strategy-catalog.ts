import { z } from "zod";

/** 플랫폼이 지원하는 3가지 독립 매매방식(전략 분류). */
export const STRATEGY_TRADING_MODES = [
  "STOCK_DAILY",
  "STOCK_INTRADAY",
  "CRYPTO",
] as const;

export type StrategyTradingMode = (typeof STRATEGY_TRADING_MODES)[number];

export const strategyTradingModeSchema = z.enum(STRATEGY_TRADING_MODES);

export const strategyTradingModeInfoSchema = z.object({
  code: strategyTradingModeSchema,
  label: z.string(),
  assetClass: z.enum(["STOCK", "CRYPTO"]),
  barInterval: z.enum(["DAILY", "INTRADAY"]),
  description: z.string(),
  backtestEndpoint: z.string(),
});

export type StrategyTradingModeInfo = z.infer<typeof strategyTradingModeInfoSchema>;

/** 외부 API 호출자가 3개 매매방식의 차이와 백테스트 엔드포인트를 즉시 식별할 수 있는 메타데이터. */
export const STRATEGY_TRADING_MODE_INFOS: readonly StrategyTradingModeInfo[] = [
  {
    code: "STOCK_DAILY",
    label: "주식 일봉",
    assetClass: "STOCK",
    barInterval: "DAILY",
    description:
      "국내 주식 일봉 기반 포트폴리오·종목 전략입니다. 주식 일봉 백테스트 엔드포인트에서만 사용할 수 있습니다.",
    backtestEndpoint: "/api/v1/backtests",
  },
  {
    code: "STOCK_INTRADAY",
    label: "주식 분봉",
    assetClass: "STOCK",
    barInterval: "INTRADAY",
    description:
      "국내 주식 당일 청산 분봉 단타 전략입니다. 주식 분봉 백테스트 엔드포인트에서만 사용할 수 있습니다.",
    backtestEndpoint: "/api/v1/intraday/runs",
  },
  {
    code: "CRYPTO",
    label: "코인",
    assetClass: "CRYPTO",
    barInterval: "INTRADAY",
    description:
      "24/7 업비트 KRW 현물 캔들 기반 전략입니다. 코인 백테스트 엔드포인트에서만 사용할 수 있습니다.",
    backtestEndpoint: "/api/v1/crypto/backtests",
  },
];

export function getStrategyTradingModeInfo(
  mode: StrategyTradingMode,
): StrategyTradingModeInfo {
  return STRATEGY_TRADING_MODE_INFOS.find((info) => info.code === mode)!;
}

export const strategyParameterFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  min: z.number(),
  max: z.number(),
  step: z.number().optional(),
  hint: z.string().optional(),
});

export const strategyCatalogItemSchema = z.object({
  id: z.string(),
  tradingMode: strategyTradingModeSchema,
  tradingModeLabel: z.string(),
  assetClass: z.enum(["STOCK", "CRYPTO"]),
  barInterval: z.enum(["DAILY", "INTRADAY"]),
  backtestEndpoint: z.string(),
  version: z.string(),
  name: z.string(),
  description: z.string(),
  requiresFundamentals: z.boolean().optional(),
  supportsRandomSeed: z.boolean().optional(),
  regime: z.string().optional(),
  defaultTimeframe: z.string().optional(),
  timeframes: z.array(z.string()).optional(),
  caution: z.string().optional(),
  entry: z.string().optional(),
  exit: z.string().optional(),
  defaults: z.record(z.string(), z.number()).optional(),
  fields: z.array(strategyParameterFieldSchema).optional(),
});

export type StrategyCatalogItem = z.infer<typeof strategyCatalogItemSchema>;

export const strategyCatalogResponseSchema = z.object({
  tradingModes: z.array(strategyTradingModeInfoSchema),
  strategies: z.array(strategyCatalogItemSchema),
});

export type StrategyCatalogResponse = z.infer<typeof strategyCatalogResponseSchema>;

export const strategyParameterSchemaResponseSchema = z.object({
  strategyId: z.string(),
  tradingMode: strategyTradingModeSchema,
  tradingModeLabel: z.string(),
  backtestEndpoint: z.string(),
  schema: z.record(z.string(), z.unknown()),
});

export type StrategyParameterSchemaResponse = z.infer<
  typeof strategyParameterSchemaResponseSchema
>;
