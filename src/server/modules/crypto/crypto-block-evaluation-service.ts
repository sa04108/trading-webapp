import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { Logger } from "pino";
import {
  CRYPTO_TIMEFRAME_MS,
  cryptoBacktestRequestSchema,
  cryptoBlockEvaluationRequestSchema,
  cryptoBlockEvaluationResultSchema,
  splitCryptoDateBlocks,
  type CryptoBlockEvaluationDetail,
  type CryptoBlockEvaluationRequest,
  type CryptoBlockEvaluationResult,
  type CryptoBlockEvaluationStatus,
  type CryptoBlockEvaluationSummary,
  type CryptoBlockItem,
  type CryptoCandle,
} from "../../../shared/crypto.js";
import { latestCryptoStrategyVersion } from "../../../runtime/modules/crypto/domain/strategy-versions.js";
import type { CryptoCandleStore } from "./crypto-candle-store.js";

const DAY_MS = 86_400_000;

interface BlockEvalRow {
  id: string;
  owner_id: string;
  strategy_id: string;
  market: string;
  timeframe: string;
  start_date: string;
  end_date: string;
  block_days: number;
  request_json: string;
  strategy_version: string;
  status: CryptoBlockEvaluationStatus;
  completed_blocks: number;
  total_blocks: number;
  result_json: string | null;
  error: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface CryptoBlockEvaluationServiceOptions {
  db: Database.Database;
  candleStore: CryptoCandleStore;
  logger?: Logger;
  now?: () => number;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function toSummary(row: BlockEvalRow): CryptoBlockEvaluationSummary {
  const request = cryptoBlockEvaluationRequestSchema.parse(JSON.parse(row.request_json));
  let summary: CryptoBlockEvaluationSummary["summary"] = null;
  if (row.result_json) {
    try {
      const parsed = JSON.parse(row.result_json) as CryptoBlockEvaluationResult;
      summary = {
        blockCount: parsed.blockCount,
        avgReturn: parsed.avgReturn,
        stdDevReturn: parsed.stdDevReturn,
        positiveBlocks: parsed.positiveBlocks,
        worstDrawdown: parsed.worstDrawdown,
        avgTrades: parsed.avgTrades,
        avgGrossReturn: parsed.avgGrossReturn,
        avgDoubleSlippageReturn: parsed.avgDoubleSlippageReturn,
      };
    } catch {
      summary = null;
    }
  }
  return {
    id: row.id,
    request,
    strategyVersion: row.strategy_version,
    status: row.status,
    completedBlocks: row.completed_blocks,
    totalBlocks: row.total_blocks,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    error: row.error,
    summary,
  };
}

function toDetail(row: BlockEvalRow): CryptoBlockEvaluationDetail {
  return {
    ...toSummary(row),
    result: row.result_json ? (JSON.parse(row.result_json) as CryptoBlockEvaluationResult) : null,
  };
}

function sampleStdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(Math.max(0, variance));
}

/**
 * 장기간을 N일 블록(기본 180일)으로 분할해 각 블록별 Net·Gross·슬리피지 2배 성과와
 * 기간 편차(SD)·플러스 블록 수·최악 MDD를 계산하는 서비스.
 */
export class CryptoBlockEvaluationService {
  private readonly db: Database.Database;
  private readonly candleStore: CryptoCandleStore;
  private readonly logger?: Logger;
  private readonly now: () => number;

  private stopped = false;
  private loop: Promise<void> | null = null;
  private active: { id: string; abort: AbortController } | null = null;

  constructor(options: CryptoBlockEvaluationServiceOptions) {
    this.db = options.db;
    this.candleStore = options.candleStore;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  /** 서버 재시작 시 미완료 RUNNING 상태를 QUEUED로 복구해 이어서 실행한다. */
  start(): void {
    this.stopped = false;
    this.db
      .prepare(
        `UPDATE crypto_block_evaluations
         SET status='QUEUED', completed_blocks=0, updated_at_ms=?
         WHERE status='RUNNING'`,
      )
      .run(this.now());
    this.pump();
  }

  submit(ownerId: string, raw: unknown): { id: string } {
    const request = cryptoBlockEvaluationRequestSchema.parse(raw);
    const todayUtc = new Date(this.now()).toISOString().slice(0, 10);
    if (request.endDate > todayUtc) {
      throw httpError(400, "종료일은 오늘(UTC)을 초과할 수 없습니다.");
    }
    const blocks = splitCryptoDateBlocks(request.startDate, request.endDate, request.blockDays);
    if (blocks.length === 0) {
      throw httpError(400, "분할할 평가 구간이 없습니다.");
    }
    const strategy = latestCryptoStrategyVersion(request.strategyId);
    const id = randomUUID();
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO crypto_block_evaluations(
          id, owner_id, strategy_id, market, timeframe, start_date, end_date, block_days,
          request_json, strategy_version, status, completed_blocks, total_blocks,
          created_at_ms, updated_at_ms
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        request.strategyId,
        request.market,
        request.timeframe,
        request.startDate,
        request.endDate,
        request.blockDays,
        JSON.stringify(request),
        strategy.version,
        blocks.length,
        now,
        now,
      );

    this.pump();
    return { id };
  }

  list(ownerId: string, limit = 20): CryptoBlockEvaluationSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM crypto_block_evaluations
         WHERE owner_id=?
         ORDER BY created_at_ms DESC, id DESC
         LIMIT ?`,
      )
      .all(ownerId, limit) as BlockEvalRow[];
    return rows.map(toSummary);
  }

  get(ownerId: string, id: string): CryptoBlockEvaluationDetail | null {
    const row = this.db
      .prepare("SELECT * FROM crypto_block_evaluations WHERE owner_id=? AND id=?")
      .get(ownerId, id) as BlockEvalRow | undefined;
    return row ? toDetail(row) : null;
  }

  cancel(ownerId: string, id: string): CryptoBlockEvaluationDetail {
    const row = this.db
      .prepare("SELECT * FROM crypto_block_evaluations WHERE owner_id=? AND id=?")
      .get(ownerId, id) as BlockEvalRow | undefined;
    if (!row) throw httpError(404, "코인 다중 블록 평가를 찾을 수 없습니다.");
    if (row.status === "QUEUED" || row.status === "RUNNING") {
      this.db
        .prepare(
          `UPDATE crypto_block_evaluations
           SET status='CANCELLED', error='사용자가 취소했습니다.', updated_at_ms=?
           WHERE owner_id=? AND id=? AND status IN ('QUEUED', 'RUNNING')`,
        )
        .run(this.now(), ownerId, id);
      if (this.active?.id === id) {
        this.active.abort.abort();
      }
    }
    return this.get(ownerId, id)!;
  }

  delete(ownerId: string, id: string): void {
    const row = this.db
      .prepare("SELECT status FROM crypto_block_evaluations WHERE owner_id=? AND id=?")
      .get(ownerId, id) as { status: CryptoBlockEvaluationStatus } | undefined;
    if (!row) throw httpError(404, "코인 다중 블록 평가를 찾을 수 없습니다.");
    if (row.status === "QUEUED" || row.status === "RUNNING" || this.active?.id === id) {
      throw httpError(409, "실행 중인 블록 평가는 삭제할 수 없습니다. 먼저 취소하세요.");
    }
    this.db.prepare("DELETE FROM crypto_block_evaluations WHERE owner_id=? AND id=?").run(ownerId, id);
  }

  private pump(): void {
    if (this.stopped || this.loop) return;
    this.loop = this.drain().finally(() => {
      this.loop = null;
      if (
        !this.stopped &&
        this.db.prepare("SELECT 1 FROM crypto_block_evaluations WHERE status='QUEUED' LIMIT 1").get()
      ) {
        this.pump();
      }
    });
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      const row = this.db
        .prepare(
          `SELECT * FROM crypto_block_evaluations
           WHERE status='QUEUED'
           ORDER BY created_at_ms ASC, id ASC LIMIT 1`,
        )
        .get() as BlockEvalRow | undefined;
      if (!row) return;

      const abort = new AbortController();
      this.active = { id: row.id, abort };

      try {
        const started = this.db
          .prepare(
            `UPDATE crypto_block_evaluations SET status='RUNNING', updated_at_ms=?
             WHERE id=? AND status='QUEUED'`,
          )
          .run(this.now(), row.id);
        if (started.changes === 0) continue;

        const request: CryptoBlockEvaluationRequest = cryptoBlockEvaluationRequestSchema.parse(
          JSON.parse(row.request_json),
        );
        const strategy = latestCryptoStrategyVersion(request.strategyId);
        const blocks = splitCryptoDateBlocks(request.startDate, request.endDate, request.blockDays);
        const unitMs = CRYPTO_TIMEFRAME_MS[request.timeframe];
        const firstStartMs = Date.parse(`${blocks[0]!.startDate}T00:00:00.000Z`);
        const lastEndExclusiveMs = Date.parse(`${blocks.at(-1)!.endDate}T00:00:00.000Z`) + DAY_MS;

        let btcDailyCandles: CryptoCandle[] | undefined;
        if (request.parameters.btcRegimeEmaDays > 0) {
          const regimeFromMs = firstStartMs - (request.parameters.btcRegimeEmaDays + 10) * DAY_MS;
          const daily = await this.candleStore.ensureDailyRange(
            "KRW-BTC",
            regimeFromMs,
            lastEndExclusiveMs,
            abort.signal,
          );
          if (abort.signal.aborted || this.stopped) continue;
          btcDailyCandles = daily.candles;
        }

        const items: CryptoBlockItem[] = [];
        let doubleSlippageBps = Math.min(
          500,
          request.execution.slippageBps > 0 ? request.execution.slippageBps * 2 : 10,
        );

        for (let i = 0; i < blocks.length; i++) {
          if (abort.signal.aborted || this.stopped) break;
          const block = blocks[i]!;
          const blockRequest = cryptoBacktestRequestSchema.parse({
            mode: request.mode,
            strategyId: request.strategyId,
            market: request.market,
            timeframe: request.timeframe,
            startDate: block.startDate,
            endDate: block.endDate,
            initialCash: request.initialCash,
            parameters: request.parameters,
            execution: request.execution,
          });
          const blockStartMs = Date.parse(`${block.startDate}T00:00:00.000Z`);
          const blockEndExclusiveMs = Date.parse(`${block.endDate}T00:00:00.000Z`) + DAY_MS;
          const warmupFromMs = blockStartMs - strategy.warmupBars(blockRequest) * unitMs;

          const { candles } = await this.candleStore.ensureRange(
            request.market,
            request.timeframe,
            warmupFromMs,
            blockEndExclusiveMs,
            abort.signal,
          );
          if (abort.signal.aborted || this.stopped) break;

          let btcCandles: CryptoCandle[] | undefined;
          if (blockRequest.strategyId === "crypto-btc-rs-breakout") {
            const btc = await this.candleStore.ensureRange(
              "KRW-BTC",
              request.timeframe,
              warmupFromMs,
              blockEndExclusiveMs,
              abort.signal,
            );
            if (abort.signal.aborted || this.stopped) break;
            btcCandles = btc.candles;
          }

          const runResult = strategy.runBacktest(blockRequest, candles, {
            btcDailyCandles,
            btcCandles,
            includeCostSensitivity: true,
          });
          const sensitivity = runResult.costSensitivity;
          if (sensitivity) {
            doubleSlippageBps = sensitivity.doubleSlippage.slippageBps;
          }

          items.push({
            index: block.index,
            startDate: block.startDate,
            endDate: block.endDate,
            days: block.days,
            totalReturn: runResult.totalReturn,
            grossReturn: sensitivity ? sensitivity.gross.totalReturn : runResult.totalReturn,
            doubleSlippageReturn: sensitivity
              ? sensitivity.doubleSlippage.totalReturn
              : runResult.totalReturn,
            maxDrawdown: runResult.maxDrawdown,
            sharpe: runResult.sharpe ?? null,
            completedTrades: runResult.completedTrades,
            winRate: runResult.winRate,
            totalFees: runResult.totalFees,
            processedBars: runResult.processedBars,
            evaluatedDays: runResult.evaluatedDays ?? block.days,
          });

          this.db
            .prepare(
              `UPDATE crypto_block_evaluations
               SET completed_blocks=?, updated_at_ms=?
               WHERE id=? AND status='RUNNING'`,
            )
            .run(i + 1, this.now(), row.id);
        }

        if (abort.signal.aborted || this.stopped) continue;

        const returns = items.map((item) => item.totalReturn);
        const avgReturn = returns.reduce((sum, v) => sum + v, 0) / items.length;
        const avgGrossReturn =
          items.reduce((sum, item) => sum + item.grossReturn, 0) / items.length;
        const avgDoubleSlippageReturn =
          items.reduce((sum, item) => sum + item.doubleSlippageReturn, 0) / items.length;
        const avgTrades =
          items.reduce((sum, item) => sum + item.completedTrades, 0) / items.length;
        const positiveBlocks = items.filter((item) => item.totalReturn > 0).length;
        const worstDrawdown = items.reduce((max, item) => Math.max(max, item.maxDrawdown), 0);

        const validated = cryptoBlockEvaluationResultSchema.parse({
          blocks: items,
          blockCount: items.length,
          avgReturn,
          stdDevReturn: sampleStdDev(returns),
          positiveBlocks,
          worstDrawdown,
          avgTrades,
          avgGrossReturn,
          avgDoubleSlippageReturn,
          doubleSlippageBps,
        });

        this.db
          .prepare(
            `UPDATE crypto_block_evaluations
             SET status='COMPLETED', completed_blocks=?, result_json=?, error=NULL, updated_at_ms=?
             WHERE id=? AND status='RUNNING'`,
          )
          .run(items.length, JSON.stringify(validated), this.now(), row.id);
      } catch (error) {
        if (abort.signal.aborted || this.stopped) continue;
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
        this.logger?.warn({ module: "crypto", evaluationId: row.id, err: error }, "코인 블록 평가 실패");
        this.db
          .prepare(
            `UPDATE crypto_block_evaluations
             SET status='FAILED', error=?, updated_at_ms=?
             WHERE id=? AND status IN ('QUEUED', 'RUNNING')`,
          )
          .run(message, this.now(), row.id);
      } finally {
        this.active = null;
      }
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.active?.abort.abort();
    await this.loop;
  }
}
