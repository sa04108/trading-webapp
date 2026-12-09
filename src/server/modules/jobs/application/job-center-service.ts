import type { IntradayValidationService } from "../../intraday/application/intraday-validation-service.js";
import type { CryptoValidationService } from "../../crypto/crypto-validation-service.js";
import type { Container } from "../../../bootstrap/container.js";
import type { PeriodValidationService } from "../../backtest/application/period-validation-service.js";
import type { JobFilter, JobItem, JobKind, JobsResponse, JobStatus } from "../../../../shared/schemas/jobs.js";
import { isFinishedJob } from "../../../../shared/schemas/jobs.js";
import { INTRADAY_STRATEGIES } from "../../../../shared/schemas/intraday-strategies.js";
import { CRYPTO_STRATEGIES } from "../../../../shared/crypto-strategies.js";
import { executionJobProgress, jobPhase, jobProgress } from "./job-progress.js";
import type { BacktestRefreshService } from "../../backtest/application/backtest-refresh-service.js";
import type { ConfigurationSearchService } from "../../backtest/application/configuration-search-service.js";
import { backtestRefreshActionLabel } from "../../../../shared/schemas/backtest-refresh.js";

const active = "('QUEUED', 'RUNNING', 'WAITING', 'CANCELLING')";
const terminal = "('COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')";
const normalizedStatus = `CASE WHEN status IN ${terminal} THEN status
  WHEN status IN ('WAITING_DATA','WAITING_DAILY_QUOTA') THEN 'WAITING'
  WHEN status='CANCELLING' THEN 'CANCELLING' WHEN status='QUEUED' THEN 'QUEUED' ELSE 'RUNNING' END`;
const intradayStatus = `CASE WHEN status='CANCELLED' AND id IN (SELECT value FROM json_each(@draining))
  THEN 'CANCELLING' ELSE ${normalizedStatus} END`;
const preparationStatus = `CASE WHEN cancel_requested=1 AND status NOT IN ${terminal}
  THEN 'CANCELLING' ELSE ${normalizedStatus} END`;

interface Source {
  kind: JobKind;
  table: string;
  status?: string;
  updated: string;
  finished: string;
  where?: string;
}

const sources: Source[] = [
  { kind: "trading-toggle", table: "trading_toggle_jobs", status: "status", updated: "updated_at_ms", finished: "finished_at_ms", where: "owner_id=@owner" },
  { kind: "configuration-search", table: "configuration_searches", updated: "coalesce(completed_at_ms,created_at_ms)", finished: "completed_at_ms", where: "owner_id=@owner AND status<>'PREVIEW'" },
  { kind: "backtest-wizard", table: "backtest_wizard_jobs", status: "status", updated: "updated_at_ms", finished: "finished_at_ms", where: "owner_id=@owner" },
  { kind: "backtest-refresh", table: "backtest_refresh_jobs", updated: "updated_at_ms", finished: "completed_at_ms", where: "owner_id=@owner" },
  { kind: "backtest", table: "backtest_jobs", updated: "coalesce(completed_at_ms, last_received_at_ms, last_progress_at_ms, started_at_ms, created_at_ms)", finished: "coalesce(completed_at_ms, created_at_ms)", where: "NOT EXISTS (SELECT 1 FROM configuration_search_items s WHERE s.job_id=backtest_jobs.id) AND NOT EXISTS (SELECT 1 FROM backtest_validation_trials t WHERE t.job_id=backtest_jobs.id) AND NOT EXISTS (SELECT 1 FROM backtest_wizard_children w JOIN backtest_wizard_jobs parent ON parent.id=w.wizard_id WHERE parent.owner_id=@owner AND w.kind='backtest' AND w.job_id=backtest_jobs.id)" },
  { kind: "preparation", table: "backtest_preparation_jobs", status: preparationStatus, updated: "updated_at_ms", finished: "coalesce(completed_at_ms, updated_at_ms)", where: "(NOT EXISTS (SELECT 1 FROM backtest_wizard_children w JOIN backtest_wizard_jobs parent ON parent.id=w.wizard_id WHERE parent.owner_id=@owner AND w.kind='preparation' AND w.job_id=backtest_preparation_jobs.id) OR EXISTS (SELECT 1 FROM preparation_wizard_references r WHERE r.preparation_job_id=backtest_preparation_jobs.id AND r.user_id=@owner AND r.context NOT IN (SELECT id FROM backtest_wizard_jobs)))" },
  { kind: "validation", table: "backtest_validations", updated: "coalesce(completed_at_ms, created_at_ms)", finished: "coalesce(completed_at_ms, created_at_ms)" },
  { kind: "intraday-validation", table: "intraday_validations", updated: "coalesce(completed_at_ms, created_at_ms)", finished: "coalesce(completed_at_ms, created_at_ms)", where: "owner_id=@owner" },
  { kind: "crypto-validation", table: "crypto_validations", updated: "coalesce(completed_at_ms, created_at_ms)", finished: "coalesce(completed_at_ms, created_at_ms)", where: "owner_id=@owner" },
  { kind: "crypto-backtest", table: "crypto_runs", updated: "updated_at_ms", finished: "updated_at_ms", where: "owner_id=@owner AND NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id=crypto_runs.id)" },
  { kind: "intraday-backtest", table: "intraday_runs", status: intradayStatus, updated: "updated_at_ms", finished: "updated_at_ms", where: "owner_id=@owner AND NOT EXISTS (SELECT 1 FROM configuration_search_items s WHERE s.job_id=intraday_runs.id) AND NOT EXISTS (SELECT 1 FROM intraday_validation_trials t WHERE t.run_id=intraday_runs.id)" },
  { kind: "intraday-collection", table: "intraday_collections", status: intradayStatus, updated: "updated_at_ms", finished: "updated_at_ms", where: "owner_id=@owner AND parent_run_id IS NULL" },
];

// 목록 조회는 커버링 인덱스로 큰 요청·결과 JSON을 읽지 않고, 실제 표시할 페이지의 상태만 보완한다.
const jobsUnionSql = `WITH jobs AS (${sources.map((source) => {
  const status = source.status ?? normalizedStatus;
  return `SELECT '${source.kind}:' || id AS id, '${source.kind}' AS kind, id AS sourceId,
    ${status} AS status, created_at_ms AS createdAtMs, ${source.updated} AS updatedAtMs,
    CASE WHEN (${status}) IN ${terminal} THEN ${source.finished} ELSE NULL END AS finishedAtMs
    FROM ${source.table}${source.where ? ` WHERE ${source.where}` : ""}`;
}).join(" UNION ALL ")}
  UNION ALL SELECT id, substr(id, 1, instr(id, ':')-1), id, status, created_at_ms, updated_at_ms, finished_at_ms
  FROM background_job_history h WHERE NOT EXISTS (SELECT 1 FROM backtest_wizard_children w JOIN backtest_wizard_jobs parent ON parent.id=w.wizard_id WHERE parent.owner_id=@owner AND h.id=w.kind || ':' || w.job_id AND NOT (w.kind='preparation' AND EXISTS (SELECT 1 FROM preparation_wizard_references r WHERE r.preparation_job_id=w.job_id AND r.user_id=@owner AND r.context NOT IN (SELECT id FROM backtest_wizard_jobs)))))`;
const visibleBodySql = `SELECT * FROM jobs j WHERE (status IN ${active} OR @cutoff=0 OR finishedAtMs>=@cutoff)
    AND (status IN ${active} OR NOT EXISTS (SELECT 1 FROM job_dismissals d
      WHERE d.user_id=@owner AND d.job_id=j.id AND d.finished_at_ms=j.finishedAtMs))`;
const jobsCte = `${jobsUnionSql}, visible AS (${visibleBodySql})`;
const filterSql = `(@filter='all' OR (@filter='active' AND status IN ${active}) OR (@filter='finished' AND status IN ${terminal}) OR (@filter='error' AND status IN ('FAILED', 'INTERRUPTED')))`;

const includedInSelection = `visible.id NOT IN (SELECT value FROM json_each(@excludeIds))`;

// 집계와 페이지 추출이 visible을 한 번만 평가하도록 MATERIALIZED CTE로 묶는다.
const listSql = `${jobsUnionSql},
  visible AS MATERIALIZED (${visibleBodySql}),
  counts AS (
    SELECT coalesce(sum(CASE WHEN ${filterSql} THEN 1 ELSE 0 END),0) AS total,
      coalesce(sum(CASE WHEN status IN ${active} THEN 1 ELSE 0 END),0) AS activeCount,
      coalesce(sum(CASE WHEN ${filterSql} AND status IN ${terminal} THEN 1 ELSE 0 END),0) AS finishedCount,
      coalesce(sum(CASE WHEN ${filterSql} AND status IN ${terminal} AND ${includedInSelection} THEN 1 ELSE 0 END),0) AS selectionCount
    FROM visible
  ),
  bounds AS (
    SELECT total, activeCount, finishedCount, selectionCount,
      CASE WHEN total = 0 THEN 0 ELSE min(@offset, ((total - 1) / @limit) * @limit) END AS clampedOffset
    FROM counts
  )
  SELECT b.total, b.activeCount, b.finishedCount, b.selectionCount, b.clampedOffset,
    p.id, p.sourceId, p.kind, p.status, p.createdAtMs, p.updatedAtMs, p.finishedAtMs
  FROM bounds b
  LEFT JOIN (
    SELECT v.id, v.sourceId, v.kind, v.status, v.createdAtMs, v.updatedAtMs, v.finishedAtMs
    FROM visible v
    WHERE ${filterSql}
    ORDER BY CASE WHEN v.status IN ${active} THEN 0 ELSE 1 END, coalesce(v.finishedAtMs, v.createdAtMs) DESC, v.id DESC
    LIMIT @limit OFFSET (SELECT clampedOffset FROM bounds)
  ) p ON 1=1
  ORDER BY CASE WHEN p.status IN ${active} THEN 0 ELSE 1 END, coalesce(p.finishedAtMs, p.createdAtMs) DESC, p.id DESC`;

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface Metadata {
  id: string;
  sourceId: string;
  kind: JobKind;
  status: JobStatus;
  createdAtMs: number;
  updatedAtMs: number;
  finishedAtMs: number | null;
}

interface ListRow {
  total: number;
  activeCount: number;
  finishedCount: number;
  selectionCount: number;
  clampedOffset: number;
  id: string | null;
  sourceId: string | null;
  kind: JobKind | null;
  status: JobStatus | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  finishedAtMs: number | null;
}

export class JobCenterError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export class JobCenterService {
  constructor(private readonly container: Container, private readonly validations: PeriodValidationService, private readonly refreshJobs: BacktestRefreshService, private readonly intradayValidations?: IntradayValidationService, private readonly searches?: ConfigurationSearchService, private readonly cryptoValidations?: CryptoValidationService) {}

  private bindings(owner: string) {
    const days = this.container.config.notificationRetentionDays;
    return { owner, cutoff: days > 0 ? this.container.clock.now() - days * 86_400_000 : 0, draining: JSON.stringify(this.container.intradayService.pendingCancellationIds()) };
  }

  list(owner: string, filter: JobFilter, limit: number, requestedOffset: number, excludeIds: readonly string[] = []): JobsResponse {
    this.container.backtestWizardService.sync(owner);
    const db = this.container.database.sqlite;
    const rawRows = db.prepare(listSql).all({
      ...this.bindings(owner),
      filter,
      excludeIds: JSON.stringify(excludeIds),
      limit,
      offset: requestedOffset,
    }) as ListRow[];
    const first = rawRows[0];
    const counts = {
      total: first?.total ?? 0,
      activeCount: first?.activeCount ?? 0,
      finishedCount: first?.finishedCount ?? 0,
      selectionCount: first?.selectionCount ?? 0,
    };
    const offset = first?.clampedOffset ?? 0;
    const rows: Metadata[] = [];
    for (const item of rawRows) {
      if (item.id === null || item.sourceId === null || item.kind === null || item.status === null || item.createdAtMs === null || item.updatedAtMs === null) continue;
      rows.push({
        id: item.id,
        sourceId: item.sourceId,
        kind: item.kind,
        status: item.status,
        createdAtMs: item.createdAtMs,
        updatedAtMs: item.updatedAtMs,
        finishedAtMs: item.finishedAtMs,
      });
    }
    const jobs = rows.map((row) => {
      const job = this.hydrate(owner, row, false);
      return { ...job, description: job.description?.slice(0, 500) ?? null, error: job.error?.slice(0, 500) ?? null };
    });
    return { jobs, ...counts, retentionDays: this.container.config.notificationRetentionDays, limit, offset };
  }

  private metadata(owner: string, id: string, includeDismissed = false): Metadata | null {
    this.container.backtestWizardService.sync(owner);
    const rows = includeDismissed ? "jobs" : "visible";
    return this.container.database.sqlite.prepare(`${jobsCte} SELECT * FROM ${rows} WHERE id=@id`).get({ ...this.bindings(owner), id }) as Metadata | undefined ?? null;
  }

  get(owner: string, id: string): JobItem {
    const row = this.metadata(owner, id);
    if (!row) throw new JobCenterError("작업 이력을 찾을 수 없습니다.", 404);
    return this.hydrate(owner, row, true);
  }

  private sharedPreparation(owner: string, id: string): boolean {
    return Boolean(this.container.database.sqlite.prepare(`SELECT 1 FROM preparation_wizard_references WHERE preparation_job_id=@id AND (user_id<>@owner OR context IN (SELECT id FROM backtest_wizard_jobs))
      UNION ALL SELECT 1 FROM backtest_jobs WHERE preparation_job_id=@id AND status NOT IN ${terminal}
      UNION ALL SELECT 1 FROM backtest_refresh_jobs WHERE preparation_job_id=@id AND status IN ('QUEUED','PREPARING','SUBMITTING')
      UNION ALL SELECT 1 FROM configuration_search_items i JOIN configuration_searches s ON s.id=i.search_id WHERE i.preparation_job_id=@id AND s.status IN ('ACTIVE','CANCELLING')
      UNION ALL SELECT 1 FROM backtest_validation_trials t JOIN backtest_validations v ON v.id=t.validation_id
        WHERE t.preparation_job_id=@id AND v.status IN ('ACTIVE','CANCELLING') LIMIT 1`).get({ id, owner }));
  }

  private hydrate(owner: string, row: Metadata, detail: boolean): JobItem {
    const db = this.container.database.sqlite;
    let recoveryActive = false;
    let job: JobItem = { id: row.id, kind: row.kind, status: row.status, title: "작업", phase: jobPhase(row.status), description: null, progress: null, error: null,
      createdAtMs: row.createdAtMs, updatedAtMs: row.updatedAtMs, finishedAtMs: row.finishedAtMs, cancellable: !isFinishedJob(row.status) && row.status !== "CANCELLING", link: null };
    const strategyName = (id: string) => this.container.strategyRegistry.describe(id)?.name ?? INTRADAY_STRATEGIES.find((strategy) => strategy.id === id)?.name ?? id;
    const period = (from: string | null, to: string | null) => from && to ? `${from} ~ ${to}` : null;
    switch (row.kind) {
      case "trading-toggle": {
        const data = db.prepare("SELECT deployment_id AS deploymentId, action, title, message FROM trading_toggle_jobs WHERE id=? AND owner_id=?").get(row.sourceId, owner) as { deploymentId: string; action: string; title: string; message: string | null };
        job = { ...job, title: `${data.title} · 자동 매매 ${data.action === "activate" ? "켜기" : "끄기"}`, phase: data.message,
          error: row.status === "FAILED" || row.status === "INTERRUPTED" ? data.message || "자동 매매 전환이 중단되었습니다." : null,
          cancellable: false, link: `/trading?presetId=${encodeURIComponent(data.deploymentId)}` };
        break;
      }
      case "configuration-search": {
        const data = db.prepare("SELECT json_extract(catalog_json,'$.strategyName') AS name, error FROM configuration_searches WHERE id=? AND owner_id=?").get(row.sourceId, owner) as { name: string; error: string | null };
        const counts = db.prepare("SELECT count(*) AS total, sum(CASE WHEN status IN ('COMPLETED','FAILED','CANCELLED') THEN 1 ELSE 0 END) AS done FROM configuration_search_items WHERE search_id=?").get(row.sourceId) as { total: number; done: number };
        job = { ...job, title: `${data.name} · 설정 탐색 실험`, error: data.error, progress: jobProgress(counts.done, counts.total, "백테스트"), link: `/backtests/searches/${encodeURIComponent(row.sourceId)}` };
        break;
      }
      case "backtest-wizard": {
        const draftStrategy = this.container.backtestWizardDraftService.get(owner, row.sourceId, "strategy")?.payload.strategyId;
        const draftDates = this.container.backtestWizardDraftService.get(owner, row.sourceId, "period")?.payload;
        const wizard = this.container.backtestWizardService.get(owner, row.sourceId, {
          includePreparationInput: !draftStrategy || !draftDates,
        });
        recoveryActive = Boolean(wizard.recovery);
        const strategy = draftStrategy ?? wizard.preparationInput?.strategyId;
        const dates = draftDates ?? wizard.preparationInput?.period;
        job = { ...job, title: `${strategy ? `${strategyName(strategy)} · ` : ""}백테스트 위저드`, phase: wizard.phase,
          error: wizard.error, description: dates ? period(dates.from, dates.to) : null, link: wizard.link };
        if (wizard.backtestJobId && !isFinishedJob(wizard.status)) {
          // 진행 표시용 스칼라 컬럼만 조회해 universe_json·universe_schedule_json 로드를 피한다.
          const child = db.prepare(`SELECT id, status, created_at_ms AS createdAtMs, estimated_bars AS estimatedBars,
            attempt, lease_failures AS leaseFailures FROM backtest_jobs WHERE id=?`).get(wizard.backtestJobId) as {
              id: string; status: string; createdAtMs: number; estimatedBars: number; attempt: number; leaseFailures: number;
            } | undefined;
          if (child && !this.container.jobQueue.isTerminal(child.status)) {
            const progress = this.container.agentCoordinator.backtestProgress(child);
            if (progress) job = { ...job, phase: wizard.recovery ? wizard.phase : jobPhase(progress.activity), progress: executionJobProgress(progress) };
          }
        } else if (wizard.preparationJobId && !isFinishedJob(wizard.status)) {
          const child = this.container.backtestPreparationOrchestrator.get(wizard.preparationJobId);
          if (child && !this.container.backtestPreparationOrchestrator.isTerminal(child.status)) {
            const progress = this.container.agentCoordinator.preparationView(child).progress;
            job = { ...job, progress: progress ? executionJobProgress(progress) : jobProgress(child.doneSymbols, child.totalSymbols, "종목") };
          }
        }
        break;
      }
      case "backtest-refresh": {
        const { refresh, preparation } = this.refreshJobs.getSummary(owner, row.sourceId);
        job = { ...job, title: `${backtestRefreshActionLabel(refresh.action)} · 데이터 업데이트`, phase: refresh.message,
          error: refresh.error, description: "최신 데이터로 준비한 뒤 요청한 작업을 자동으로 실행합니다.",
          progress: preparation ? jobProgress(preparation.doneSymbols, preparation.totalSymbols, "종목") : null,
          link: refresh.resultHref ?? `/backtests/${encodeURIComponent(refresh.sourceJobId)}?refreshJob=${encodeURIComponent(refresh.id)}` };
        break;
      }
      case "benchmark": case "symbol-master": {
        const saved = db.prepare("SELECT snapshot_json FROM background_job_history WHERE id=?").get(row.id) as { snapshot_json: string };
        const snapshot = JSON.parse(saved.snapshot_json) as JobItem;
        return { ...snapshot, link: snapshot.link ?? `/jobs/${encodeURIComponent(row.id)}` };
      }
      case "backtest": {
        if (isFinishedJob(row.status)) {
          // 완료 행은 error가 항상 NULL이므로 universe_json·universe_schedule_json 앞의 컬럼만 읽는다.
          const data = row.status === "COMPLETED"
            ? db.prepare(`SELECT status, strategy_id AS strategyId, NULL AS error,
                json_extract(request_json,'$.period.from') AS dateFrom, json_extract(request_json,'$.period.to') AS dateTo
                FROM backtest_jobs WHERE id=?`).get(row.sourceId) as {
                  status: string; strategyId: string; error: string | null; dateFrom: string | null; dateTo: string | null;
                }
            : db.prepare(`SELECT status, strategy_id AS strategyId, error,
                json_extract(request_json,'$.period.from') AS dateFrom, json_extract(request_json,'$.period.to') AS dateTo
                FROM backtest_jobs WHERE id=?`).get(row.sourceId) as {
                  status: string; strategyId: string; error: string | null; dateFrom: string | null; dateTo: string | null;
                };
          job = { ...job, title: `${strategyName(data.strategyId)} · 일봉 백테스트`, description: period(data.dateFrom, data.dateTo), phase: jobPhase(data.status), error: data.error, progress: null, link: `/backtests/${encodeURIComponent(row.sourceId)}` };
          break;
        }
        const data = db.prepare(`SELECT id, status, strategy_id AS strategyId, execution_activity AS activity, progress_bars AS current,
          total_bars AS total, progress_label AS label, result_transfer_bytes AS transfer, result_transfer_total_bytes AS transferTotal,
          agent_id AS agentId, last_progress_at_ms AS lastProgressAtMs, created_at_ms AS createdAtMs,
          estimated_bars AS estimatedBars, attempt, lease_failures AS leaseFailures, error,
          json_extract(request_json,'$.period.from') AS dateFrom, json_extract(request_json,'$.period.to') AS dateTo
          FROM backtest_jobs WHERE id=?`).get(row.sourceId) as {
            id: string; status: string; strategyId: string; activity: string | null; current: number | null; total: number | null; label: string | null;
            transfer: number | null; transferTotal: number | null; agentId: string | null; lastProgressAtMs: number | null;
            createdAtMs: number; estimatedBars: number; attempt: number; leaseFailures: number; error: string | null; dateFrom: string; dateTo: string;
          };
        const activity = data.agentId && data.lastProgressAtMs === null && row.status === "RUNNING" ? "STARTING_WORKER" : data.activity;
        const progress = activity === "UPLOADING_RESULT" ? jobProgress(data.transfer, data.transferTotal, "결과 전송 (바이트)")
          : row.status === "RUNNING" && (activity === "CALCULATING_BACKTEST" || activity === null) ? jobProgress(data.current, data.total, data.label) : null;
        job = { ...job, title: `${strategyName(data.strategyId)} · 일봉 백테스트`, description: period(data.dateFrom, data.dateTo), phase: jobPhase(activity ?? data.status), error: data.error, progress, link: `/backtests/${encodeURIComponent(row.sourceId)}` };
        if (detail && row.status === "QUEUED") {
          const progress = this.container.agentCoordinator.backtestProgress(data);
          if (progress) job = { ...job, phase: jobPhase(progress.activity), description: [job.description, progress.detail].filter(Boolean).join("\n"), progress: executionJobProgress(progress) };
        }
        break;
      }
      case "preparation": {
        if (row.sourceId === row.id) {
          const archive = db.prepare("SELECT snapshot_json FROM background_job_history WHERE id=?").get(row.id) as { snapshot_json: string } | undefined;
          if (archive) {
            const snapshot = JSON.parse(archive.snapshot_json) as JobItem;
            return { ...snapshot, link: snapshot.link ?? `/jobs/${encodeURIComponent(row.id)}` };
          }
        }
        // 완료 행은 preview_json(12번 컬럼) 뒤의 error를 읽지 않아 overflow 순회를 피한다.
        const data = row.status === "COMPLETED"
          ? db.prepare(`SELECT phase, done_symbols AS current, total_symbols AS total, NULL AS error,
              json_extract(request_json,'$.strategyId') AS strategyId, json_extract(request_json,'$.period.from') AS dateFrom,
              json_extract(request_json,'$.period.to') AS dateTo FROM backtest_preparation_jobs WHERE id=?`).get(row.sourceId) as {
                phase: string; current: number; total: number; error: string | null; strategyId: string | null; dateFrom: string | null; dateTo: string | null;
              }
          : db.prepare(`SELECT phase, done_symbols AS current, total_symbols AS total, error,
              json_extract(request_json,'$.strategyId') AS strategyId, json_extract(request_json,'$.period.from') AS dateFrom,
              json_extract(request_json,'$.period.to') AS dateTo FROM backtest_preparation_jobs WHERE id=?`).get(row.sourceId) as {
                phase: string; current: number; total: number; error: string | null; strategyId: string | null; dateFrom: string | null; dateTo: string | null;
              };
        const shared = job.cancellable && this.sharedPreparation(owner, row.sourceId);
        job = { ...job, title: `${data.strategyId ? `${strategyName(data.strategyId)} · ` : ""}유니버스 준비`, phase: jobPhase(data.phase),
          description: [period(data.dateFrom, data.dateTo), shared ? "진행 중인 다른 작업과 공유 중입니다. 연결된 백테스트·실험을 먼저 취소하세요." : null].filter(Boolean).join("\n") || null,
          error: data.error, progress: row.status === "RUNNING" && data.total > 0 ? jobProgress(data.current, data.total, "종목") : null, cancellable: job.cancellable && !shared, link: `/jobs/${encodeURIComponent(row.id)}` };
        if (detail && !isFinishedJob(row.status) && row.status !== "CANCELLING") {
          const source = this.container.backtestPreparationOrchestrator.get(row.sourceId);
          const progress = source ? this.container.agentCoordinator.preparationView(source).progress : null;
          if (progress) job = { ...job, phase: jobPhase(progress.activity), description: [job.description, progress.detail].filter(Boolean).join("\n") || null, progress: executionJobProgress(progress) };
        }
        break;
      }
      case "validation": {
        const data = db.prepare(`SELECT phase, error,
          json_extract(request_json,'$.strategyId') AS strategyId, json_extract(plan_json,'$.totalRuns') AS total FROM backtest_validations WHERE id=?`).get(row.sourceId) as { phase: string; strategyId: string; total: number; error: string | null };
        const counts = db.prepare(`SELECT count(*) AS done,
          coalesce(sum(CASE WHEN t.skip_reason IS NOT NULL THEN 1 ELSE 0 END), 0) AS notEvaluated
          FROM backtest_validation_trials t LEFT JOIN backtest_jobs j ON j.id=t.job_id
          WHERE t.validation_id=? AND (t.skip_reason IS NOT NULL OR j.status IN ${terminal})`).get(row.sourceId) as { done: number; notEvaluated: number };
        job = { ...job, title: `${strategyName(data.strategyId)} · 기간 검증`, phase: jobPhase(data.phase), error: data.error,
          description: counts.notEvaluated ? `선택 가능한 IS 후보가 없어 선택 전략 OOS ${counts.notEvaluated}회 미평가` : null,
          progress: jobProgress(counts.done, data.total, "실행 처리 (미평가 포함)"), link: `/backtests/validations/${encodeURIComponent(row.sourceId)}` };
        break;
      }
      case "intraday-validation": {
        const data = db.prepare(`SELECT error, status, json_extract(request_json, '$.strategyId') AS strategyId,
          json_extract(request_json, '$.symbol') AS symbol, json_extract(request_json, '$.period.from') AS dateFrom,
          json_extract(request_json, '$.period.to') AS dateTo, json_extract(plan_json, '$.totalRuns') AS total
          FROM intraday_validations WHERE id=? AND owner_id=?`).get(row.sourceId, owner) as { error: string | null; status: string; strategyId: string; symbol: string; dateFrom: string; dateTo: string; total: number };
        const counts = db.prepare(`SELECT count(*) AS done FROM intraday_validation_trials t
          LEFT JOIN intraday_runs r ON r.id=t.run_id WHERE t.validation_id=? AND (t.skip_reason IS NOT NULL OR r.status='COMPLETED')`).get(row.sourceId) as { done: number };
        job = { ...job, title: `${strategyName(data.strategyId)} · 분봉 기간 검증`, phase: data.status === "ACTIVE" ? "검증 실행 중" : jobPhase(data.status),
          description: [data.symbol, period(data.dateFrom, data.dateTo)].filter(Boolean).join(" · "), error: data.error,
          progress: jobProgress(counts.done, data.total, "실행 처리 (미평가 포함)"), link: `/backtests/intraday/validations/${encodeURIComponent(row.sourceId)}` };
        break;
      }
      case "crypto-validation": {
        const data = db.prepare(`SELECT error, status, json_extract(request_json, '$.strategyId') AS strategyId,
          json_extract(request_json, '$.market') AS market, json_extract(request_json, '$.startDate') AS dateFrom,
          json_extract(request_json, '$.endDate') AS dateTo, json_extract(plan_json, '$.totalRuns') AS total
          FROM crypto_validations WHERE id=? AND owner_id=?`).get(row.sourceId, owner) as { error: string | null; status: string; strategyId: string; market: string; dateFrom: string; dateTo: string; total: number };
        const counts = db.prepare(`SELECT count(*) AS done FROM crypto_validation_trials t
          LEFT JOIN crypto_runs r ON r.id=t.run_id WHERE t.validation_id=? AND (t.skip_reason IS NOT NULL OR r.status='COMPLETED')`).get(row.sourceId) as { done: number };
        const name = CRYPTO_STRATEGIES.find((s) => s.id === data.strategyId)?.name ?? data.strategyId;
        job = { ...job, title: `${name} · 코인 기간 검증`, phase: data.status === "ACTIVE" ? "검증 실행 중" : jobPhase(data.status),
          description: [data.market, period(data.dateFrom, data.dateTo)].filter(Boolean).join(" · "), error: data.error,
          progress: jobProgress(counts.done, data.total, "실행 처리 (미평가 포함)"), link: `/backtests/crypto/validations/${encodeURIComponent(row.sourceId)}` };
        break;
      }
      case "crypto-backtest": {
        const data = db
          .prepare("SELECT strategy_id AS strategyId, market, timeframe, request_json AS requestJson, status, error FROM crypto_runs WHERE id=? AND owner_id=?")
          .get(row.sourceId, owner) as {
            strategyId: string; market: string; timeframe: string; requestJson: string; status: string; error: string | null;
          };
        const req = parseJsonObject(data.requestJson);
        const startDate = typeof req.startDate === "string" ? req.startDate : null;
        const endDate = typeof req.endDate === "string" ? req.endDate : null;
        const name = CRYPTO_STRATEGIES.find((s) => s.id === data.strategyId)?.name ?? data.strategyId;
        job = {
          ...job,
          title: `${name} · 코인 단기 백테스트`,
          description: `${data.market} (${data.timeframe}) · ${period(startDate, endDate)}`,
          phase: data.status === "COLLECTING" ? "업비트 분봉 수집" : jobPhase(data.status),
          error: data.error,
          link: `/backtests/crypto/${encodeURIComponent(row.sourceId)}`,
        };
        break;
      }
      case "intraday-backtest": {
        const data = db.prepare(`SELECT request_json AS requestJson, status, error FROM intraday_runs WHERE id=? AND owner_id=?`).get(row.sourceId, owner) as { requestJson: string; status: string; error: string | null };
        const req = parseJsonObject(data.requestJson);
        const reqPeriod = req.period !== null && typeof req.period === "object" && !Array.isArray(req.period)
          ? (req.period as Record<string, unknown>)
          : {};
        const strategyId = typeof req.strategyId === "string" ? req.strategyId : "알 수 없는 전략";
        const symbol = typeof req.symbol === "string" ? req.symbol : "알 수 없는 종목";
        const dateFrom = typeof reqPeriod.from === "string" ? reqPeriod.from : null;
        const dateTo = typeof reqPeriod.to === "string" ? reqPeriod.to : null;
        job = { ...job, title: `${strategyName(strategyId)} · 분봉 백테스트`, description: `${symbol} · ${period(dateFrom, dateTo)}`, phase: jobPhase(data.status), error: data.error, link: `/backtests/intraday/${encodeURIComponent(row.sourceId)}` };
        if (data.status === "PREPARING") {
          const collection = db.prepare("SELECT fetched_bars AS bars, pages FROM intraday_collections WHERE parent_run_id=? AND owner_id=? ORDER BY created_at_ms DESC LIMIT 1").get(row.sourceId, owner) as { bars: number; pages: number } | undefined;
          if (collection) job = { ...job, progress: jobProgress(collection.bars, null, `${collection.pages}페이지 · ${collection.bars.toLocaleString("ko-KR")}봉 수집`) };
        }
        break;
      }
      case "intraday-collection": {
        const data = db.prepare(`SELECT symbol, period_json AS periodJson, fetched_bars AS bars, pages, error FROM intraday_collections WHERE id=? AND owner_id=?`).get(row.sourceId, owner) as { symbol: string; periodJson: string; bars: number; pages: number; error: string | null };
        const reqPeriod = parseJsonObject(data.periodJson);
        const dateFrom = typeof reqPeriod.from === "string" ? reqPeriod.from : null;
        const dateTo = typeof reqPeriod.to === "string" ? reqPeriod.to : null;
        job = { ...job, title: `${data.symbol ?? "알 수 없는 종목"} · 분봉 수집`, description: period(dateFrom, dateTo), progress: jobProgress(data.bars, null, `${data.pages}페이지 · ${data.bars.toLocaleString("ko-KR")}봉 수집`), error: data.error, link: `/datasets/intraday?symbol=${encodeURIComponent(data.symbol ?? "")}` };
        break;
      }
    }
    if (row.status === "CANCELLING") job = { ...job, phase: recoveryActive ? job.phase : "진행 중인 처리가 끝나면 취소됩니다", cancellable: false };
    return job;
  }

  cancel(owner: string, actor: string, id: string): JobItem {
    const row = this.metadata(owner, id);
    if (!row) throw new JobCenterError("작업 이력을 찾을 수 없습니다.", 404);
    const job = this.hydrate(owner, row, false);
    if (job.status === "CANCELLING") return job;
    if (!job.cancellable) throw new JobCenterError("이미 종료되었거나 다른 작업에서 사용 중인 작업은 취소할 수 없습니다.", 409);
    switch (row.kind) {
      case "configuration-search": this.searches?.cancel(owner, row.sourceId); break;
      case "backtest-wizard": this.container.backtestWizardService.cancel(owner, row.sourceId); break;
      case "backtest-refresh": this.refreshJobs.cancel(owner, row.sourceId); break;
      case "backtest": this.container.jobOrchestrator.cancel(row.sourceId); break;
      case "preparation": this.container.backtestPreparationOrchestrator.cancel(row.sourceId); break;
      case "validation": this.validations.cancel(row.sourceId); break;
      case "intraday-validation": {
        if (!this.intradayValidations) throw new JobCenterError("분봉 검증 취소 서비스를 사용할 수 없습니다.", 503);
        this.intradayValidations.cancel(owner, row.sourceId); break;
      }
      case "crypto-validation": {
        if (!this.cryptoValidations) throw new JobCenterError("코인 검증 취소 서비스를 사용할 수 없습니다.", 503);
        this.cryptoValidations.cancel(owner, row.sourceId); break;
      }
      case "crypto-backtest": this.container.cryptoBacktestService.cancel(owner, row.sourceId); break;
      case "intraday-backtest": this.container.intradayService.cancelRun(owner, row.sourceId); break;
      case "intraday-collection": this.container.intradayService.cancelCollection(owner, row.sourceId); break;
      case "benchmark": this.container.benchmarkService.cancelJob(row.id); break;
      case "symbol-master": this.container.symbolMasterBackfill.cancelJob(row.id); break;
    }
    this.container.auditLog.record(actor, "job.cancel-requested", { id });
    return this.get(owner, id);
  }

  removeAll(owner: string, actor: string, filter: JobFilter, excludeIds: readonly string[]): void {
    this.container.database.sqlite.transaction(() => {
      this.container.backtestWizardService.sync(owner);
      const result = this.container.database.sqlite.prepare(`${jobsCte}
        INSERT INTO job_dismissals (user_id, job_id, finished_at_ms)
        SELECT @owner, id, coalesce(finishedAtMs, updatedAtMs) FROM visible
        WHERE ${filterSql} AND status IN ${terminal}
          AND ${includedInSelection}
        ON CONFLICT(user_id, job_id) DO UPDATE SET finished_at_ms=excluded.finished_at_ms`)
        .run({ ...this.bindings(owner), filter, excludeIds: JSON.stringify(excludeIds) });
      this.container.auditLog.record(actor, "job.history-dismissed", { count: result.changes, filter, excludeIds });
    })();
  }

  remove(owner: string, actor: string, ids: readonly string[]): void {
    this.container.database.sqlite.transaction(() => {
      const rows = ids.map((id) => this.metadata(owner, id, true));
      if (rows.some((row) => !row)) throw new JobCenterError("작업 이력을 찾을 수 없습니다.", 404);
      if (rows.some((row) => !isFinishedJob(row!.status))) throw new JobCenterError("종료된 작업 이력만 삭제할 수 있습니다.", 409);
      const insert = this.container.database.sqlite.prepare(`INSERT INTO job_dismissals (user_id,job_id,finished_at_ms) VALUES (?,?,?)
        ON CONFLICT(user_id,job_id) DO UPDATE SET finished_at_ms=excluded.finished_at_ms`);
      for (const row of rows) insert.run(owner, row!.id, row!.finishedAtMs ?? row!.updatedAtMs);
      this.container.auditLog.record(actor, "job.history-dismissed", { ids });
    })();
  }
}
