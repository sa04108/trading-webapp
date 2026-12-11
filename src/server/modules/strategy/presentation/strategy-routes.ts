import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { StrategyRegistry } from "../../../../runtime/modules/strategy/application/strategy-registry.js";
import { CRYPTO_PARAMETER_SCHEMAS } from "../../../../shared/crypto.js";
import { CRYPTO_STRATEGIES } from "../../../../shared/crypto-strategies.js";
import { INTRADAY_PARAMETER_SCHEMAS } from "../../../../shared/schemas/intraday.js";
import { INTRADAY_STRATEGIES } from "../../../../shared/schemas/intraday-strategies.js";
import {
  STRATEGY_TRADING_MODE_INFOS,
  getStrategyTradingModeInfo,
  strategyTradingModeSchema,
  type StrategyCatalogItem,
  type StrategyTradingMode,
} from "../../../../shared/schemas/strategy-catalog.js";

type PreHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<void>;

const strategyListQuerySchema = z
  .object({
    tradingMode: strategyTradingModeSchema.optional(),
  })
  .strict();

function modeFields(mode: StrategyTradingMode) {
  const info = getStrategyTradingModeInfo(mode);
  return {
    tradingMode: info.code,
    tradingModeLabel: info.label,
    assetClass: info.assetClass,
    barInterval: info.barInterval,
    backtestEndpoint: info.backtestEndpoint,
  };
}

/** 주식 일봉·주식 분봉·코인 3개 매매방식의 전략 카탈로그를 하나의 응답 규격으로 조합한다. */
function buildStrategyCatalog(
  registry: StrategyRegistry,
  tradingMode?: StrategyTradingMode,
): StrategyCatalogItem[] {
  const items: StrategyCatalogItem[] = [];

  if (!tradingMode || tradingMode === "STOCK_DAILY") {
    const common = modeFields("STOCK_DAILY");
    for (const strategy of registry.list()) {
      items.push({
        ...common,
        id: strategy.id,
        version: strategy.version,
        name: strategy.name,
        description: strategy.description,
        requiresFundamentals: strategy.requiresFundamentals,
        supportsRandomSeed: strategy.supportsRandomSeed,
      });
    }
  }

  if (!tradingMode || tradingMode === "STOCK_INTRADAY") {
    const common = modeFields("STOCK_INTRADAY");
    for (const strategy of INTRADAY_STRATEGIES) {
      items.push({
        ...common,
        id: strategy.id,
        version: strategy.version,
        name: strategy.name,
        description: strategy.description,
        regime: strategy.regime,
        defaultTimeframe: strategy.defaultTimeframe,
        timeframes: [...strategy.timeframes],
        caution: strategy.caution,
        entry: strategy.entry,
        exit: strategy.exit,
        defaults: { ...(strategy.defaults as Record<string, number>) },
        fields: strategy.fields.map((field) => ({ ...field })),
      });
    }
  }

  if (!tradingMode || tradingMode === "CRYPTO") {
    const common = modeFields("CRYPTO");
    for (const strategy of CRYPTO_STRATEGIES) {
      items.push({
        ...common,
        id: strategy.id,
        version: strategy.version,
        name: strategy.name,
        description: strategy.description,
        regime: strategy.regime,
        defaultTimeframe: strategy.defaultTimeframe,
        timeframes: [...strategy.timeframes],
        caution: strategy.caution,
        entry: strategy.entry,
        exit: strategy.exit,
        defaults: { ...strategy.defaults },
        fields: strategy.fields.map((field) => ({ ...field })),
      });
    }
  }

  return items;
}

function resolveStrategyParameterSchema(
  registry: StrategyRegistry,
  strategyId: string,
): {
  tradingMode: StrategyTradingMode;
  schema: Record<string, unknown>;
} | null {
  const dailySchema = registry.getParameterJsonSchema(strategyId);
  if (dailySchema) {
    return { tradingMode: "STOCK_DAILY", schema: dailySchema };
  }
  if (strategyId in INTRADAY_PARAMETER_SCHEMAS) {
    const zodSchema =
      INTRADAY_PARAMETER_SCHEMAS[
        strategyId as keyof typeof INTRADAY_PARAMETER_SCHEMAS
      ];
    return {
      tradingMode: "STOCK_INTRADAY",
      schema: z.toJSONSchema(zodSchema, { io: "input" }) as Record<
        string,
        unknown
      >,
    };
  }
  if (strategyId in CRYPTO_PARAMETER_SCHEMAS) {
    const zodSchema =
      CRYPTO_PARAMETER_SCHEMAS[
        strategyId as keyof typeof CRYPTO_PARAMETER_SCHEMAS
      ];
    return {
      tradingMode: "CRYPTO",
      schema: z.toJSONSchema(zodSchema, { io: "input" }) as Record<
        string,
        unknown
      >,
    };
  }
  return null;
}

export function registerStrategyRoutes(
  app: FastifyInstance,
  registry: StrategyRegistry,
  requireAuth: PreHandler,
): void {
  app.get("/strategies", { preHandler: requireAuth }, async (request, reply) => {
    const parsed = strategyListQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error:
          "tradingMode는 STOCK_DAILY, STOCK_INTRADAY, CRYPTO 중 하나여야 합니다.",
      });
    }
    return {
      tradingModes: STRATEGY_TRADING_MODE_INFOS,
      strategies: buildStrategyCatalog(registry, parsed.data.tradingMode),
    };
  });

  app.get(
    "/strategies/:strategyId/schema",
    { preHandler: requireAuth },
    async (request, reply) => {
      const { strategyId } = request.params as { strategyId: string };
      const resolved = resolveStrategyParameterSchema(registry, strategyId);
      if (!resolved) {
        return reply.code(404).send({ error: "전략을 찾을 수 없습니다" });
      }
      const info = getStrategyTradingModeInfo(resolved.tradingMode);
      return {
        strategyId,
        tradingMode: info.code,
        tradingModeLabel: info.label,
        backtestEndpoint: info.backtestEndpoint,
        schema: resolved.schema,
      };
    },
  );
}
