import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  historyListBodySchema,
  historyQuerySchema,
} from "../../../../shared/schemas/backtest-history.js";
import {
  intradayPeriodSchema,
  intradaySymbolSchema,
  intradayChartTimeframeSchema,
} from "../../../../shared/schemas/intraday.js";
import {
  IntradayError,
  type IntradayService,
} from "../application/intraday-service.js";
const idSchema = z.object({ id: z.string().uuid() }).strict();
const runHistoryQuerySchema = historyQuerySchema
  .extend({ limit: historyQuerySchema.shape.limit.default(100) })
  .refine(
    (q) => q.sort !== "cagrPct",
    "분봉 백테스트의 CAGR은 아직 정의되지 않았습니다.",
  );
const runHistoryListBodySchema = historyListBodySchema
  .extend({ limit: historyQuerySchema.shape.limit.default(100) })
  .refine(
    (q) => q.sort !== "cagrPct",
    "분봉 백테스트의 CAGR은 아직 정의되지 않았습니다.",
  );
const chartSchema = z
  .object({
    symbol: intradaySymbolSchema,
    from: z.string(),
    to: z.string(),
    timeframe: intradayChartTimeframeSchema,
  })
  .strict();
type PreHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<void>;
export function registerIntradayRoutes(
  app: FastifyInstance,
  service: IntradayService,
  requireAuth: PreHandler,
  requireSession: PreHandler = requireAuth,
): void {
  const auth = { preHandler: requireAuth };
  const sessionAuth = { preHandler: requireSession };
  async function respond(reply: FastifyReply, action: () => unknown) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof IntradayError)
        return reply.code(error.statusCode).send({ error: error.message });
      if (error instanceof z.ZodError)
        return reply
          .code(400)
          .send({ error: error.issues.map((i) => i.message).join("; ") });
      throw error;
    }
  }
  app.get("/intraday/data", auth, async (request, reply) =>
    respond(reply, () => service.overview(request.authUser!.id)),
  );
  app.get("/intraday/symbols", auth, async (request, reply) =>
    respond(reply, async () => {
      const { q } = z
        .object({ q: z.string().trim().min(1).max(50) })
        .strict()
        .parse(request.query);
      return { symbols: await service.search(q) };
    }),
  );
  app.get("/intraday/chart", auth, async (request, reply) =>
    respond(reply, () => {
      const { symbol, from, to, timeframe } = chartSchema.parse(request.query);
      return service.chart(
        symbol,
        intradayPeriodSchema.parse({ from, to }),
        timeframe,
      );
    }),
  );
  app.post("/intraday/collections", auth, async (request, reply) =>
    respond(reply, () => {
      const result = service.collect(request.authUser!.id, request.body);
      reply.code(202);
      return result;
    }),
  );
  app.delete("/intraday/collections/:id", auth, async (request, reply) =>
    respond(reply, () =>
      service.cancelCollection(
        request.authUser!.id,
        idSchema.parse(request.params).id,
      ),
    ),
  );
  app.get("/intraday/runs/groups", sessionAuth, async (request, reply) =>
    respond(reply, () => ({ groups: service.listRunGroups(request.authUser!.id) })),
  );
  app.get("/intraday/runs", auth, async (request, reply) =>
    respond(reply, () => {
      const query = runHistoryQuerySchema.parse(request.query ?? {});
      const counts = service.countRunsSelection(request.authUser!.id, query.strategyId);
      return {
        runs: service.listRuns(request.authUser!.id, query),
        ...counts,
      };
    }),
  );
  app.post("/intraday/runs/list", sessionAuth, async (request, reply) =>
    respond(reply, () => {
      const body = runHistoryListBodySchema.parse(request.body ?? {});
      const counts = service.countRunsSelection(request.authUser!.id, body.strategyId, body.excludeIds);
      return {
        runs: service.listRuns(request.authUser!.id, body),
        ...counts,
      };
    }),
  );
  app.post("/intraday/runs", auth, async (request, reply) =>
    respond(reply, () => {
      const result = service.submit(request.authUser!.id, request.body);
      reply.code(202);
      return result;
    }),
  );
  app.get("/intraday/runs/:id", auth, async (request, reply) =>
    respond(reply, () =>
      service.getRun(request.authUser!.id, idSchema.parse(request.params).id),
    ),
  );
  app.delete("/intraday/history/:id", auth, async (request, reply) =>
    respond(reply, () => {
      service.deleteRunHistory(request.authUser!.id, idSchema.parse(request.params).id);
      return reply.code(204).send();
    }),
  );
  app.delete("/intraday/runs/:id", auth, async (request, reply) =>
    respond(reply, () =>
      service.cancelRun(
        request.authUser!.id,
        idSchema.parse(request.params).id,
      ),
    ),
  );
}
