import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../../runtime/shared/db/database.js";
import { readRuntimeVersions } from "../../../runtime/shared/runtime-versions.js";
import { latestCryptoStrategyVersion } from "../../../runtime/modules/crypto/domain/strategy-versions.js";
import {
  cryptoBacktestRequestSchema,
  type CryptoBacktestRequest,
  type CryptoBacktestResult,
} from "../../../shared/crypto-short-term.js";
import type {
  BacktestHistoryExtras,
  BacktestLineage,
} from "../../../shared/schemas/backtest-experiments.js";
import {
  buildPeriodValidationPlan,
  evaluateValidationCandidate,
  getValidationOptimization,
  periodValidationConfigSchema,
  selectValidationCandidate,
  type PeriodValidationDto,
  type PeriodValidationPlan,
  type ValidationMetrics,
  type ValidationRole,
  type ValidationSkipReason,
  type ValidationStatus,
} from "../../../shared/schemas/period-validation.js";
import {
  cryptoRuns,
  cryptoValidationTrials,
  cryptoValidations,
} from "../../shared/db/crypto-schema.js";
import { distribution } from "../backtest/application/history-summary.js";
import type { CryptoBacktestService } from "./crypto-backtest-service.js";

const httpError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

const toMetrics = (result: CryptoBacktestResult): ValidationMetrics => ({
  totalReturnPct: result.totalReturn * 100,
  cagrPct: null,
  maxDrawdownPct: result.maxDrawdown > 0 ? -result.maxDrawdown * 100 : 0,
  sharpe: result.sharpe ?? null,
  tradeCount: result.completedTrades,
});

type Row = typeof cryptoValidations.$inferSelect;

/**
 * 코인 단기 백테스트 홀드아웃·워크포워드 기간검증 서비스.
 * 분봉 검증(IntradayValidationService)과 동일하게 회차별 IS 후보 선택 → OOS 검증을
 * DB에 영속화하여 서버 재시작 후에도 이어간다.
 */
export class CryptoValidationService {
  private pumping: Promise<void> | null = null;
  private stopping = false;

  constructor(
    private readonly database: DatabaseHandle,
    private readonly runs: CryptoBacktestService,
    private readonly onFinished?: (experiment: PeriodValidationDto) => void,
  ) {}

  private row(owner: string, id: string) {
    return this.database.db
      .select()
      .from(cryptoValidations)
      .where(and(eq(cryptoValidations.id, id), eq(cryptoValidations.ownerId, owner)))
      .get();
  }

  private trials(id: string) {
    return this.database.db
      .select()
      .from(cryptoValidationTrials)
      .where(eq(cryptoValidationTrials.validationId, id))
      .orderBy(
        asc(cryptoValidationTrials.fold),
        asc(cryptoValidationTrials.role),
        asc(cryptoValidationTrials.candidate),
      )
      .all();
  }

  preview(owner: string, sourceId: string, raw: unknown) {
    const source = this.runs.detail(owner, sourceId);
    if (!source) throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
    if (source.status !== "COMPLETED") {
      throw httpError(400, "완료된 백테스트에서 검증을 시작할 수 있습니다.");
    }
    const config = periodValidationConfigSchema.parse(raw);
    const request = cryptoBacktestRequestSchema.parse(source.request);
    const plan = buildPeriodValidationPlan(request, config);
    return { source: request, sourceDetail: source, config, plan };
  }

  private maxWarmupBars(source: CryptoBacktestRequest, plan: PeriodValidationPlan): number {
    const strategy = latestCryptoStrategyVersion(source.strategyId);
    let maxBars = strategy.warmupBars(source);
    for (const parameters of plan.candidates) {
      const candidateReq = cryptoBacktestRequestSchema.parse({ ...source, parameters });
      maxBars = Math.max(maxBars, strategy.warmupBars(candidateReq));
    }
    return maxBars;
  }

  async create(owner: string, sourceId: string, raw: unknown): Promise<PeriodValidationDto> {
    const { source, config, plan } = this.preview(owner, sourceId, raw);
    const datasetHash = await this.runs.ensureDatasetHash(
      source,
      this.maxWarmupBars(source, plan),
    );
    const versions = readRuntimeVersions();
    const strategyVersion = latestCryptoStrategyVersion(source.strategyId).version;
    const id = randomUUID();

    this.database.sqlite
      .transaction(() => {
        if (this.runs.detail(owner, sourceId)?.status !== "COMPLETED") {
          throw httpError(409, "원본 백테스트 상태가 변경되었습니다.");
        }
        const active = this.database.db
          .select({ id: cryptoValidations.id })
          .from(cryptoValidations)
          .where(inArray(cryptoValidations.status, ["ACTIVE", "CANCELLING"]))
          .all();
        if (active.length >= 5) {
          throw httpError(429, "진행 중인 검증 실험은 최대 5개입니다.");
        }
        this.database.db
          .insert(cryptoValidations)
          .values({
            id,
            ownerId: owner,
            sourceJobId: sourceId,
            requestJson: JSON.stringify(source),
            configJson: JSON.stringify(config),
            planJson: JSON.stringify(plan),
            executionVersion: versions.executionVersion,
            validationVersion: versions.validationVersion,
            strategyVersion,
            datasetHash,
            status: "ACTIVE",
            createdAtMs: Date.now(),
          })
          .run();

        for (const fold of plan.folds) {
          for (const [candidate, parameters] of plan.candidates.entries()) {
            this.database.db
              .insert(cryptoValidationTrials)
              .values({
                id: randomUUID(),
                validationId: id,
                fold: fold.ordinal,
                role: "TRAIN",
                candidate,
                requestJson: JSON.stringify({
                  ...source,
                  parameters,
                  startDate: fold.train.from,
                  endDate: fold.train.to,
                }),
              })
              .run();
          }
          this.database.db
            .insert(cryptoValidationTrials)
            .values({
              id: randomUUID(),
              validationId: id,
              fold: fold.ordinal,
              role: "OOS",
            })
            .run();
          if (getValidationOptimization(config)) {
            this.database.db
              .insert(cryptoValidationTrials)
              .values({
                id: randomUUID(),
                validationId: id,
                fold: fold.ordinal,
                role: "BASELINE",
                requestJson: JSON.stringify({
                  ...source,
                  startDate: fold.test.from,
                  endDate: fold.test.to,
                }),
              })
              .run();
          }
        }
      })
      .immediate();

    void this.pump();
    return this.get(owner, id)!;
  }

  list(owner: string, sourceId: string): PeriodValidationDto[] {
    if (!this.runs.detail(owner, sourceId)) {
      throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
    }
    return this.database.db
      .select({ id: cryptoValidations.id })
      .from(cryptoValidations)
      .where(
        and(eq(cryptoValidations.ownerId, owner), eq(cryptoValidations.sourceJobId, sourceId)),
      )
      .orderBy(asc(cryptoValidations.createdAtMs))
      .all()
      .map(({ id }) => this.get(owner, id)!);
  }

  get(owner: string, id: string): PeriodValidationDto | null {
    const row = this.row(owner, id);
    if (!row) return null;
    const source = JSON.parse(row.requestJson) as CryptoBacktestRequest;
    const config = periodValidationConfigSchema.parse(JSON.parse(row.configJson));
    const plan = JSON.parse(row.planJson) as PeriodValidationPlan;
    const optimization = getValidationOptimization(config);

    return {
      id,
      sourceJobId: row.sourceJobId,
      status: row.status as ValidationStatus,
      config,
      plan,
      initialCash: source.initialCash,
      createdAtMs: row.createdAtMs,
      error: row.error,
      trials: this.trials(id).map((trial) => {
        const request = trial.requestJson
          ? (JSON.parse(trial.requestJson) as CryptoBacktestRequest)
          : null;
        const run = trial.runId ? this.runs.detail(owner, trial.runId) : null;
        const m = trial.metricsJson ? (JSON.parse(trial.metricsJson) as ValidationMetrics) : null;
        const period = request
          ? { from: request.startDate, to: request.endDate }
          : plan.folds[trial.fold]!.test;
        return {
          id: trial.id,
          fold: trial.fold,
          role: trial.role as ValidationRole,
          candidate: trial.candidate,
          period,
          parameters: request?.parameters ?? null,
          jobId: trial.runId,
          status: trial.skipReason
            ? "NOT_EVALUATED"
            : (run?.status ?? (row.status === "ACTIVE" ? "PENDING" : "SKIPPED")),
          progress: null,
          error: run?.error ?? null,
          metrics: m,
          skipReason: trial.skipReason as ValidationSkipReason | null,
          selection:
            trial.role === "TRAIN" && m && optimization
              ? evaluateValidationCandidate(m, optimization)
              : null,
        };
      }),
    };
  }

  cancel(owner: string, id: string): PeriodValidationDto | null {
    const row = this.row(owner, id);
    if (!row) return null;
    if (row.status === "ACTIVE") {
      this.database.db
        .update(cryptoValidations)
        .set({ status: "CANCELLING" })
        .where(eq(cryptoValidations.id, id))
        .run();
    }
    void this.pump();
    return this.get(owner, id);
  }

  delete(owner: string, id: string): boolean {
    const row = this.row(owner, id);
    if (!row) return false;
    const trials = this.trials(id);
    if (
      ["ACTIVE", "CANCELLING"].includes(row.status) ||
      trials.some((t) => t.runId && this.runs.isDraining(t.runId))
    ) {
      throw httpError(409, "종료된 검증 실험만 삭제할 수 있습니다.");
    }
    this.database.sqlite
      .transaction(() => {
        const ids = trials.flatMap((t) => (t.runId ? [t.runId] : []));
        if (
          ids.length &&
          this.database.db
            .select({ id: cryptoValidations.id })
            .from(cryptoValidations)
            .where(inArray(cryptoValidations.sourceJobId, ids))
            .get()
        ) {
          throw httpError(409, "하위 결과를 참조하는 검증이 있습니다.");
        }
        this.database.db
          .delete(cryptoValidationTrials)
          .where(eq(cryptoValidationTrials.validationId, id))
          .run();
        if (ids.length) {
          this.database.db
            .delete(cryptoRuns)
            .where(and(eq(cryptoRuns.ownerId, owner), inArray(cryptoRuns.id, ids)))
            .run();
        }
        this.database.db.delete(cryptoValidations).where(eq(cryptoValidations.id, id)).run();
      })
      .immediate();
    return true;
  }

  /** 코인 백테스트 목록·상세 화면용 기간검증 요약 집계를 일괄 조회한다. */
  historyExtras(owner: string, ids: string[]): BacktestHistoryExtras[] {
    const db = this.database.db;
    const sources = db
      .select({ id: cryptoRuns.id })
      .from(cryptoRuns)
      .where(and(eq(cryptoRuns.ownerId, owner), inArray(cryptoRuns.id, ids)))
      .all();
    if (sources.length !== ids.length) {
      throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
    }

    const rows = db
      .select({
        source: cryptoValidations.sourceJobId,
        status: cryptoValidations.status,
        mode: sql<string>`json_extract(${cryptoValidations.configJson}, '$.mode')`,
        meanReturn: sql<number | null>`CASE WHEN MIN(CASE WHEN
          ${cryptoRuns.status} = 'COMPLETED' AND ${cryptoValidationTrials.skipReason} IS NULL
          AND json_type(${cryptoValidationTrials.metricsJson}, '$.totalReturnPct') IN ('real', 'integer')
          THEN 1 ELSE 0 END) = 1 THEN AVG(json_extract(${cryptoValidationTrials.metricsJson}, '$.totalReturnPct')) END`,
      })
      .from(cryptoValidations)
      .leftJoin(
        cryptoValidationTrials,
        and(
          eq(cryptoValidationTrials.validationId, cryptoValidations.id),
          eq(cryptoValidationTrials.role, "OOS"),
          eq(cryptoValidations.status, "COMPLETED"),
        ),
      )
      .leftJoin(
        cryptoRuns,
        and(eq(cryptoRuns.id, cryptoValidationTrials.runId), eq(cryptoRuns.ownerId, owner)),
      )
      .where(
        and(eq(cryptoValidations.ownerId, owner), inArray(cryptoValidations.sourceJobId, ids)),
      )
      .groupBy(cryptoValidations.id)
      .all();

    const emptySearch = { experimentCount: 0, activeCount: 0, completedCount: 0 };
    const summaries = new Map(
      ids.map((jobId) => [
        jobId,
        {
          jobId,
          search: emptySearch,
          validation: {
            experimentCount: 0,
            activeCount: 0,
            completedCount: 0,
            returns: distribution([]),
            modes: { HOLDOUT: 0, WALK_FORWARD: 0 },
          },
        },
      ]),
    );

    const samples = new Map<string, number[]>();
    for (const row of rows) {
      const { validation } = summaries.get(row.source)!;
      validation.experimentCount++;
      if (row.mode === "WALK_FORWARD") validation.modes.WALK_FORWARD++;
      if (row.mode === "HOLDOUT" || row.mode === "OPTIMIZED_HOLDOUT") validation.modes.HOLDOUT++;
      if (row.status === "ACTIVE" || row.status === "CANCELLING") validation.activeCount++;
      if (row.status === "COMPLETED") validation.completedCount++;
      if (row.meanReturn !== null && Number.isFinite(row.meanReturn)) {
        const values = samples.get(row.source) ?? [];
        values.push(row.meanReturn);
        samples.set(row.source, values);
      }
    }
    for (const [source, values] of samples) {
      summaries.get(source)!.validation.returns = distribution(values);
    }
    return [...summaries.values()];
  }

  /** 코인 백테스트 결과의 상위 경로(기간검증 하위 실행 포함)를 반환한다. */
  lineage(owner: string, runId: string): BacktestLineage {
    if (!this.runs.detail(owner, runId)) {
      throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
    }
    const visited = new Set<string>();
    let complete = true;
    let kind: BacktestLineage["kind"] = "original";
    let roleLabel = "결과";

    const walk = (current: string): BacktestLineage["items"] => {
      if (visited.has(current) || visited.size >= 32) {
        complete = false;
        return [{ label: "상위 경로 확인 불가", description: current }];
      }
      visited.add(current);
      if (!this.runs.detail(owner, current)) {
        complete = false;
        return [{ label: "삭제된 상위 백테스트", description: current }];
      }
      const own = {
        label: `결과 ${current.slice(-6)}`,
        href: `/backtests/crypto/${encodeURIComponent(current)}`,
        description: current,
      };
      const trial = this.database.db
        .select({
          parent: cryptoValidations.sourceJobId,
          owner: cryptoValidations.ownerId,
          experiment: cryptoValidationTrials.validationId,
          fold: cryptoValidationTrials.fold,
          role: cryptoValidationTrials.role,
          candidate: cryptoValidationTrials.candidate,
        })
        .from(cryptoValidationTrials)
        .leftJoin(
          cryptoValidations,
          eq(cryptoValidationTrials.validationId, cryptoValidations.id),
        )
        .where(eq(cryptoValidationTrials.runId, current))
        .get();
      if (!trial) return [own];
      if (!trial.parent || trial.owner !== owner) {
        complete = false;
        if (current === runId) {
          kind = "unknown";
          roleLabel = "경로 확인 필요";
        }
        return [{ label: "상위 경로 확인 불가" }, own];
      }
      const role = `${trial.fold + 1}회차 · ${
        trial.role === "TRAIN"
          ? "IS 학습"
          : trial.role === "BASELINE"
            ? "OOS 기준 전략"
            : "OOS 검증"
      }${trial.candidate !== null ? ` · 후보 ${trial.candidate + 1}` : ""}`;
      if (current === runId) {
        kind = "validation";
        roleLabel = role;
      }
      return [
        ...walk(trial.parent),
        {
          label: "기간검증",
          href: `/backtests/crypto/${encodeURIComponent(trial.parent)}/validations`,
        },
        {
          label: `검증 ${trial.experiment.slice(-6)}`,
          href: `/backtests/crypto/validations/${encodeURIComponent(trial.experiment)}`,
        },
        { ...own, label: role },
      ];
    };

    const items = [{ label: "백테스트", href: "/backtests/crypto" }, ...walk(runId)];
    return { kind, roleLabel, complete, items };
  }

  pump(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (!this.pumping) {
      this.pumping = this.tick().finally(() => {
        this.pumping = null;
      });
    }
    return this.pumping;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.pumping;
  }

  private async tick(): Promise<void> {
    const rows = this.database.db
      .select()
      .from(cryptoValidations)
      .where(inArray(cryptoValidations.status, ["ACTIVE", "CANCELLING"]))
      .orderBy(asc(cryptoValidations.createdAtMs))
      .all();

    for (const row of rows.filter((r) => r.status === "CANCELLING")) {
      this.drain(row);
    }
    const row = rows.find((r) => r.status === "ACTIVE");
    if (!row || this.stopping) return;

    try {
      await this.advance(row);
    } catch (error) {
      if (this.row(row.ownerId, row.id)?.status !== "ACTIVE") return;
      this.database.db
        .update(cryptoValidations)
        .set({
          status: "CANCELLING",
          error: error instanceof Error ? error.message : String(error),
        })
        .where(eq(cryptoValidations.id, row.id))
        .run();
      this.drain(this.row(row.ownerId, row.id)!);
    }
  }

  private settleMetrics(
    owner: string,
    trial: typeof cryptoValidationTrials.$inferSelect,
  ): void {
    if (trial.metricsJson || !trial.runId) return;
    const result = this.runs.detail(owner, trial.runId)?.result;
    if (!result) throw new Error("하위 실행의 성과가 없습니다.");
    trial.metricsJson = JSON.stringify(toMetrics(result));
    this.database.db
      .update(cryptoValidationTrials)
      .set({ metricsJson: trial.metricsJson })
      .where(eq(cryptoValidationTrials.id, trial.id))
      .run();
  }

  private finish(owner: string, id: string, status: "COMPLETED" | "FAILED" | "CANCELLED"): void {
    const updated = this.database.db
      .update(cryptoValidations)
      .set({ status, completedAtMs: Date.now() })
      .where(
        and(
          eq(cryptoValidations.id, id),
          inArray(cryptoValidations.status, ["ACTIVE", "CANCELLING"]),
        ),
      )
      .run();
    if (updated.changes > 0 && this.onFinished) {
      const dto = this.get(owner, id);
      if (dto) this.onFinished(dto);
    }
  }

  private drain(row: Row): void {
    let pending = false;
    for (const trial of this.trials(row.id)) {
      if (!trial.runId) continue;
      const run = this.runs.detail(row.ownerId, trial.runId);
      if (run?.status === "COMPLETED") {
        try {
          this.settleMetrics(row.ownerId, trial);
        } catch {
          /* 취소 정리 중 지표 누락은 무시한다. */
        }
      }
      if (run && ["COLLECTING", "QUEUED", "RUNNING"].includes(run.status)) {
        this.runs.cancel(row.ownerId, trial.runId);
      }
      if (this.runs.isDraining(trial.runId)) pending = true;
    }
    if (!pending) {
      this.finish(row.ownerId, row.id, row.error ? "FAILED" : "CANCELLED");
    }
  }

  private async advance(row: Row): Promise<void> {
    const source = cryptoBacktestRequestSchema.parse(JSON.parse(row.requestJson));
    const versions = readRuntimeVersions();
    if (
      versions.executionVersion !== row.executionVersion ||
      versions.validationVersion !== row.validationVersion ||
      latestCryptoStrategyVersion(source.strategyId).version !== row.strategyVersion
    ) {
      throw new Error("검증 중 전략 또는 실행 버전이 변경되었습니다.");
    }
    const config = periodValidationConfigSchema.parse(JSON.parse(row.configJson));
    const plan = JSON.parse(row.planJson) as PeriodValidationPlan;
    if (
      (await this.runs.ensureDatasetHash(source, this.maxWarmupBars(source, plan))) !==
      row.datasetHash
    ) {
      throw new Error("검증 중 캔들 데이터가 변경되었습니다.");
    }
    if (this.stopping || this.row(row.ownerId, row.id)?.status !== "ACTIVE") return;

    const trials = this.trials(row.id);

    if (
      trials.some((t) => {
        if (!t.runId) return false;
        const run = this.runs.detail(row.ownerId, t.runId);
        return (
          (run !== null && ["COLLECTING", "QUEUED", "RUNNING"].includes(run.status)) ||
          this.runs.isDraining(t.runId)
        );
      })
    ) {
      return;
    }

    for (const fold of plan.folds) {
      const group = trials.filter((t) => t.fold === fold.ordinal);
      const train = group.filter((t) => t.role === "TRAIN");
      const oos = group.find((t) => t.role === "OOS")!;

      for (const trial of group) {
        if (!trial.runId) continue;
        const run = this.runs.detail(row.ownerId, trial.runId);
        if (!run || ["FAILED", "CANCELLED"].includes(run.status)) {
          throw new Error(run?.error ?? "하위 실행에 실패했습니다.");
        }
        if (run.status === "COMPLETED") {
          this.settleMetrics(row.ownerId, trial);
        }
      }

      const ready = (t: typeof oos) =>
        Boolean(t.runId && t.metricsJson && this.runs.detail(row.ownerId, t.runId)?.status === "COMPLETED");

      if (!train.every(ready)) {
        this.launch(row, train.find((t) => !t.runId));
        return;
      }

      if (!oos.requestJson && !oos.skipReason) {
        const optimization = getValidationOptimization(config);
        const selected = !optimization
          ? 0
          : selectValidationCandidate(
              train.map((t) => ({
                candidate: t.candidate!,
                metrics: JSON.parse(t.metricsJson!) as ValidationMetrics,
              })),
              optimization,
            );
        this.database.db
          .update(cryptoValidationTrials)
          .set({
            candidate: selected,
            skipReason: selected === null ? "NO_ELIGIBLE_CANDIDATE" : null,
            requestJson:
              selected === null
                ? null
                : JSON.stringify({
                    ...source,
                    parameters: plan.candidates[selected],
                    startDate: fold.test.from,
                    endDate: fold.test.to,
                  }),
          })
          .where(eq(cryptoValidationTrials.id, oos.id))
          .run();
        return;
      }

      const evaluation = group.filter((t) => t.role !== "TRAIN" && !t.skipReason);
      if (!evaluation.every(ready)) {
        this.launch(row, evaluation.find((t) => !t.runId));
        return;
      }
    }

    this.finish(row.ownerId, row.id, "COMPLETED");
  }

  private launch(
    row: Row,
    trial: typeof cryptoValidationTrials.$inferSelect | undefined,
  ): void {
    if (!trial || !trial.requestJson || this.stopping) return;
    const request = cryptoBacktestRequestSchema.parse(JSON.parse(trial.requestJson));
    const runId = randomUUID();
    let created = false;
    this.database.sqlite
      .transaction(() => {
        if (this.row(row.ownerId, row.id)?.status !== "ACTIVE") return;
        const current = this.database.db
          .select()
          .from(cryptoValidationTrials)
          .where(eq(cryptoValidationTrials.id, trial.id))
          .get();
        if (!current || current.runId) return;
        this.runs.createInternalRun(row.ownerId, request, runId);
        this.database.db
          .update(cryptoValidationTrials)
          .set({ runId })
          .where(eq(cryptoValidationTrials.id, trial.id))
          .run();
        created = true;
      })
      .immediate();
    if (created) {
      this.runs.triggerPump();
    }
  }
}
