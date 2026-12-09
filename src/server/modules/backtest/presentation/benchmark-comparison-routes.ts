import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { benchmarkSelectionSchema } from "../../../../shared/schemas/benchmark.js";
import type { CryptoBacktestService } from "../../crypto/crypto-backtest-service.js";
import { IntradayError, type IntradayService } from "../../intraday/application/intraday-service.js";
import type { BenchmarkComparisonService } from "../application/benchmark-comparison-service.js";
import type { JobQueue } from "../application/job-queue.js";

type AuthPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function registerBenchmarkComparisonRoutes(
  app: FastifyInstance, comparisons: BenchmarkComparisonService, queue: JobQueue,
  requireAuth: AuthPreHandler,
): void {
  function completed(id: string, reply: FastifyReply): boolean {
    const job = queue.getJob(id);
    if (!job) { reply.code(404).send({ error: "작업을 찾을 수 없습니다" }); return false; }
    if (job.status !== "COMPLETED") { reply.code(409).send({ error: "완료된 백테스트에서 비교할 수 있습니다." }); return false; }
    return true;
  }
  app.get<{ Params: { id: string } }>("/backtests/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    if (!completed(request.params.id, reply)) return reply;
    return comparisons.get(request.authUser!.id, request.params.id);
  });
  app.patch<{ Params: { id: string } }>("/backtests/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    if (!completed(request.params.id, reply)) return reply;
    const parsed = benchmarkSelectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "올바른 벤치마크 목록이 필요합니다." });
    comparisons.save(request.authUser!.id, request.params.id, parsed.data.benchmarkIds);
    return parsed.data;
  });
}

/** 분봉 백테스트의 벤치마크 비교 조회 및 선택 저장 라우트를 등록한다. */
export function registerIntradayBenchmarkRoutes(
  app: FastifyInstance,
  comparisons: BenchmarkComparisonService,
  intraday: IntradayService,
  requireAuth: AuthPreHandler,
): void {
  function loadCompleted(ownerId: string, id: string, reply: FastifyReply) {
    try {
      const run = intraday.getRun(ownerId, id);
      if (run.status !== "COMPLETED") {
        reply.code(409).send({ error: "완료된 백테스트에서 비교할 수 있습니다." });
        return null;
      }
      return run;
    } catch (error) {
      if (error instanceof IntradayError) {
        reply.code(error.statusCode).send({ error: error.message });
        return null;
      }
      throw error;
    }
  }
  app.get<{ Params: { id: string } }>("/intraday/runs/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    const run = loadCompleted(request.authUser!.id, request.params.id, reply);
    if (!run) return reply;
    return comparisons.getIntraday(
      request.authUser!.id,
      run.id,
      run.request.period,
      run.result?.metrics.returnPct,
    );
  });
  app.patch<{ Params: { id: string } }>("/intraday/runs/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    const run = loadCompleted(request.authUser!.id, request.params.id, reply);
    if (!run) return reply;
    const parsed = benchmarkSelectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "올바른 벤치마크 목록이 필요합니다." });
    comparisons.saveIntraday(request.authUser!.id, run.id, parsed.data.benchmarkIds);
    return parsed.data;
  });
}

/** 코인 백테스트의 벤치마크 비교 조회 및 선택 저장 라우트를 등록한다. */
export function registerCryptoBenchmarkRoutes(
  app: FastifyInstance,
  comparisons: BenchmarkComparisonService,
  crypto: CryptoBacktestService,
  requireAuth: AuthPreHandler,
): void {
  function loadCompleted(ownerId: string, id: string, reply: FastifyReply) {
    const detail = crypto.detail(ownerId, id);
    if (!detail) {
      reply.code(404).send({ error: "코인 백테스트를 찾을 수 없습니다." });
      return null;
    }
    if (detail.status !== "COMPLETED") {
      reply.code(409).send({ error: "완료된 백테스트에서 비교할 수 있습니다." });
      return null;
    }
    return detail;
  }
  app.get<{ Params: { id: string } }>("/crypto/backtests/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    const detail = loadCompleted(request.authUser!.id, request.params.id, reply);
    if (!detail) return reply;
    return comparisons.getCrypto(
      request.authUser!.id,
      detail.id,
      { from: detail.request.startDate, to: detail.request.endDate },
      detail.result ? detail.result.totalReturn * 100 : null,
    );
  });
  app.patch<{ Params: { id: string } }>("/crypto/backtests/:id/benchmarks", { preHandler: requireAuth }, async (request, reply) => {
    const detail = loadCompleted(request.authUser!.id, request.params.id, reply);
    if (!detail) return reply;
    const parsed = benchmarkSelectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "올바른 벤치마크 목록이 필요합니다." });
    comparisons.saveCrypto(request.authUser!.id, detail.id, parsed.data.benchmarkIds);
    return parsed.data;
  });
}
