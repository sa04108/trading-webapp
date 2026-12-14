import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import type {
  BacktestDeletionPreview,
  BacktestDeletionRequest,
} from "../../../../shared/schemas/backtest-deletion.js";

type Mode = "daily";
type Row = { id: string; status: string; ownerId?: string };
type JobRow = Row & { preparationJobId?: string | null };
type Plan = {
  jobs: Set<string>;
  searches: Set<string>;
  validations: Set<string>;
  blockers: Set<string>;
  preparationJobIds: Set<string>;
};
const terminal = (status: string) => ["COMPLETED", "FAILED", "CANCELLED"].includes(status);
export class BacktestDeletionError extends Error {
  constructor(message: string, readonly statusCode = 409) { super(message); }
}

/** 표시한 삭제 범위와 실제 정리 범위를 같은 그래프로 계산하고 한 트랜잭션으로 지운다. */
export class BacktestDeletionService {
  constructor(private readonly db: AppDatabase, private readonly hooks: {
    beforeDeleteDaily?: (ids: string[]) => void;
    collectPreparations?: (candidateIds: string[]) => void;
  } = {}) {}

  preview(owner: string, mode: Mode, ids: string[]): BacktestDeletionPreview {
    return this.db.transaction(() => this.summary(owner, mode, ids, this.plan(owner, mode, ids)));
  }

  /** 개별 ID 목록 또는 전략 전체 선택({ all: true, strategyId, excludeIds })의 삭제 범위를 계산한다. */
  previewSelection(owner: string, target: BacktestDeletionRequest): BacktestDeletionPreview {
    return this.db.transaction(() => {
      const ids = this.resolveTargetIds(owner, target);
      return this.summary(owner, target.mode, ids, this.plan(owner, target.mode, ids));
    });
  }

  delete(owner: string, mode: Mode, ids: string[], token?: string): BacktestDeletionPreview {
    return this.deleteSelection(owner, { mode, ids }, token);
  }

  /** 개별 ID 목록 또는 전략 전체 선택을 단일 트랜잭션에서 검증·삭제한다. */
  deleteSelection(owner: string, target: BacktestDeletionRequest, token?: string): BacktestDeletionPreview {
    return this.db.transaction(() => {
      const ids = this.resolveTargetIds(owner, target);
      const plan = this.plan(owner, target.mode, ids), summary = this.summary(owner, target.mode, ids, plan);
      if (token !== undefined && token !== summary.token) throw new BacktestDeletionError("연결된 기록이 변경되었습니다. 삭제 내용을 다시 확인하세요.");
      if (summary.blockers.length) throw new BacktestDeletionError(summary.blockers.join(" "));
      if (plan.jobs.size === 0) return summary;
      const candidatePreparationIds = this.collectCandidatePreparationIds(plan);
      // 모든 소유권·실행 상태를 검증한 다음 참조를 먼저 끊는다. 실패하면 전체를 롤백한다.
      this.hooks.beforeDeleteDaily?.([...plan.jobs]);
      this.remove("configuration_searches", plan.searches);
      this.remove("backtest_validations", plan.validations);
      this.remove("backtest_jobs", plan.jobs);
      this.hooks.collectPreparations?.(candidatePreparationIds);
      return summary;
    }, { behavior: "immediate" });
  }

  private resolveTargetIds(_owner: string, target: BacktestDeletionRequest): string[] {
    if ("ids" in target) return target.ids;
    const excludeClause = target.excludeIds.length
      ? sql`AND id NOT IN (SELECT value FROM json_each(${JSON.stringify(target.excludeIds)}))`
      : sql``;
    return this.db.all<{ id: string }>(sql`
      SELECT id FROM backtest_jobs
      WHERE strategy_id = ${target.strategyId}
        AND status IN ('COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
        AND NOT EXISTS (SELECT 1 FROM backtest_validation_trials v WHERE v.job_id = backtest_jobs.id)
        AND NOT EXISTS (SELECT 1 FROM configuration_search_items s WHERE s.job_id = backtest_jobs.id)
        ${excludeClause}
    `).map((row) => row.id);
  }

  /** 삭제 대상과 함께 연쇄 삭제되는 행들이 참조하던 준비 작업 ID만 수집한다. */
  private collectCandidatePreparationIds(plan: Plan): string[] {
    const candidates = new Set(plan.preparationJobIds);
    const jobIdsJson = JSON.stringify([...plan.jobs]);
    for (const row of this.db.all<{ id: string }>(sql`
      SELECT DISTINCT preparation_job_id AS id FROM backtest_refresh_jobs
      WHERE source_job_id IN (SELECT value FROM json_each(${jobIdsJson}))
        AND preparation_job_id IS NOT NULL
    `)) candidates.add(row.id);
    if (plan.validations.size > 0) {
      const validationIdsJson = JSON.stringify([...plan.validations]);
      for (const row of this.db.all<{ id: string }>(sql`
        SELECT DISTINCT preparation_job_id AS id FROM backtest_validation_trials
        WHERE validation_id IN (SELECT value FROM json_each(${validationIdsJson}))
          AND preparation_job_id IS NOT NULL
      `)) candidates.add(row.id);
    }
    if (plan.searches.size > 0) {
      const searchIdsJson = JSON.stringify([...plan.searches]);
      for (const row of this.db.all<{ id: string }>(sql`
        SELECT DISTINCT preparation_job_id AS id FROM configuration_search_items
        WHERE search_id IN (SELECT value FROM json_each(${searchIdsJson}))
          AND preparation_job_id IS NOT NULL
      `)) candidates.add(row.id);
    }
    return [...candidates];
  }

  private remove(table: string, ids: Set<string>): void {
    if (ids.size === 0) return;
    this.db.run(sql`DELETE FROM ${sql.identifier(table)} WHERE id IN (SELECT value FROM json_each(${JSON.stringify([...ids])}))`);
  }

  private summary(owner: string, mode: Mode, ids: string[], plan: Plan): BacktestDeletionPreview {
    const sorted = (values: Iterable<string>) => [...values].sort();
    return {
      backtestCount: plan.jobs.size,
      configurationSearchCount: plan.searches.size,
      periodValidationCount: plan.validations.size,
      blockers: [...plan.blockers],
      token: createHash("sha256").update(JSON.stringify([owner, mode, sorted(new Set(ids)), sorted(plan.jobs), sorted(plan.searches), sorted(plan.validations)])).digest("hex"),
    };
  }

  private plan(owner: string, mode: Mode, ids: string[]): Plan {
    const plan: Plan = {
      jobs: new Set(),
      searches: new Set(),
      validations: new Set(),
      blockers: new Set(),
      preparationJobIds: new Set(),
    };
    const roots = [...new Set(ids)];
    if (roots.length === 0) return plan;

    const refreshBlocker = "데이터 업데이트 후 실행 작업이 진행 중입니다. 해당 작업이 종료된 뒤 삭제할 수 있습니다.";
    const owned = (row: Row | undefined) => {
      if (!row || (row.ownerId !== undefined && row.ownerId !== owner)) throw new BacktestDeletionError("삭제할 백테스트 또는 연결된 기록을 찾을 수 없습니다.", 404);
      return row;
    };
    const readJobs = (targetIds: readonly string[]) => this.db.all<JobRow>(sql`
      SELECT id, status, preparation_job_id AS preparationJobId
      FROM backtest_jobs
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(targetIds)}))
    `);

    // 선택된 루트는 모두 존재해야 한다. 이미 삭제된 옛 실험 자식은 참조만 정리한다.
    let waveRows = readJobs(roots);
    if (waveRows.length !== roots.length) {
      throw new BacktestDeletionError("삭제할 백테스트 또는 연결된 기록을 찾을 수 없습니다.", 404);
    }

    while (waveRows.length > 0) {
      const waveJobIds: string[] = [];
      for (const job of waveRows) {
        if (plan.jobs.has(job.id)) continue;
        owned(job);
        plan.jobs.add(job.id);
        if (job.preparationJobId) plan.preparationJobIds.add(job.preparationJobId);
        if (!(terminal(job.status) || job.status === "INTERRUPTED")) {
          plan.blockers.add("실행 중이거나 정리 중인 백테스트가 있습니다. 실행이 종료된 뒤 삭제할 수 있습니다.");
        }
        waveJobIds.push(job.id);
      }
      if (waveJobIds.length === 0) break;

      const waveJson = JSON.stringify(waveJobIds);
      if (!plan.blockers.has(refreshBlocker) && this.db.get(sql`
        SELECT 1 FROM backtest_refresh_jobs
        WHERE source_job_id IN (SELECT value FROM json_each(${waveJson}))
          AND status IN ('QUEUED','PREPARING','SUBMITTING')
        LIMIT 1
      `)) {
        plan.blockers.add(refreshBlocker);
      }

      // OR 조건으로 인한 전체 스캔을 피하려고 source_job_id와 item.job_id 조회를 각각 인덱스 경로로 분리한다.
      const searchesBySource = this.db.all<Row>(sql`
        SELECT id, status, owner_id AS ownerId
        FROM configuration_searches
        WHERE mode = ${mode}
          AND source_job_id IN (SELECT value FROM json_each(${waveJson}))
      `);
      const searchesByItems = this.db.all<Row>(sql`
        SELECT id, status, owner_id AS ownerId
        FROM configuration_searches
        WHERE id IN (
          SELECT search_id FROM configuration_search_items
          WHERE job_id IN (SELECT value FROM json_each(${waveJson}))
        ) AND +mode = ${mode}
      `);
      const newSearchIds: string[] = [];
      for (const row of [...searchesBySource, ...searchesByItems]) {
        if (plan.searches.has(row.id)) continue;
        owned(row);
        plan.searches.add(row.id);
        if (row.status !== "PREVIEW" && !terminal(row.status)) {
          plan.blockers.add("진행 중인 설정 탐색 실험이 있습니다. 실험이 종료된 뒤 삭제할 수 있습니다.");
        }
        newSearchIds.push(row.id);
      }

      const validationsBySource = this.db.all<Row>(sql`
        SELECT id, status
        FROM backtest_validations
        WHERE source_job_id IN (SELECT value FROM json_each(${waveJson}))
      `);
      const validationsByTrials = this.db.all<Row>(sql`
        SELECT DISTINCT v.id, v.status
        FROM backtest_validation_trials t
        JOIN backtest_validations v ON v.id = t.validation_id
        WHERE t.job_id IN (SELECT value FROM json_each(${waveJson}))
      `);
      const newValidationIds: string[] = [];
      for (const row of [...validationsBySource, ...validationsByTrials]) {
        if (plan.validations.has(row.id)) continue;
        owned(row);
        plan.validations.add(row.id);
        if (!terminal(row.status)) {
          plan.blockers.add("진행 중인 기간검증이 있습니다. 검증이 종료된 뒤 삭제할 수 있습니다.");
        }
        newValidationIds.push(row.id);
      }

      // 자식 결과를 직접 삭제할 때에도 그 결과를 소유한 실험과 형제 결과를 명시적으로 포함한다.
      const nextJobIds = new Set<string>();
      if (newSearchIds.length > 0) {
        const searchIdsJson = JSON.stringify(newSearchIds);
        for (const child of this.db.all<{ id: string }>(sql`
          SELECT job_id AS id FROM configuration_search_items
          WHERE search_id IN (SELECT value FROM json_each(${searchIdsJson}))
            AND job_id IS NOT NULL
        `)) {
          if (!plan.jobs.has(child.id)) nextJobIds.add(child.id);
        }
      }
      if (newValidationIds.length > 0) {
        const validationIdsJson = JSON.stringify(newValidationIds);
        for (const child of this.db.all<{ id: string }>(sql`
          SELECT job_id AS id FROM backtest_validation_trials
          WHERE validation_id IN (SELECT value FROM json_each(${validationIdsJson}))
            AND job_id IS NOT NULL
        `)) {
          if (!plan.jobs.has(child.id)) nextJobIds.add(child.id);
        }
      }

      waveRows = nextJobIds.size > 0 ? readJobs([...nextJobIds]) : [];
    }

    return plan;
  }
}
