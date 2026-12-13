import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  intradayChartTimeframeSchema,
  intradayPeriodSchema,
  intradaySymbolSchema,
} from "../../../../shared/schemas/intraday.js";
import {
  IntradayError,
  type IntradayService,
} from "../application/intraday-service.js";

const idSchema = z.object({ id: z.string().uuid() }).strict();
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

/** 최근 시세·분봉 차트 조회 및 1분봉 수집 경로만 등록한다. */
export function registerIntradayRoutes(
  app: FastifyInstance,
  service: IntradayService,
  requireAuth: PreHandler,
): void {
  const auth = { preHandler: requireAuth };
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
}
