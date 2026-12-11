import { ProviderRequestBlockedError } from "../shared/provider-request-policy.js";
import { registerRequestObservability } from "../shared/request-observability.js";
import { startRuntimeObserver } from "../shared/runtime-observer.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import type { Container } from "./container.js";
import { buildPinoOptions } from "../shared/logger.js";
import { registerSecurity } from "../shared/security.js";
import "../shared/fastify-augment.js";
import { registerSystemRoutes } from "../modules/system/presentation/health-routes.js";
import { installApiReference } from "../modules/system/application/api-reference.js";
import { registerApiReferenceRoutes } from "../modules/system/presentation/api-reference-routes.js";
import { OpenApiTokenService } from "../modules/auth/application/openapi-token-service.js";
import { registerOpenApiTokenRoutes } from "../modules/auth/presentation/openapi-token-routes.js";
import { registerRiskFreeRateRoutes } from "../modules/market-data/presentation/risk-free-rate-routes.js";
import {
  createRequireAuth,
  registerAuthRoutes,
} from "../modules/auth/presentation/auth-routes.js";
import { registerSymbolRoutes } from "../modules/market-data/presentation/symbol-routes.js";
import { registerSymbolLibraryRoutes } from "../modules/market-data/presentation/symbol-library-routes.js";
import { registerRecentQuotesRoutes } from "../modules/market-data/presentation/recent-quotes-routes.js";
import { registerStrategyRoutes } from "../modules/strategy/presentation/strategy-routes.js";
import { registerTradingRoutes } from "../modules/trading/presentation/trading-routes.js";
import { registerCryptoRoutes } from "../modules/crypto/routes.js";
import { registerCryptoValidationRoutes } from "../modules/crypto/crypto-validation-routes.js";
import { registerIntradayValidationRoutes } from "../modules/intraday/presentation/intraday-validation-routes.js";
import { registerIntradayRoutes } from "../modules/intraday/presentation/intraday-routes.js";
import { registerBacktestRoutes } from "../modules/backtest/presentation/backtest-routes.js";
import { BenchmarkComparisonService } from "../modules/backtest/application/benchmark-comparison-service.js";
import {
  registerCryptoBenchmarkRoutes,
  registerIntradayBenchmarkRoutes,
} from "../modules/backtest/presentation/benchmark-comparison-routes.js";
import { registerConfigurationSearchRoutes } from "../modules/backtest/presentation/configuration-search-routes.js";
import { ConfigurationSearchService } from "../modules/backtest/application/configuration-search-service.js";
import { createIntradaySearchAdapter } from "../modules/backtest/application/intraday-search-adapter.js";
import { PreparationReferenceService } from "../modules/backtest/application/preparation-reference-service.js";
import { registerBacktestWizardDraftRoutes } from "../modules/backtest/presentation/backtest-wizard-draft-routes.js";
import { registerBacktestPreparationRoutes } from "../modules/backtest/presentation/backtest-preparation-routes.js";
import { registerNotificationRoutes } from "../modules/notification/presentation/notification-routes.js";
import { registerJobCenterRoutes } from "../modules/jobs/presentation/job-center-routes.js";
import { registerSymbolMasterRoutes } from "../modules/market-data/presentation/symbol-master-routes.js";
import fastifyWebsocket from "@fastify/websocket";
import { AgentInstallationService } from "../modules/agents/application/agent-installation.js";
import {
  registerAgentControlRoutes,
  registerAgentManagementRoutes,
} from "../modules/agents/presentation/agent-routes.js";
import { AGENT_MAX_MESSAGE_BYTES } from "../../shared/agent-protocol.js";
import { getValidationOptimization } from "../../shared/schemas/period-validation.js";
import { PreparationReferenceError } from "../modules/backtest/application/preparation-reference-service.js";

function resolvePublicDir(): string | null {
  // 빌드 후: dist/server/bootstrap → dist/public.
  // 소스 트리(tsx)에서 실행 중이면 cwd 의 dist/public 로 폴백 (E2E 서버 등).
  const candidates = [
    fileURLToPath(new URL("../../public", import.meta.url)),
    path.resolve(process.cwd(), "dist", "public"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return null;
}

export async function buildServer(
  container: Container,
): Promise<FastifyInstance> {
  const { config } = container;

  const app = Fastify({
    logger: buildPinoOptions(config),
    trustProxy: [
      ...(config.trustProxyLoopback ? ["127.0.0.1"] : []),
      ...(config.trustedProxyAddresses ?? []),
    ],
    bodyLimit: 10 * 1024 * 1024,
  });
  registerRequestObservability(app);
  const apiReference = installApiReference(app);

  let stopIntradayValidations: (() => Promise<void>) | undefined;
  let stopCryptoValidations: (() => Promise<void>) | undefined;
  let stopConfigurationSearches: (() => Promise<void>) | undefined;
  app.addHook("preClose", async () => {
    await stopConfigurationSearches?.();
    await stopIntradayValidations?.();
    await stopCryptoValidations?.();
    await container.cryptoPaperService.close();
    await container.cryptoBacktestService.close();
    await container.intradayService.close();
    await container.tradingService.close();
    await container.submissionValidator?.stop();
    await container.agentCoordinator.stop();
  });
  registerSecurity(app);
  await app.register(fastifyWebsocket, {
    options: { maxPayload: AGENT_MAX_MESSAGE_BYTES },
  });

  await app.register(fastifyCookie, { secret: config.sessionSecret });
  await app.register(fastifyMultipart, {
    limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  });

  // Caddy 의 encode zstd gzip 대체 (D-016). SSE 는 reply.hijack() 으로
  // onSend 훅을 우회하므로 압축의 영향을 받지 않는다.
  await app.register(fastifyCompress);

  // 자식 API 플러그인이 등록 시점의 오류 처리기를 상속하므로 먼저 설치한다.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "request failed");
    if (error instanceof ProviderRequestBlockedError) return reply.code(409).send({
      error: "PROVIDER_DATA_BLOCKED", reason: error.reason, requestKey: error.requestKey, evidence: error.evidence, retryAfterMs: error.retryAfterMs,
    });
    if (error instanceof PreparationReferenceError) {
      return reply
        .code(409)
        .send({ error: "PREPARATION_REQUIRED", message: error.message });
    }
    const statusCode =
      error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    // 스펙 §16: stack trace 미노출
    reply.code(statusCode).send({
      error: statusCode >= 500 ? "Internal Server Error" : error.message,
    });
  });

  const authDeps = {
    authService: container.authService,
    secureCookies: config.nodeEnv === "production",
    openApiTokens: new OpenApiTokenService(container.database, container.clock, container.auditLog),
  };
  const requireAuth = createRequireAuth(authDeps);
  const requireSession = createRequireAuth(authDeps, { sessionOnly: true });
  const agentInstallations = new AgentInstallationService(container.agentCoordinator.registry, config.sessionSecret);

  await app.register(
    async (api) => {
      registerSystemRoutes(api, container, requireAuth);
      registerApiReferenceRoutes(api, apiReference, requireAuth);
      registerOpenApiTokenRoutes(api, authDeps.openApiTokens, requireSession);
      registerRiskFreeRateRoutes(api, container.riskFreeRateService, requireAuth);
      registerAgentManagementRoutes(
        api,
        container.agentCoordinator,
        requireSession,
        agentInstallations,
      );
      registerAuthRoutes(api, authDeps);
      registerSymbolRoutes(api, container.symbolInfoService, requireAuth);
      registerSymbolLibraryRoutes(api, container.symbolLibraryService, requireSession);
      registerRecentQuotesRoutes(api, container.recentQuotesService, requireSession);
      registerStrategyRoutes(api, container.strategyRegistry, requireAuth);
      registerTradingRoutes(api, container.tradingService, requireAuth, requireSession);
      registerCryptoRoutes(
        api,
        container.cryptoBacktestService,
        container.cryptoPaperService,
        requireAuth,
        requireSession,
      );
      const cryptoValidations = registerCryptoValidationRoutes(
        api,
        container.database,
        container.cryptoBacktestService,
        requireAuth,
        (experiment) => {
          try {
            const evaluated = experiment.trials.filter((t) => t.role === "OOS" && t.status === "COMPLETED").length;
            const notEvaluated = experiment.trials.filter((t) => t.role === "OOS" && t.skipReason !== null).length;
            const optimized = !!getValidationOptimization(experiment.config);
            container.notificationService.create({
              type: "backtest",
              severity: experiment.status === "FAILED" ? "error" : "info",
              title:
                experiment.status === "COMPLETED"
                  ? "코인 기간 검증이 완료되었습니다"
                  : experiment.status === "FAILED"
                    ? "코인 기간 검증이 실패했습니다"
                    : "코인 기간 검증이 취소되었습니다",
              body:
                experiment.error ??
                `${optimized ? "선택 전략" : "원본 설정"} OOS ${evaluated}/${experiment.plan.folds.length}회 평가${optimized ? ` · 후보 없음으로 ${notEvaluated}회 미평가` : ""}`,
              link: `/backtests/crypto/validations/${encodeURIComponent(experiment.id)}`,
            });
          } catch (error) {
            api.log.warn({ err: error }, "코인 기간 검증 종료 알림 생성 실패");
          }
        },
        requireSession,
      );
      stopCryptoValidations = () => cryptoValidations.stop();
      const benchmarkComparisons = new BenchmarkComparisonService(
        container.database.db,
        container.benchmarkService,
        container.resultsService,
      );
      registerCryptoBenchmarkRoutes(api, benchmarkComparisons, container.cryptoBacktestService, requireAuth);
      registerIntradayRoutes(api, container.intradayService, requireAuth, requireSession);
      registerIntradayBenchmarkRoutes(api, benchmarkComparisons, container.intradayService, requireAuth);
      const intradayValidations = registerIntradayValidationRoutes(api, container.database, container.intradayService, requireAuth, requireSession);
      stopIntradayValidations = () => intradayValidations.stop();
      registerBacktestWizardDraftRoutes(
        api,
        container.backtestWizardDraftService,
        requireSession,
        container.backtestWizardService,
      );
      const { validations, refreshJobs, searchAdapter } = registerBacktestRoutes(
        api,
        {
          submissionValidator: container.submissionValidator,
          queue: container.jobQueue,
          orchestrator: container.jobOrchestrator,
          jobEvents: [
            container.jobOrchestrator.events,
            container.backtestLeaseService.events,
            container.jobQueue.events,
          ],
          results: container.resultsService,
          strategies: container.strategyRegistry,
          symbolService: container.symbolService,
          symbolMaster: container.symbolMasterService,
          candleCoverage: container.candleCoverageService,
          preparation: container.backtestPreparationOrchestrator,
          wizards: container.backtestWizardService,
          audit: container.auditLog,
          factCoverage: container.factCoverageStore,
          financialFacts: container.financialFactAvailabilityService,
          facts: container.factRepository,
          dataRoot: container.config.dataRoot,
          maxQueuedBacktests: container.config.maxQueuedBacktests,
          maxBacktestBars: () => container.agentCoordinator.maxBacktestBars(),
          executionProgress: (job) => container.agentCoordinator.backtestProgress(job),
          clock: container.clock,
          benchmarks: container.benchmarkService,
          isIntradayDraining: id => container.intradayService.isDraining(id),
          database: container.database,
          refreshProviderFilings: container.config.dartApiKey === null ? undefined : () => container.refreshProviderFilings(),
          onRefreshFinished: (job) => {
            container.notificationService.create({
              type: "backtest", severity: job.status === "FAILED" ? "error" : "info",
              title: job.status === "COMPLETED" ? "최신 데이터로 후속 작업을 시작했습니다"
                : job.status === "FAILED" ? "데이터 업데이트 후 실행에 실패했습니다" : "데이터 업데이트 작업을 취소했습니다",
              body: job.error ?? job.message,
              link: job.resultHref ?? `/backtests/${encodeURIComponent(job.sourceJobId)}?refreshJob=${encodeURIComponent(job.id)}`,
            });
          },
          onValidationFinished: (experiment) => {
            try {
              const evaluated = experiment.trials.filter((trial) => trial.role === "OOS" && trial.status === "COMPLETED").length;
              const notEvaluated = experiment.trials.filter((trial) => trial.role === "OOS" && trial.skipReason !== null).length;
              const optimized = !!getValidationOptimization(experiment.config);
              container.notificationService.create({
                type: "backtest",
                severity: experiment.status === "FAILED" ? "error" : "info",
                title:
                  experiment.status === "COMPLETED"
                    ? "기간 검증이 완료되었습니다"
                    : experiment.status === "FAILED"
                      ? "기간 검증이 실패했습니다"
                      : "기간 검증이 취소되었습니다",
                body:
                  experiment.error ??
                  `${optimized ? "선택 전략" : "원본 설정"} OOS ${evaluated}/${experiment.plan.folds.length}회 평가${optimized ? ` · 후보 없음으로 ${notEvaluated}회 미평가` : ""}`,
                link: `/backtests/${experiment.sourceJobId}#period-validation`,
              });
            } catch (error) {
              api.log.warn({ err: error }, "기간 검증 종료 알림 생성 실패");
            }
          },
        },
        requireAuth,
        requireSession,
      );
      const configurationSearches = new ConfigurationSearchService({
        database: container.database, clock: container.clock,
        adapters: { daily: searchAdapter, intraday: createIntradaySearchAdapter(container.database, container.intradayService, container.strategyRegistry) },
        collectPreparations: () => { new PreparationReferenceService(container.database).collect(); },
        onFinished: experiment => { container.notificationService.create({ type: "backtest", severity: experiment.status === "FAILED" ? "error" : "info",
          title: experiment.status === "COMPLETED" ? "설정 탐색 실험이 완료되었습니다" : experiment.status === "FAILED" ? "설정 탐색 실험에 실패한 작업이 있습니다" : "설정 탐색 실험을 취소했습니다",
          body: experiment.error ?? `완료 ${experiment.completedCount}/${experiment.totalCount} · 실패 ${experiment.failedCount}`,
          link: `/backtests/searches/${encodeURIComponent(experiment.id)}` }); },
      });
      stopConfigurationSearches = () => configurationSearches.stop();
      registerConfigurationSearchRoutes(api, configurationSearches, requireAuth);
      registerBacktestPreparationRoutes(
        api,
        {
          orchestrator: container.backtestPreparationOrchestrator,
          wizards: container.backtestWizardService,
          financialFacts: container.financialFactAvailabilityService,
          candles: container.candleCoverageService,
          symbolMaster: container.symbolMasterService,
          dartApiKeyAvailable: container.config.dartApiKey !== null,
          refreshProviderFilings: container.config.dartApiKey === null
            ? undefined : () => container.refreshProviderFilings(),
          progress: container.agentCoordinator,
        },
        requireAuth,
        requireSession,
      );
      registerNotificationRoutes(
        api,
        container.notificationService,
        requireSession,
      );
      registerJobCenterRoutes(api, container, validations, requireAuth, refreshJobs, intradayValidations, configurationSearches, cryptoValidations, requireSession);
      registerSymbolMasterRoutes(
        api,
        {
          service: container.symbolMasterService,
          backfill: container.symbolMasterBackfill,
          benchmarks: container.benchmarkService,
        },
        requireAuth,
      );
    },
    { prefix: "/api/v1" },
  );

  await app.register(
    async (api) => {
      registerAgentControlRoutes(
        api,
        container.agentCoordinator,
        container.remoteResultUploadManager,
        agentInstallations,
      );
    },
    { prefix: "/api/agents" },
  );

  // 종목 마스터·KOSPI 지수 일일 동기화 스케줄러 — KST 08:00~09:00 장전 창에서도 여러 번
  // 시도·재시도할 수 있도록 15분 간격으로 호출한다. unref() 로 테스트·CLI 종료를 막지 않게
  // 하고, preClose·onClose 훅으로 정리한다.
  const symbolMasterSchedulerTimer = setInterval(
    () => void container.symbolMasterScheduler.tick(),
    900_000,
  );
  symbolMasterSchedulerTimer.unref();
  app.addHook("preClose", async () => {
    clearInterval(symbolMasterSchedulerTimer);
    await container.symbolMasterScheduler.stop();
  });
  const rateTimer = setInterval(() => void container.riskFreeRateService.tick(), 3_600_000);
  rateTimer.unref();
  app.addHook("onReady", async () => { void container.riskFreeRateService.tick(); });
  app.addHook("onClose", (_instance, done) => {
    clearInterval(symbolMasterSchedulerTimer);
    clearInterval(rateTimer);
    done();
  });

  const publicDir = resolvePublicDir();
  if (publicDir) {
    await app.register(fastifyStatic, { root: publicDir });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/")) {
        return reply
          .type("text/html")
          .send(fs.createReadStream(path.join(publicDir, "index.html")));
      }
      return reply
        .code(404)
        .send({ error: "요청한 리소스를 찾을 수 없습니다" });
    });
  } else {
    app.setNotFoundHandler((_request, reply) =>
      reply.code(404).send({ error: "요청한 리소스를 찾을 수 없습니다" }),
    );
  }

  // 첫 요청 전에 로그인 타이밍 균등화용 더미 해시를 준비한다 (콜드스타트 타이밍 노출 차단).
  // buildServer 를 거치는 모든 진입점(main, E2E, 테스트)이 자동으로 포함된다.
  await container.authService.ready();
  app.addHook("onReady", async () => {
    container.tradingService.start();
    container.cryptoBacktestService.start();
    container.cryptoPaperService.start();
  });

  const runtimeObserver = startRuntimeObserver(app.log);
  app.addHook("onClose", async () => { runtimeObserver.stop(); });

  return app;
}
