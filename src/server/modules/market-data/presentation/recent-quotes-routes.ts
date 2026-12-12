import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  QUOTE_TOP_PAGE_SIZE,
  quoteAssetFilterSchema,
  quoteAssetTypeSchema,
  quoteSymbolSchema,
  quoteTimeframeSchema,
} from "../../../../shared/schemas/recent-quotes.js";
import { RecentQuotesError, type RecentQuotesService } from "../application/recent-quotes-service.js";

const searchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(50),
    assetType: quoteAssetFilterSchema.default("all"),
  })
  .strict();

const candlesQuerySchema = z
  .object({
    symbol: quoteSymbolSchema,
    timeframe: quoteTimeframeSchema.default("1d"),
    beforeMs: z.coerce.number().int().positive().optional(),
  })
  .strict();

const tickerQuerySchema = z
  .object({
    symbol: quoteSymbolSchema,
  })
  .strict();

const topQuerySchema = z
  .object({
    assetType: quoteAssetTypeSchema,
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(QUOTE_TOP_PAGE_SIZE).default(QUOTE_TOP_PAGE_SIZE),
  })
  .strict();

type PreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** 최근 시세 UI 전용 BFF 라우트(주식·코인 통합 검색, 온디맨드 캔들, 당일 등락). */
export function registerRecentQuotesRoutes(
  app: FastifyInstance,
  service: RecentQuotesService,
  requireSession: PreHandler,
): void {
  const auth = { preHandler: requireSession };

  async function respond(reply: FastifyReply, action: () => Promise<unknown>) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof RecentQuotesError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: error.issues.map((i) => i.message).join("; ") });
      }
      throw error;
    }
  }

  app.get("/quotes/symbols", auth, async (request, reply) =>
    respond(reply, async () => {
      const { q, assetType } = searchQuerySchema.parse(request.query);
      return { symbols: await service.searchSymbols(q, assetType) };
    }),
  );

  app.get("/quotes/candles", auth, async (request, reply) =>
    respond(reply, async () => {
      const { symbol, timeframe, beforeMs } = candlesQuerySchema.parse(request.query);
      return service.getCandles(symbol, timeframe, { beforeMs });
    }),
  );

  app.get("/quotes/ticker", auth, async (request, reply) =>
    respond(reply, async () => {
      const { symbol } = tickerQuerySchema.parse(request.query);
      return service.getTicker(symbol);
    }),
  );

  app.get("/quotes/top", auth, async (request, reply) =>
    respond(reply, async () => {
      const { assetType, offset, limit } = topQuerySchema.parse(request.query);
      return service.getTopRanked(assetType, { offset, limit });
    }),
  );
}
