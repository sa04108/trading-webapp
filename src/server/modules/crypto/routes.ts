import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  cryptoBacktestRequestSchema,
  cryptoPaperActiveSchema,
  cryptoPaperCreateSchema,
  cryptoPaperTitleSchema,
  cryptoPaperVersionSchema,
} from "../../../shared/crypto-short-term.js";
import { CRYPTO_STRATEGIES } from "../../../shared/crypto-strategies.js";
import type { CryptoBacktestService } from "./crypto-backtest-service.js";
import type { CryptoPaperService } from "./crypto-paper-service.js";
import { listUpbitKrwMarkets } from "./upbit-client.js";

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

type AuthPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function registerCryptoRoutes(
  app: FastifyInstance,
  backtests: CryptoBacktestService,
  paper: CryptoPaperService,
  requireAuth: AuthPreHandler,
): void {
  const auth = { preHandler: requireAuth };

  app.get("/crypto/strategies", auth, async () => ({
    strategies: CRYPTO_STRATEGIES,
  }));

  app.get("/crypto/markets", auth, async (_request, reply) => {
    try {
      return { markets: await listUpbitKrwMarkets() };
    } catch (error) {
      return reply
        .code(502)
        .send({ error: error instanceof Error ? error.message : "업비트 마켓 조회에 실패했습니다." });
    }
  });

  app.get("/crypto/backtests", auth, async (request, reply) => {
    const query = pageSchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "목록 범위가 올바르지 않습니다." });
    return backtests.list(request.authUser!.id, query.data.limit, query.data.offset);
  });

  app.post("/crypto/backtests", auth, async (request, reply) => {
    const parsed = cryptoBacktestRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(", ") });
    }
    return reply.code(202).send(backtests.submit(request.authUser!.id, parsed.data));
  });

  app.get<{ Params: { id: string } }>("/crypto/backtests/:id", auth, async (request, reply) => {
    const detail = backtests.detail(request.authUser!.id, request.params.id);
    if (!detail) return reply.code(404).send({ error: "코인 백테스트를 찾을 수 없습니다." });
    return detail;
  });

  app.delete<{ Params: { id: string } }>("/crypto/backtests/:id", auth, async (request, reply) => {
    const owner = request.authUser!.id;
    const id = request.params.id;
    if (backtests.cancel(owner, id)) return reply.code(204).send();
    if (!backtests.detail(owner, id)) {
      return reply.code(404).send({ error: "코인 백테스트를 찾을 수 없습니다." });
    }
    return reply.code(409).send({ error: "이미 종료된 백테스트입니다." });
  });

  app.delete<{ Params: { id: string } }>("/crypto/history/:id", auth, async (request, reply) => {
    backtests.remove(request.authUser!.id, request.params.id);
    return reply.code(204).send();
  });

  // 다중 계좌 코인 단기 모의투자 엔드포인트
  app.get("/crypto/paper/accounts", auth, async (request) => ({
    accounts: paper.list(request.authUser!.id),
  }));

  app.post("/crypto/paper/accounts", auth, async (request, reply) => {
    const parsed = cryptoPaperCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "원본 백테스트와 계좌 설정을 확인하세요." });
    }
    const account = paper.createFromRun(request.authUser!.id, parsed.data, request.authUser!.username);
    return reply.code(201).send({ account });
  });

  app.get<{ Params: { id: string } }>("/crypto/paper/accounts/:id", auth, async (request, reply) => {
    const account = paper.get(request.authUser!.id, request.params.id);
    if (!account) return reply.code(404).send({ error: "코인 모의계좌를 찾을 수 없습니다." });
    return { account };
  });

  app.post<{ Params: { id: string } }>(
    "/crypto/paper/accounts/:id/active",
    auth,
    async (request, reply) => {
      const parsed = cryptoPaperActiveSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "자동매매 상태와 계좌 수정 번호를 확인하세요." });
      }
      const account = paper.setActive(
        request.authUser!.id,
        request.params.id,
        parsed.data.active,
        parsed.data.expectedRevision,
        request.authUser!.username,
      );
      return { account };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/crypto/paper/accounts/:id/title",
    auth,
    async (request, reply) => {
      const parsed = cryptoPaperTitleSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "계좌 이름과 수정 번호를 확인하세요." });
      }
      const account = paper.rename(
        request.authUser!.id,
        request.params.id,
        parsed.data.title,
        parsed.data.expectedRevision,
      );
      return { account };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/crypto/paper/accounts/:id/version",
    auth,
    async (request, reply) => {
      const parsed = cryptoPaperVersionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "계좌 수정 번호와 적용할 전략 버전을 확인하세요." });
      }
      const account = paper.updateVersion(
        request.authUser!.id,
        request.params.id,
        parsed.data.expectedRevision,
        parsed.data.targetVersion,
        request.authUser!.username,
      );
      return { account };
    },
  );

  app.delete<{ Params: { id: string } }>("/crypto/paper/accounts/:id", auth, async (request, reply) => {
    paper.remove(request.authUser!.id, request.params.id, request.authUser!.username);
    return reply.code(204).send();
  });
}
