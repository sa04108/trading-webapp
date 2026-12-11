import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DatabaseHandle } from "../../../runtime/shared/db/database.js";
import type { PeriodValidationDto } from "../../../shared/schemas/period-validation.js";
import type { CryptoBacktestService } from "./crypto-backtest-service.js";
import { CryptoValidationService } from "./crypto-validation-service.js";

type AuthPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** 코인 기간검증·계보·실험 집계 라우트를 등록하고 주기 펌프를 연결한다. */
export function registerCryptoValidationRoutes(
  app: FastifyInstance,
  database: DatabaseHandle,
  runs: CryptoBacktestService,
  requireAuth: AuthPreHandler,
  onFinished?: (experiment: PeriodValidationDto) => void,
  requireSession: AuthPreHandler = requireAuth,
): CryptoValidationService {
  const service = new CryptoValidationService(database, runs, onFinished);
  const auth = { preHandler: requireAuth };
  const sessionAuth = { preHandler: requireSession };

  const pump = () => {
    void service.pump().catch((err) => app.log.error({ err }, "코인 검증 진행 실패"));
  };
  const timer = setInterval(pump, 1_000);
  timer.unref();
  app.addHook("onReady", async () => {
    pump();
  });
  app.addHook("preClose", async () => {
    clearInterval(timer);
    await service.stop();
  });

  const respond = async (reply: FastifyReply, action: () => unknown) => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply
          .code(400)
          .send({ error: error.issues.map((i) => i.message).join("; ") });
      }
      const status =
        error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
          ? error.statusCode
          : 400;
      return reply
        .code(status)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const paramId = (request: FastifyRequest) => (request.params as { id: string }).id;

  app.post("/crypto/backtests/:id/validations/preview", auth, async (request, reply) =>
    respond(reply, () => ({
      plan: service.preview(request.authUser!.id, paramId(request), request.body).plan,
    })),
  );

  app.get("/crypto/backtests/:id/validations", auth, async (request, reply) =>
    respond(reply, () => ({
      experiments: service.list(request.authUser!.id, paramId(request)),
    })),
  );

  app.post("/crypto/backtests/:id/validations", auth, async (request, reply) =>
    respond(reply, async () => {
      const experiment = await service.create(
        request.authUser!.id,
        paramId(request),
        request.body,
      );
      reply.code(201);
      return { experiment };
    }),
  );

  app.get("/crypto/validations/:id", auth, async (request, reply) =>
    respond(reply, () => {
      const experiment = service.get(request.authUser!.id, paramId(request));
      if (!experiment) {
        return reply.code(404).send({ error: "검증 실험을 찾을 수 없습니다." });
      }
      return { experiment };
    }),
  );

  app.post("/crypto/validations/:id/cancel", auth, async (request, reply) =>
    respond(reply, () => {
      const experiment = service.cancel(request.authUser!.id, paramId(request));
      if (!experiment) {
        return reply.code(404).send({ error: "검증 실험을 찾을 수 없습니다." });
      }
      return { experiment };
    }),
  );

  app.delete("/crypto/validations/:id", auth, async (request, reply) =>
    respond(reply, () => {
      if (!service.delete(request.authUser!.id, paramId(request))) {
        return reply.code(404).send({ error: "검증 실험을 찾을 수 없습니다." });
      }
      return reply.code(204).send();
    }),
  );

  app.get("/crypto/backtests/:id/lineage", auth, async (request, reply) =>
    respond(reply, () => service.lineage(request.authUser!.id, paramId(request))),
  );

  app.get("/crypto/experiments/summary", sessionAuth, async (request, reply) =>
    respond(reply, () => {
      const raw = (request.query as { jobIds?: string }).jobIds;
      if (!raw || raw.length > 13_000) {
        return reply.code(400).send({ error: "잘못된 작업 ID입니다." });
      }
      const ids = [...new Set(raw.split(","))];
      if (ids.length > 100 || ids.some((x) => !x || x.length > 128)) {
        return reply.code(400).send({ error: "잘못된 작업 ID입니다." });
      }
      return { summaries: service.historyExtras(request.authUser!.id, ids) };
    }),
  );

  return service;
}
