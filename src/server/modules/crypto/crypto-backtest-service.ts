import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import {
  cryptoBacktestRequestSchema,
  cryptoBacktestResultSchema,
  cryptoRequestMarkets,
  cryptoStoredMarketKey,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoBacktestResult,
  type CryptoCandle,
  type CryptoRunDetail,
  type CryptoRunStatus,
  type CryptoRunSummary,
} from "../../../shared/crypto.js";
import { getCryptoStrategy } from "../../../shared/crypto-strategies.js";
import type { HistoryGroup, HistoryQuery } from "../../../shared/schemas/backtest-history.js";
import {
  rankSimilarCryptoBacktests,
  type SimilarBacktestsResponse,
} from "../../../shared/backtest-similarity.js";
import { latestCryptoStrategyVersion } from "../../../runtime/modules/crypto/domain/strategy-versions.js";
import type { Logger } from "../../shared/logger.js";
import type { CryptoCandleStore } from "./crypto-candle-store.js";

const DAY_MS = 86_400_000;
const WORKER_TIMEOUT_MS = 120_000;

interface RunRow {
  id: string;
  owner_id: string;
  strategy_id: string;
  market: string;
  timeframe: string;
  request_json: string;
  status: CryptoRunStatus;
  created_at_ms: number;
  updated_at_ms: number;
  strategy_version: string;
  dataset_hash: string | null;
  result_json: string | null;
  error: string | null;
}

const httpError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

function toSummary(row: RunRow): CryptoRunSummary {
  const request = JSON.parse(row.request_json) as CryptoBacktestRequest;
  let metrics: CryptoRunSummary["metrics"] = null;
  if (row.result_json) {
    const parsed = JSON.parse(row.result_json) as CryptoBacktestResult;
    metrics = {
      totalReturn: parsed.totalReturn,
      maxDrawdown: parsed.maxDrawdown,
      completedTrades: parsed.completedTrades,
      winRate: parsed.winRate,
      sharpe: parsed.sharpe ?? null,
    };
  }
  return {
    id: row.id,
    request,
    status: row.status,
    strategyVersion: row.strategy_version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    error: row.error,
    metrics,
  };
}

export interface CryptoBacktestServiceOptions {
  db: Database.Database;
  candleStore: CryptoCandleStore;
  tempRoot: string;
  logger?: Logger;
  now?: () => number;
  /** 테스트에서 자식 프로세스 대신 인라인 계산을 주입할 때 사용한다. */
  inlineExecute?: boolean;
  onTerminal?: (run: CryptoRunSummary) => void;
}

/**
 * 코인 백테스트 영속 큐 및 격리 워커 실행 서비스.
 * 기존 주식 일봉 Agent 프로토콜과 분리하여 서버 전용 격리 자식 프로세스에서 실행한다.
 */
export class CryptoBacktestService {
  private readonly db: Database.Database;
  private readonly candleStore: CryptoCandleStore;
  private readonly tempRoot: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly inlineExecute: boolean;
  private readonly onTerminal?: (run: CryptoRunSummary) => void;

  private stopped = false;
  private loop: Promise<void> | null = null;
  private activeJob: { id: string; abort: AbortController; child?: ChildProcess } | null = null;

  constructor(options: CryptoBacktestServiceOptions) {
    this.db = options.db;
    this.candleStore = options.candleStore;
    this.tempRoot = options.tempRoot;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.inlineExecute = options.inlineExecute ?? false;
    this.onTerminal = options.onTerminal;
  }

  /** 서버 부팅 시 미완료 백테스트 작업을 대기 상태로 복구하고 실행 루프를 시작한다. */
  start(): void {
    this.db
      .prepare(
        `UPDATE crypto_runs SET status='COLLECTING', updated_at_ms=?
         WHERE status IN ('QUEUED', 'RUNNING')`,
      )
      .run(this.now());
    this.pump();
  }

  submit(ownerId: string, raw: unknown): { id: string } {
    const request = cryptoBacktestRequestSchema.parse(raw);
    const todayUtc = new Date(this.now()).toISOString().slice(0, 10);
    if (request.endDate > todayUtc) {
      throw httpError(400, "종료일은 오늘(UTC)을 초과할 수 없습니다.");
    }
    const strategy = latestCryptoStrategyVersion(request.strategyId);
    const id = randomUUID();
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO crypto_runs(
          id, owner_id, strategy_id, market, timeframe, request_json,
          status, created_at_ms, updated_at_ms, strategy_version
        ) VALUES(?, ?, ?, ?, ?, ?, 'COLLECTING', ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        request.strategyId,
        cryptoStoredMarketKey(request),
        request.timeframe,
        JSON.stringify(request),
        now,
        now,
        strategy.version,
      );
    this.pump();
    return { id };
  }

  /** 전략별 코인 백테스트 그룹과 건수를 반환한다(기간검증 하위 실행 제외). */
  listGroups(ownerId: string): HistoryGroup[] {
    return this.db
      .prepare(
        `SELECT strategy_id AS strategyId, count(*) AS total
         FROM crypto_runs
         WHERE owner_id=?
           AND NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id = crypto_runs.id)
         GROUP BY strategy_id ORDER BY strategy_id ASC`,
      )
      .all(ownerId) as HistoryGroup[];
  }

  /** 전략 필터·정렬 기준·페이지네이션을 적용해 실행 이력을 조회한다(기간검증 하위 실행 제외). */
  list(
    ownerId: string,
    query: Pick<HistoryQuery, "strategyId" | "sort" | "dir" | "limit" | "offset">,
    excludeIds: readonly string[] = [],
  ): { runs: CryptoRunSummary[]; total: number; deletableCount: number; selectionCount: number } {
    const dir = query.dir === "asc" ? "ASC" : "DESC";
    const orderBy = (() => {
      switch (query.sort) {
        case "periodEnd":
          return `json_extract(request_json, '$.endDate') IS NULL, json_extract(request_json, '$.endDate') ${dir}, created_at_ms DESC, id DESC`;
        case "duration":
          return `(julianday(json_extract(request_json, '$.endDate')) - julianday(json_extract(request_json, '$.startDate'))) IS NULL, (julianday(json_extract(request_json, '$.endDate')) - julianday(json_extract(request_json, '$.startDate'))) ${dir}, created_at_ms DESC, id DESC`;
        case "returnPct":
          return `json_extract(result_json, '$.totalReturn') IS NULL, json_extract(result_json, '$.totalReturn') ${dir}, created_at_ms DESC, id DESC`;
        case "createdAt":
        default:
          return `created_at_ms ${dir}, id DESC`;
      }
    })();

    const excludeTrials =
      "NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id = crypto_runs.id)";
    const where = query.strategyId
      ? `owner_id=? AND strategy_id=? AND ${excludeTrials}`
      : `owner_id=? AND ${excludeTrials}`;
    const params = query.strategyId ? [ownerId, query.strategyId] : [ownerId];

    const rows = this.db
      .prepare(
        `SELECT * FROM crypto_runs WHERE ${where}
         ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .all(...params, query.limit, query.offset) as RunRow[];
    const deletableExpr = "status NOT IN ('COLLECTING', 'QUEUED', 'RUNNING')";
    const counts = excludeIds.length
      ? (this.db
          .prepare(
            `SELECT
               count(*) AS total,
               coalesce(sum(CASE WHEN ${deletableExpr} THEN 1 ELSE 0 END), 0) AS deletableCount,
               coalesce(sum(CASE WHEN ${deletableExpr} AND id NOT IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END), 0) AS selectionCount
             FROM crypto_runs WHERE ${where}`,
          )
          .get(JSON.stringify(excludeIds), ...params) as {
          total: number;
          deletableCount: number;
          selectionCount: number;
        })
      : (this.db
          .prepare(
            `SELECT
               count(*) AS total,
               coalesce(sum(CASE WHEN ${deletableExpr} THEN 1 ELSE 0 END), 0) AS deletableCount,
               coalesce(sum(CASE WHEN ${deletableExpr} THEN 1 ELSE 0 END), 0) AS selectionCount
             FROM crypto_runs WHERE ${where}`,
          )
          .get(...params) as {
          total: number;
          deletableCount: number;
          selectionCount: number;
        });
    return {
      runs: rows.map(toSummary),
      total: counts.total,
      deletableCount: counts.deletableCount,
      selectionCount: counts.selectionCount,
    };
  }

  /** 동일 전략의 최상위(루트) 완료 코인 백테스트 중 기준 실행과 유사도가 높은 상위 항목을 반환한다(기간검증 하위 실행 제외). */
  findSimilar(
    ownerId: string,
    id: string,
    limit = 4,
  ): SimilarBacktestsResponse | null {
    const anchor = this.detail(ownerId, id);
    if (!anchor) return null;
    const rows = this.db
      .prepare(
        `SELECT id, request_json, created_at_ms
         FROM crypto_runs
         WHERE owner_id = ? AND strategy_id = ? AND status = 'COMPLETED' AND id != ?
           AND NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id = crypto_runs.id)
         ORDER BY created_at_ms DESC, id DESC
         LIMIT 2000`,
      )
      .all(ownerId, anchor.request.strategyId, id) as Array<{
      id: string;
      request_json: string;
      created_at_ms: number;
    }>;
    const candidates: Array<{
      id: string;
      request: CryptoBacktestRequest;
      createdAtMs: number;
    }> = [];
    for (const row of rows) {
      const parsed = cryptoBacktestRequestSchema.safeParse(
        JSON.parse(row.request_json),
      );
      if (!parsed.success) continue;
      candidates.push({
        id: row.id,
        request: parsed.data,
        createdAtMs: row.created_at_ms,
      });
    }
    return {
      anchorId: id,
      items: rankSimilarCryptoBacktests(
        { id, request: anchor.request },
        candidates,
        limit,
      ),
    };
  }

  /** 기간검증 등 내부 오케스트레이션이 지정 ID로 실행 행을 생성한다(호출자 트랜잭션 내부 호환). */
  createInternalRun(ownerId: string, raw: unknown, id: string): void {
    const request = cryptoBacktestRequestSchema.parse(raw);
    const strategy = latestCryptoStrategyVersion(request.strategyId);
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO crypto_runs(
          id, owner_id, strategy_id, market, timeframe, request_json,
          status, created_at_ms, updated_at_ms, strategy_version
        ) VALUES(?, ?, ?, ?, ?, ?, 'COLLECTING', ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        request.strategyId,
        cryptoStoredMarketKey(request),
        request.timeframe,
        JSON.stringify(request),
        now,
        now,
        strategy.version,
      );
  }

  /** 내부 실행 행이 커밋된 뒤 큐 실행 루프를 깨운다. */
  triggerPump(): void {
    this.pump();
  }

  /** 현재 워커 프로세스나 수집 작업이 아직 정리 중인 실행인지 반환한다. */
  isDraining(id: string): boolean {
    return this.activeJob?.id === id;
  }

  /** 원본 요청 전체 구간의 확정 캔들 캐시 해시(SHA-256)를 계산해 검증 데이터 일관성 확인에 쓴다. */
  async ensureDatasetHash(request: CryptoBacktestRequest, minWarmupBars = 0): Promise<string> {
    const strategy = latestCryptoStrategyVersion(request.strategyId);
    const unitMs = CRYPTO_TIMEFRAME_MS[request.timeframe];
    const startMs = Date.parse(`${request.startDate}T00:00:00.000Z`);
    const endExclusiveMs = Date.parse(`${request.endDate}T00:00:00.000Z`) + DAY_MS;
    const warmupBars = Math.max(strategy.warmupBars(request), minWarmupBars);
    const warmupFromMs = startMs - warmupBars * unitMs;
    const hashes: string[] = [];
    for (const market of cryptoRequestMarkets(request)) {
      const { sha256 } = await this.candleStore.ensureRange(
        market,
        request.timeframe,
        warmupFromMs,
        endExclusiveMs,
      );
      hashes.push(sha256);
    }
    if (request.strategyId === "crypto-btc-rs-breakout") {
      const btc = await this.candleStore.ensureRange(
        "KRW-BTC",
        request.timeframe,
        warmupFromMs,
        endExclusiveMs,
      );
      hashes.push(btc.sha256);
    }
    if (request.parameters.btcRegimeEmaDays > 0) {
      const regimeFromMs = startMs - (request.parameters.btcRegimeEmaDays + 10) * DAY_MS;
      const daily = await this.candleStore.ensureDailyRange("KRW-BTC", regimeFromMs, endExclusiveMs);
      hashes.push(daily.sha256);
    }
    return hashes.join(":");
  }

  /** 종료된 실행 설정을 그대로 복제해 새 코인 백테스트를 제출한다. */
  clone(ownerId: string, id: string): { id: string } {
    const existing = this.detail(ownerId, id);
    if (!existing) throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
    if (["COLLECTING", "QUEUED", "RUNNING"].includes(existing.status)) {
      throw httpError(409, "종료된 결과만 복제할 수 있습니다.");
    }
    return this.submit(ownerId, existing.request);
  }

  detail(ownerId: string, id: string): CryptoRunDetail | null {
    const row = this.db
      .prepare("SELECT * FROM crypto_runs WHERE owner_id=? AND id=?")
      .get(ownerId, id) as RunRow | undefined;
    if (!row) return null;
    return {
      ...toSummary(row),
      datasetHash: row.dataset_hash,
      result: row.result_json ? (JSON.parse(row.result_json) as CryptoBacktestResult) : null,
    };
  }

  cancel(ownerId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE crypto_runs SET status='CANCELLED', updated_at_ms=?
         WHERE owner_id=? AND id=? AND status IN ('COLLECTING', 'QUEUED', 'RUNNING')`,
      )
      .run(this.now(), ownerId, id);
    if (result.changes === 0) return false;
    if (this.activeJob?.id === id) {
      this.activeJob.abort.abort();
      this.activeJob.child?.kill("SIGKILL");
    }
    return true;
  }

  remove(ownerId: string, id: string): void {
    this.removeMany(ownerId, [id]);
  }

  /** 선택한 여러 종료 백테스트와 연결된 종료 기간검증·하위 실행을 단일 트랜잭션에서 원자적으로 삭제한다. */
  removeMany(ownerId: string, ids: readonly string[]): void {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    this.db.transaction(() => this.removeResolvedInTransaction(ownerId, unique)).immediate();
  }

  /** 전략의 모든 종료 최상위 코인 백테스트(제외 ID 제외)와 연결된 종료 기간검증·하위 실행을 원자적으로 삭제한다. */
  removeAllByStrategy(ownerId: string, strategyId: string, excludeIds: readonly string[] = []): void {
    this.db
      .transaction(() => {
        const rows = excludeIds.length
          ? (this.db
              .prepare(
                `SELECT id FROM crypto_runs
                 WHERE owner_id=? AND strategy_id=?
                   AND status NOT IN ('COLLECTING', 'QUEUED', 'RUNNING')
                   AND NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id = crypto_runs.id)
                   AND id NOT IN (SELECT value FROM json_each(?))`,
              )
              .all(ownerId, strategyId, JSON.stringify(excludeIds)) as { id: string }[])
          : (this.db
              .prepare(
                `SELECT id FROM crypto_runs
                 WHERE owner_id=? AND strategy_id=?
                   AND status NOT IN ('COLLECTING', 'QUEUED', 'RUNNING')
                   AND NOT EXISTS (SELECT 1 FROM crypto_validation_trials t WHERE t.run_id = crypto_runs.id)`,
              )
              .all(ownerId, strategyId) as { id: string }[]);
        if (rows.length === 0) return;
        this.removeResolvedInTransaction(
          ownerId,
          rows.map((row) => row.id),
        );
      })
      .immediate();
  }

  private removeResolvedInTransaction(ownerId: string, unique: readonly string[]): void {
    const lookupRun = this.db.prepare("SELECT status FROM crypto_runs WHERE owner_id=? AND id=?");
    const lookupParentTrial = this.db.prepare(
      "SELECT validation_id AS validationId FROM crypto_validation_trials WHERE run_id=? LIMIT 1",
    );
    const lookupValidations = this.db.prepare(
      "SELECT id, status FROM crypto_validations WHERE owner_id=? AND source_job_id=?",
    );
    const lookupTrialRuns = this.db.prepare(
      "SELECT run_id AS runId FROM crypto_validation_trials WHERE validation_id=? AND run_id IS NOT NULL",
    );

    const validationIds = new Set<string>();
    const runIdsToDelete = new Set<string>();

    const collectRun = (runId: string, allowTrial: boolean): void => {
      if (runIdsToDelete.has(runId)) return;
      const row = lookupRun.get(ownerId, runId) as { status: CryptoRunStatus } | undefined;
      if (!row) throw httpError(404, "코인 백테스트를 찾을 수 없습니다.");
      if (["COLLECTING", "QUEUED", "RUNNING"].includes(row.status) || this.isDraining(runId)) {
        throw httpError(409, "실행 중인 백테스트는 삭제할 수 없습니다. 먼저 취소하세요.");
      }
      if (!allowTrial && lookupParentTrial.get(runId)) {
        throw httpError(
          409,
          "기간검증에 속한 하위 결과는 개별 삭제할 수 없습니다. 검증 실험을 삭제하세요.",
        );
      }
      runIdsToDelete.add(runId);
      const childValidations = lookupValidations.all(ownerId, runId) as {
        id: string;
        status: string;
      }[];
      for (const val of childValidations) {
        if (["ACTIVE", "CANCELLING"].includes(val.status)) {
          throw httpError(
            409,
            "진행 중인 기간검증이 있어 삭제할 수 없습니다. 먼저 검증을 취소하세요.",
          );
        }
        validationIds.add(val.id);
        const trials = lookupTrialRuns.all(val.id) as { runId: string }[];
        for (const trial of trials) {
          collectRun(trial.runId, true);
        }
      }
    };

    for (const id of unique) {
      collectRun(id, false);
    }

    const delValidation = this.db.prepare(
      "DELETE FROM crypto_validations WHERE owner_id=? AND id=?",
    );
    for (const valId of validationIds) {
      delValidation.run(ownerId, valId);
    }
    const delRun = this.db.prepare("DELETE FROM crypto_runs WHERE owner_id=? AND id=?");
    for (const runId of runIdsToDelete) {
      delRun.run(ownerId, runId);
    }
  }

  private pump(): void {
    if (this.stopped || this.loop) return;
    this.loop = this.drain().finally(() => {
      this.loop = null;
      if (
        !this.stopped &&
        this.db.prepare("SELECT 1 FROM crypto_runs WHERE status IN ('COLLECTING','QUEUED') LIMIT 1").get()
      ) {
        this.pump();
      }
    });
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      const row = this.db
        .prepare(
          `SELECT * FROM crypto_runs WHERE status IN ('COLLECTING', 'QUEUED')
           ORDER BY created_at_ms ASC, id ASC LIMIT 1`,
        )
        .get() as RunRow | undefined;
      if (!row) return;

      const abort = new AbortController();
      this.activeJob = { id: row.id, abort };

      try {
        const request = cryptoBacktestRequestSchema.parse(JSON.parse(row.request_json));
        const strategy = latestCryptoStrategyVersion(request.strategyId);
        const unitMs = CRYPTO_TIMEFRAME_MS[request.timeframe];
        const startMs = Date.parse(`${request.startDate}T00:00:00.000Z`);
        const endExclusiveMs = Date.parse(`${request.endDate}T00:00:00.000Z`) + DAY_MS;
        const warmupFromMs = startMs - strategy.warmupBars(request) * unitMs;

        const candles: CryptoCandle[] = [];
        const hashes: string[] = [];
        for (const market of cryptoRequestMarkets(request)) {
          const loaded = await this.candleStore.ensureRange(
            market,
            request.timeframe,
            warmupFromMs,
            endExclusiveMs,
            abort.signal,
          );
          if (abort.signal.aborted || this.stopped) break;
          candles.push(...loaded.candles);
          hashes.push(loaded.sha256);
        }
        if (abort.signal.aborted || this.stopped) continue;

        let btcCandles: CryptoCandle[] | undefined;
        let btcDailyCandles: CryptoCandle[] | undefined;
        if (request.strategyId === "crypto-btc-rs-breakout") {
          const btc = await this.candleStore.ensureRange(
            "KRW-BTC",
            request.timeframe,
            warmupFromMs,
            endExclusiveMs,
            abort.signal,
          );
          if (abort.signal.aborted || this.stopped) continue;
          btcCandles = btc.candles;
          hashes.push(btc.sha256);
        }
        if (request.parameters.btcRegimeEmaDays > 0) {
          const regimeFromMs = startMs - (request.parameters.btcRegimeEmaDays + 10) * DAY_MS;
          const daily = await this.candleStore.ensureDailyRange(
            "KRW-BTC",
            regimeFromMs,
            endExclusiveMs,
            abort.signal,
          );
          if (abort.signal.aborted || this.stopped) continue;
          btcDailyCandles = daily.candles;
          hashes.push(daily.sha256);
        }
        const combinedHash = hashes.join(":");

        const updated = this.db
          .prepare(
            `UPDATE crypto_runs SET status='RUNNING', dataset_hash=?, updated_at_ms=?
             WHERE id=? AND status IN ('COLLECTING', 'QUEUED')`,
          )
          .run(combinedHash, this.now(), row.id);
        if (updated.changes === 0) continue;

        const result = this.inlineExecute
          ? strategy.runBacktest(request, candles, { btcDailyCandles, btcCandles })
          : await this.executeInChild(request, candles, abort.signal, btcDailyCandles, btcCandles);
        if (abort.signal.aborted || this.stopped) continue;

        const validated = cryptoBacktestResultSchema.parse(result);
        const saved = this.db
          .prepare(
            `UPDATE crypto_runs SET status='COMPLETED', result_json=?, error=NULL, updated_at_ms=?
             WHERE id=? AND status='RUNNING'`,
          )
          .run(JSON.stringify(validated), this.now(), row.id);
        if (saved.changes > 0) {
          this.notifyTerminal(row.owner_id, row.id);
        }
      } catch (error) {
        if (abort.signal.aborted || this.stopped) continue;
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
        this.logger?.warn({ module: "crypto", runId: row.id, err: error }, "코인 백테스트 실행 실패");
        const failed = this.db
          .prepare(
            `UPDATE crypto_runs SET status='FAILED', error=?, updated_at_ms=?
             WHERE id=? AND status IN ('COLLECTING', 'QUEUED', 'RUNNING')`,
          )
          .run(message, this.now(), row.id);
        if (failed.changes > 0) {
          this.notifyTerminal(row.owner_id, row.id);
        }
      } finally {
        this.activeJob = null;
      }
    }
  }

  private notifyTerminal(ownerId: string, id: string): void {
    if (!this.onTerminal) return;
    // 기간검증 하위 실행은 개별 알림을 보내지 않고 검증 실험 완료 시 1회 알린다.
    if (this.db.prepare("SELECT 1 FROM crypto_validation_trials WHERE run_id=? LIMIT 1").get(id)) {
      return;
    }
    const row = this.db
      .prepare("SELECT * FROM crypto_runs WHERE owner_id=? AND id=?")
      .get(ownerId, id) as RunRow | undefined;
    if (!row) return;
    try {
      this.onTerminal(toSummary(row));
    } catch (error) {
      this.logger?.warn({ module: "crypto", runId: id, err: error }, "코인 백테스트 종료 알림 실패");
    }
  }

  private executeInChild(
    request: CryptoBacktestRequest,
    candles: readonly CryptoCandle[],
    signal: AbortSignal,
    btcDailyCandles?: readonly CryptoCandle[],
    btcCandles?: readonly CryptoCandle[],
  ): Promise<CryptoBacktestResult> {
    fs.mkdirSync(this.tempRoot, { recursive: true });
    const candlesPath = path.join(this.tempRoot, `crypto-candles-${randomUUID()}.json`);
    fs.writeFileSync(candlesPath, JSON.stringify(candles));
    let btcDailyCandlesPath: string | undefined;
    if (btcDailyCandles) {
      btcDailyCandlesPath = path.join(this.tempRoot, `crypto-btc-daily-${randomUUID()}.json`);
      fs.writeFileSync(btcDailyCandlesPath, JSON.stringify(btcDailyCandles));
    }
    let btcCandlesPath: string | undefined;
    if (btcCandles) {
      btcCandlesPath = path.join(this.tempRoot, `crypto-btc-tf-${randomUUID()}.json`);
      fs.writeFileSync(btcCandlesPath, JSON.stringify(btcCandles));
    }

    const ts = import.meta.url.endsWith(".ts");
    const workerUrl = new URL(`../../../workers/crypto-backtest-child.${ts ? "ts" : "js"}`, import.meta.url);

    return new Promise<CryptoBacktestResult>((resolve, reject) => {
      const child = fork(fileURLToPath(workerUrl), [], {
        execArgv: [
          "--max-old-space-size=384",
          "--max-semi-space-size=4",
          ...(ts ? ["--import", "tsx"] : []),
        ],
        env: { NODE_ENV: "production" },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      if (this.activeJob) this.activeJob.child = child;

      let settled = false;
      let reply: { status: "COMPLETED"; result: CryptoBacktestResult } | { status: "FAILED"; error: string } | null =
        null;

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        fs.rmSync(candlesPath, { force: true });
        if (btcDailyCandlesPath) fs.rmSync(btcDailyCandlesPath, { force: true });
        if (btcCandlesPath) fs.rmSync(btcCandlesPath, { force: true });
      };
      const finish = (err?: Error, value?: CryptoBacktestResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value!);
      };

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("코인 백테스트 계산 제한 시간(120초)을 초과했습니다."));
      }, WORKER_TIMEOUT_MS);

      const onAbort = () => {
        child.kill("SIGKILL");
        finish(new Error("코인 백테스트가 취소되었습니다."));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      child.on("message", (message: unknown) => {
        if (message && typeof message === "object" && "status" in message) {
          reply = message as typeof reply;
        }
      });
      child.on("error", (error) => finish(error));
      child.once("close", () => {
        if (reply?.status === "COMPLETED") {
          finish(undefined, reply.result);
        } else if (reply?.status === "FAILED") {
          finish(new Error(reply.error));
        } else {
          finish(new Error("코인 백테스트 워커가 결과를 반환하기 전에 종료되었습니다."));
        }
      });
      child.send({ request, candlesPath, btcDailyCandlesPath, btcCandlesPath }, (error) => {
        if (error) {
          child.kill("SIGKILL");
          finish(error);
        }
      });
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.activeJob?.abort.abort();
    this.activeJob?.child?.kill("SIGKILL");
    await this.loop;
  }

  /** 알림 문구 생성용 전략 표시명 헬퍼. */
  static strategyTitle(run: CryptoRunSummary): string {
    return `${getCryptoStrategy(run.request.strategyId).name} · ${run.request.market} (${run.request.timeframe})`;
  }
}
