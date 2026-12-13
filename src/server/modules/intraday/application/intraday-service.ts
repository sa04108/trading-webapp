import { intradayRunRequestSchema } from "../../../../shared/schemas/intraday-strategies.js";
import { createHash, randomUUID } from "node:crypto";
import { readRiskFreeRateHistory } from "../../../../runtime/modules/market-data/infrastructure/sqlite-risk-free-rate-store.js";
import { CORPORATE_ACTION_FIELD } from "../../../../runtime/modules/facts/domain/fact.js";
import { PitFactView } from "../../../../runtime/modules/facts/domain/pit-fact-view.js";
import { facts as factRows } from "../../../../runtime/shared/db/schema.js";
import type { IntradayCorporateAction } from "../../../../runtime/modules/intraday/domain/session-engine.js";
import { readRuntimeVersions } from "../../../../runtime/shared/runtime-versions.js";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import {
  historyQuerySchema,
  type HistoryGroup,
  type HistoryQuery,
} from "../../../../shared/schemas/backtest-history.js";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import {
  intradayCollections,
  intradayRuns,
  historyStrategyId,
  historyMetrics,
} from "../../../shared/db/intraday-schema.js";
import {
  MINUTE_MS,
  intradayCollectSchema,
  intradayDate,
  intradayPeriodMs,
  intradayRequestSchema,
  intradaySymbolSchema,
  isLegacyIntradayStrategyId,
  type IntradayBar,
  type IntradayChart,
  type IntradayCollection,
  type IntradayDataOverview,
  type IntradayPeriod,
  type IntradayRequest,
  type IntradayResult,
  type IntradayRun,
  type IntradayRunSummary,
  type IntradaySymbolData,
  type IntradayChartTimeframe,
} from "../../../../shared/schemas/intraday.js";
import {
  intradayGaps,
  requiredIntradayWarmupDays,
  type IntradayEngineInput,
} from "../../../../runtime/modules/intraday/domain/engine.js";
import { intradayValidations, intradayValidationTrials } from "../../../shared/db/intraday-validation-schema.js";
import { aggregateChartBars } from "./chart-bars.js";
import { BoundedIntradayCache } from "./intraday-cache.js";
import { BacktestDeletionError, BacktestDeletionService } from "../../backtest/application/backtest-deletion-service.js";

export class IntradayError extends Error {
  constructor(
    message: string,
    readonly statusCode = 409,
  ) {
    super(message);
  }
}
export interface IntradayStore {
  list(): Promise<IntradaySymbolData[]>;
  read(
    symbol: string,
    fromMs: number,
    toMs: number,
  ): Promise<{ bars: IntradayBar[]; revision: string }>;
  merge(
    symbol: string,
    bars: IntradayBar[],
    nowMs: number,
  ): Promise<IntradaySymbolData>;
  mergeMissing?(symbol: string, bars: IntradayBar[], nowMs: number): Promise<IntradaySymbolData>;
  prune(nowMs: number): Promise<void>;
}
export interface IntradaySource {
  fetch(
    symbol: string,
    fromMs: number,
    toMs: number,
    options?: {
      signal?: AbortSignal;
      onProgress?: (p: {
        pages: number;
        fetchedBars: number;
        oldestEndMs: number | null;
      }) => void;
    },
  ): Promise<IntradayBar[]>;
}
export type IntradayTerminalEvent = {
  id: string;
  ownerId: string;
  symbol: string;
  period: IntradayPeriod;
  status: "COMPLETED" | "FAILED";
  error: string | null;
} & (
  | { kind: "collection" }
  | { kind: "run"; strategyId: string; returnPct: number | null }
);
interface Options {
  db: AppDatabase;
  store: IntradayStore;
  source: IntradaySource | null;
  now?: () => number;
  calendar: { classify(date: string, market: "KOSPI"): { state: string } };
  execute: (
    input: IntradayEngineInput,
    signal: AbortSignal,
  ) => Promise<IntradayResult>;
  validateSymbol?: (
    symbol: string,
    signal?: AbortSignal,
  ) => Promise<{ listDate: string; isinCode: string }>;
  search: (query: string) => Promise<{ symbol: string; name: string }[]>;
  onRecoveryFailure?: (terminalNotificationExpected: boolean) => void;
  onTerminal?: (event: IntradayTerminalEvent) => void;
}
type CollectionRow = typeof intradayCollections.$inferSelect;
type RunRow = Omit<typeof intradayRuns.$inferSelect, "resultJson"> & {
  resultJson?: string | null;
};
const ACTIVE = ["QUEUED", "PREPARING", "RUNNING"];

/** 양의 크기로 저장된 과거 낙폭도 현재의 음수 표기로 조회한다. */
function normalizeDrawdown(value: number): number {
  return value > 0 ? -value : value;
}

const runColumns = {
  id: intradayRuns.id,
  ownerId: intradayRuns.ownerId,
  requestJson: intradayRuns.requestJson,
  status: intradayRuns.status,
  error: intradayRuns.error,
  createdAtMs: intradayRuns.createdAtMs,
  updatedAtMs: intradayRuns.updatedAtMs,
};

export class IntradayService {
  private readonly now: () => number;
  private readonly chartCache = new BoundedIntradayCache<{ bars: IntradayBar[]; gaps: ReturnType<typeof intradayGaps> }>(200_000, 64);
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelled = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly recoveredCollections = new Map<string, string>();
  private recovered = false;
  private readonly tasks = new Set<Promise<void>>();
  private collectionQueue: Promise<void> = Promise.resolve();
  private readonly paperRequests = new Map<string, Promise<IntradayBar[]>>();
  private readonly paperControllers = new Set<AbortController>();
  private runQueue: Promise<void> = Promise.resolve();
  private closing = false;
  private pruneTask: Promise<void> | null = null;
  private lastPrunedAt = -Infinity;
  private readonly timer: NodeJS.Timeout;
  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.timer = setInterval(() => {
      void this.prune().catch(() => {});
    }, 3_600_000);
    this.timer.unref();
  }
  private isValidationRun(id: string): boolean {
    return !!this.options.db.select({ id: intradayValidationTrials.id }).from(intradayValidationTrials).where(eq(intradayValidationTrials.runId, id)).get();
  }
  /** 저장된 종료 상태만 전달하며 알림 오류는 작업 결과에 영향을 주지 않는다. */
  private notifyTerminal(kind: "collection" | "run", id: string): void {
    if (!this.options.onTerminal) return;
    try {
      const safeObject = (json: string | null): Record<string, unknown> => {
        try {
          const value: unknown = JSON.parse(json ?? "null");
          return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
        } catch { return {}; }
      };
      const safePeriod = (value: unknown): IntradayPeriod => {
        const period = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
        return { from: typeof period.from === "string" ? period.from : "기간 정보 없음", to: typeof period.to === "string" ? period.to : "기간 정보 없음" };
      };
      if (kind === "collection") {
        const row = this.options.db.select().from(intradayCollections).where(eq(intradayCollections.id, id)).get();
        if (!row || row.parentRunId !== null || (row.status !== "COMPLETED" && row.status !== "FAILED")) return;
        this.options.onTerminal({ kind, id, ownerId: row.ownerId, symbol: row.symbol,
          period: safePeriod(safeObject(row.periodJson)), status: row.status, error: row.error });
      } else {
        const row = this.options.db.select().from(intradayRuns).where(eq(intradayRuns.id, id)).get();
        if (!row || (row.status !== "COMPLETED" && row.status !== "FAILED")) return;
        if (this.isValidationRun(id)) return;
        const request = safeObject(row.requestJson);
        const metrics = safeObject(JSON.stringify(safeObject(row.resultJson).metrics ?? null));
        this.options.onTerminal({ kind, id, ownerId: row.ownerId,
          symbol: typeof request.symbol === "string" ? request.symbol : "알 수 없는 종목",
          strategyId: typeof request.strategyId === "string" ? request.strategyId : "알 수 없는 전략",
          period: safePeriod(request.period), status: row.status, error: row.error,
          returnPct: typeof metrics.returnPct === "number" && Number.isFinite(metrics.returnPct) ? metrics.returnPct : null });
      }
    } catch { /* 알림 실패가 종료 상태를 바꾸지 않는다. */ }
  }
  /** 서버 부팅에서만 호출한다. 생성자를 공유하는 CLI가 작업을 실행하지 않게 한다. */
  recover(): void {
    if (this.recovered || this.closing) return;
    this.recovered = true;
    const runs = this.options.db.select(runColumns).from(intradayRuns)
      .where(inArray(intradayRuns.status, ACTIVE)).orderBy(asc(intradayRuns.createdAtMs)).all();
    const parents = new Map(runs.map((run) => [run.id, run.ownerId]));
    const collections = this.options.db.select().from(intradayCollections)
      .where(inArray(intradayCollections.status, ACTIVE)).orderBy(asc(intradayCollections.createdAtMs)).all();
    for (const row of collections) {
      try {
        const request = intradayCollectSchema.parse({ symbol: row.symbol, period: JSON.parse(row.periodJson) });
        this.bounds(request.period);
        if (row.parentRunId !== null && parents.get(row.parentRunId) !== row.ownerId)
          throw new IntradayError("연결된 백테스트가 종료되었거나 없어 수집을 재개할 수 없습니다.");
        this.options.db.update(intradayCollections).set({ status: "QUEUED", error: null,
          pages: 0, fetchedBars: 0, oldestEndMs: null, updatedAtMs: this.now() })
          .where(eq(intradayCollections.id, row.id)).run();
        this.recovering.add(row.id);
        if (row.parentRunId !== null) this.recoveredCollections.set(row.parentRunId, row.id);
        this.enqueueCollection(row.id, request.symbol, request.period);
      } catch (error) {
        this.options.db.update(intradayCollections).set({ status: "FAILED", updatedAtMs: this.now(),
          error: error instanceof Error ? error.message : "저장된 수집 요청을 복구할 수 없습니다." })
          .where(eq(intradayCollections.id, row.id)).run();
        this.notifyTerminal("collection", row.id);
        this.options.onRecoveryFailure?.(row.parentRunId === null || parents.get(row.parentRunId) === row.ownerId);
      }
    }
    for (const row of runs) {
      try {
        const request = intradayRequestSchema.parse(JSON.parse(row.requestJson));
        if (
          isLegacyIntradayStrategyId(request.strategyId) ||
          !intradayRunRequestSchema.safeParse(request).success
        )
          throw new IntradayError("분봉 전략이 4.0.0(신규 6전략)으로 개편되어 이전 미완료 작업을 재개할 수 없습니다. 신규 전략으로 새 실행을 시작해 주세요.");
        this.bounds(request.period, true);
        this.options.db.update(intradayRuns).set({ status: "QUEUED", error: null, updatedAtMs: this.now() })
          .where(eq(intradayRuns.id, row.id)).run();
        this.recovering.add(row.id);
        this.enqueueRun(row.ownerId, row.id, request);
      } catch (error) {
        const childId = this.recoveredCollections.get(row.id);
        if (childId) this.cancelCollection(row.ownerId, childId);
        this.recoveredCollections.delete(row.id);
        this.options.db.update(intradayRuns).set({ status: "FAILED", updatedAtMs: this.now(),
          error: error instanceof Error ? error.message : "저장된 백테스트 요청을 복구할 수 없습니다." })
          .where(eq(intradayRuns.id, row.id)).run();
        this.notifyTerminal("run", row.id);
        if (!this.isValidationRun(row.id)) this.options.onRecoveryFailure?.(true);
      }
    }
  }
  private async prune(): Promise<void> {
    if (this.closing) return;
    if (this.now() - this.lastPrunedAt < 3_600_000) return;
    this.pruneTask ??= this.options.store
      .prune(this.now())
      .then(() => {
        this.lastPrunedAt = this.now();
      })
      .finally(() => {
        this.pruneTask = null;
      });
    await this.pruneTask;
  }
  private bounds(
    period: IntradayPeriod,
    backtest = false,
    nowMs = this.now(),
  ): { fromMs: number; toMs: number } {
    if (period.to > intradayDate(nowMs))
      throw new IntradayError(
        "분봉 종료일은 KST 기준 오늘까지 지정하세요.",
        400,
      );
    if (backtest && period.to >= intradayDate(nowMs))
      throw new IntradayError(
        "백테스트 종료일은 KST 기준 어제까지 지정하세요.",
        400,
      );
    return intradayPeriodMs(period);
  }
  private tradingDates(period: IntradayPeriod): string[] {
    const dates: string[] = [];
    for (
      let ts = Date.parse(`${period.from}T00:00:00Z`);
      ts <= Date.parse(`${period.to}T00:00:00Z`);
      ts += 86_400_000
    ) {
      const date = new Date(ts).toISOString().slice(0, 10),
        state = this.options.calendar.classify(date, "KOSPI").state;
      if (state === "UNKNOWN")
        throw new IntradayError(
          `${date} 공식 거래일 달력을 확인할 수 없습니다.`,
        );
      if (state === "OPEN") dates.push(date);
    }
    return dates;
  }
  private collection(row: CollectionRow): IntradayCollection {
    let period: IntradayPeriod = { from: "", to: "" };
    try {
      const saved = intradayCollectSchema.safeParse({ symbol: row.symbol, period: JSON.parse(row.periodJson) });
      if (saved.success) period = saved.data.period;
    } catch { /* 손상된 요청도 실패 상태와 복구 사유는 조회할 수 있어야 한다. */ }
    return {
      id: row.id,
      symbol: row.symbol,
      period,
      status: row.status as IntradayCollection["status"],
      fetchedBars: row.fetchedBars,
      pages: row.pages,
      oldestEndMs: row.oldestEndMs,
      error: row.error,
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
    };
  }
  private run(row: RunRow): IntradayRun {
    const result = row.resultJson
      ? JSON.parse(row.resultJson) as IntradayResult
      : undefined;
    if (result) {
      result.metrics.maxDrawdownPct = normalizeDrawdown(result.metrics.maxDrawdownPct);
      result.metrics.dailyMaxDrawdownPct = normalizeDrawdown(result.metrics.dailyMaxDrawdownPct);
    }
    return {
      id: row.id,
      request: JSON.parse(row.requestJson) as IntradayRequest,
      status: row.status as IntradayRun["status"],
      error: row.error,
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.updatedAtMs,
      ...(result ? { result } : {}),
    };
  }
  private track(task: Promise<void>): void {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
  }
  private checkCapacity(internal = false): void {
    if (this.closing) throw new IntradayError("서버를 종료하는 중입니다.");
    if (
      !internal &&
      [...this.controllers.values()].filter((c) => !c.signal.aborted).length >=
        20
    )
      throw new IntradayError(
        "대기 중인 분봉 작업이 많습니다. 완료 후 다시 시도하세요.",
        429,
      );
  }
  async overview(ownerId: string): Promise<IntradayDataOverview> {
    await this.prune();
    return {
      configured: this.options.source !== null,
      retentionDays: null,
      quoteScope: "TOSS_UNSPECIFIED",
      symbols: await this.options.store.list(),
      collections: this.options.db
        .select()
        .from(intradayCollections)
        .where(eq(intradayCollections.ownerId, ownerId))
        .orderBy(desc(intradayCollections.createdAtMs))
        .limit(100)
        .all()
        .map((row) => this.collection(row)),
    };
  }
  get paperDataConfigured(): boolean {
    return this.options.source !== null;
  }
  paperTradingDate(date: string): boolean {
    return this.tradingDates({ from: date, to: date }).length === 1;
  }
  /** 외부 API 호출 없이 이미 저장된 1분봉만 읽어 모의투자 초기 프로파일·장중 상태 워밍업에 사용한다. */
  async storedPaperBars(symbol: string, fromMs: number, throughMs: number): Promise<IntradayBar[]> {
    intradaySymbolSchema.parse(symbol);
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(throughMs) || fromMs > throughMs) return [];
    const stored = await this.options.store.read(symbol, fromMs, throughMs);
    return stored.bars.sort((a, b) => a.endMs - b.endMs);
  }
  async paperBars(symbol: string, fromMs: number, throughMs: number): Promise<IntradayBar[]> {
    this.checkCapacity(true);
    intradaySymbolSchema.parse(symbol);
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(throughMs) || fromMs > throughMs || intradayDate(fromMs) !== intradayDate(throughMs))
      throw new IntradayError("모의투자 분봉 조회 범위가 올바르지 않습니다.", 400);
    const date = intradayDate(fromMs);
    if (!this.paperTradingDate(date)) return [];
    const start = Math.max(fromMs, Date.parse(`${date}T09:01:00+09:00`));
    const end = Math.min(throughMs, Date.parse(`${date}T15:20:00+09:00`), this.now() - MINUTE_MS);
    if (start > end) return [];
    const key = JSON.stringify([symbol, start, end]);
    const existing = this.paperRequests.get(key);
    if (existing) return existing.then((bars) => bars.map((bar) => ({ ...bar })));
    const controller = new AbortController();
    this.paperControllers.add(controller);
    const task = (async () => {
      controller.signal.throwIfAborted();
      const stored = await this.options.store.read(symbol, start, end);
      controller.signal.throwIfAborted();
      const present = new Set(stored.bars.map((bar) => bar.endMs));
      const missing: number[] = [];
      for (let at = Math.ceil(start / MINUTE_MS) * MINUTE_MS; at <= end; at += MINUTE_MS)
        if (!present.has(at)) missing.push(at);
      if (missing.length) {
        if (!this.options.source) throw new IntradayError("서버의 토스증권 API 연결 설정을 확인하세요.");
        const instrument = await this.options.validateSymbol?.(symbol, controller.signal);
        controller.signal.throwIfAborted();
        if (instrument && date < instrument.listDate) throw new IntradayError("조회 기간은 현재 종목의 상장일 이전입니다.");
        if (!this.options.store.mergeMissing) throw new IntradayError("확정 분봉 저장 기능을 사용할 수 없습니다.");
        const fetched = await this.options.source.fetch(symbol, missing[0]!, missing.at(-1)!, { signal: controller.signal });
        controller.signal.throwIfAborted();
        const missingSet = new Set(missing);
        const additions = fetched.filter((bar) => missingSet.has(bar.endMs));
        if (additions.length) await this.options.store.mergeMissing(symbol, additions, this.now());
      }
      controller.signal.throwIfAborted();
      const result = await this.options.store.read(symbol, start, end);
      controller.signal.throwIfAborted();
      return result.bars.sort((a, b) => a.endMs - b.endMs);
    })();
    this.paperRequests.set(key, task);
    this.track(task.then(() => {}, () => {}));
    try {
      return (await task).map((bar) => ({ ...bar }));
    } finally {
      this.paperRequests.delete(key);
      this.paperControllers.delete(controller);
    }
  }
  async search(query: string): Promise<{ symbol: string; name: string }[]> {
    return this.options.search(query);
  }
  async chart(
    symbol: string,
    period: IntradayPeriod,
    timeframe: IntradayChartTimeframe,
  ): Promise<IntradayChart> {
    const nowMs = this.now();
    const { fromMs, toMs } = this.bounds(period, false, nowMs);
    const readToMs = Math.min(toMs, nowMs - MINUTE_MS);
    const data = await this.options.store.read(symbol, fromMs, readToMs);
    const key = JSON.stringify([
      symbol, data.revision, period.from, period.to,
      Math.ceil(fromMs / MINUTE_MS), Math.floor(readToMs / MINUTE_MS), timeframe,
    ]);
    let cached = this.chartCache.get(key);
    if (!cached) {
      cached = {
        bars: aggregateChartBars(data.bars, timeframe).map((bar) => ({ ...bar })),
        gaps: intradayGaps(data.bars, this.tradingDates(period)),
      };
      this.chartCache.set(key, cached, cached.bars.length + cached.gaps.length);
    }
    const bars = cached.bars.map((bar) => ({ ...bar }));
    // 당일은 아직 도착할 수 없는 미래 봉을 누락으로 세지 않는다.
    const gaps = cached.gaps
      .filter((g) => g.fromMs < nowMs - 120_000)
      .map((g) => {
        const end = Math.min(
          g.toMs,
          Math.floor((nowMs - MINUTE_MS) / MINUTE_MS) * MINUTE_MS,
        );
        return {
          ...g,
          toMs: end,
          missingMinutes: Math.max(0, (end - g.fromMs) / MINUTE_MS),
        };
      });
    return {
      symbol,
      timeframe,
      bars,
      totalBars: bars.length,
      truncated: false,
      revision: data.revision,
      gaps: gaps.slice(0, 500),
    };
  }
  collect(ownerId: string, raw: unknown, parentRunId?: string): IntradayCollection {
    this.checkCapacity(parentRunId !== undefined);
    if (!this.options.source)
      throw new IntradayError("서버의 토스증권 API 연결 설정을 확인하세요.");
    const request = intradayCollectSchema.parse(raw);
    this.bounds(request.period);
    const id = randomUUID(),
      now = this.now();
    this.options.db
      .insert(intradayCollections)
      .values({
        id,
        ownerId,
        parentRunId: parentRunId ?? null,
        symbol: request.symbol,
        periodJson: JSON.stringify(request.period),
        status: "QUEUED",
        createdAtMs: now,
        updatedAtMs: now,
      })
      .run();
    this.enqueueCollection(id, request.symbol, request.period);
    return this.getCollection(ownerId, id);
  }
  private enqueueCollection(id: string, symbol: string, period: IntradayPeriod): void {
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const task = this.collectionQueue
      .then(() =>
        this.performCollection(
          id,
          symbol,
          period,
          controller.signal,
        ),
      )
      .finally(() => {
        this.controllers.delete(id);
        this.cancelled.delete(id);
        this.recovering.delete(id);
      });
    this.collectionQueue = task.catch(() => {});
    this.track(this.collectionQueue);
  }
  getCollection(ownerId: string, id: string): IntradayCollection {
    const row = this.options.db
      .select()
      .from(intradayCollections)
      .where(
        and(
          eq(intradayCollections.id, id),
          eq(intradayCollections.ownerId, ownerId),
        ),
      )
      .get();
    if (!row) throw new IntradayError("수집 작업을 찾을 수 없습니다.", 404);
    return this.collection(row);
  }
  cancelCollection(ownerId: string, id: string): IntradayCollection {
    const row = this.getCollection(ownerId, id);
    if (ACTIVE.includes(row.status)) {
      this.cancelled.add(id);
      this.controllers.get(id)?.abort();
      this.options.db
        .update(intradayCollections)
        .set({
          status: "CANCELLED",
          error: "사용자가 수집을 취소했습니다.",
          updatedAtMs: this.now(),
        })
        .where(eq(intradayCollections.id, id))
        .run();
    }
    return this.getCollection(ownerId, id);
  }
  private async performCollection(
    id: string,
    symbol: string,
    period: IntradayPeriod,
    signal: AbortSignal,
  ): Promise<void> {
    const update = (values: Partial<typeof intradayCollections.$inferInsert>) =>
      this.options.db
        .update(intradayCollections)
        .set({ ...values, updatedAtMs: this.now() })
        .where(eq(intradayCollections.id, id))
        .run();
    try {
      signal.throwIfAborted();
      this.bounds(period);
      if (!this.options.source)
        throw new IntradayError("서버의 토스증권 API 연결 설정을 확인하세요.");
      update({ status: "RUNNING" });
      const stored = await this.options.store.list();
      if (stored.length >= 100 && !stored.some((s) => s.symbol === symbol))
        throw new IntradayError("초기 분봉 보관은 최대 100종목입니다.");
      const instrument = await this.options.validateSymbol?.(symbol, signal);
      const range = this.bounds(period);
      if (instrument)
        range.fromMs = Math.max(
          range.fromMs,
          Date.parse(`${instrument.listDate}T00:00:00+09:00`),
        );
      if (range.fromMs > range.toMs)
        throw new IntradayError("선택한 기간은 현재 종목의 상장일 이전입니다.");
      const data = await this.options.store.read(symbol, range.fromMs, range.toMs);
      const availableToMs = Math.min(range.toMs, this.now() - MINUTE_MS);
      // 누락 판정은 백테스트와 같게 유지하고, 재조회 범위는 누락이 있는 서울 날짜로 묶는다.
      const missingDates = new Set(intradayGaps(data.bars, this.tradingDates({
        from: intradayDate(range.fromMs),
        to: intradayDate(range.toMs),
      })).filter((gap) => {
        const firstMissingEndMs = Math.ceil(Math.max(gap.fromMs + MINUTE_MS, range.fromMs) / MINUTE_MS) * MINUTE_MS;
        return firstMissingEndMs <= Math.min(gap.toMs, availableToMs);
      }).map((gap) => intradayDate(gap.toMs)));
      let fetchedBars = 0;
      let pages = 0;
      let oldestEndMs: number | null = null;
      for (const date of missingDates) {
        signal.throwIfAborted();
        const day = intradayPeriodMs({ from: date, to: date });
        let dayPages = 0;
        const bars = await this.options.source.fetch(
          symbol,
          Math.max(range.fromMs, day.fromMs),
          Math.min(range.toMs, day.toMs),
          { signal, onProgress: (progress) => {
            dayPages = progress.pages;
            if (progress.oldestEndMs !== null)
              oldestEndMs = Math.min(oldestEndMs ?? Infinity, progress.oldestEndMs);
            update({ pages: pages + dayPages, fetchedBars: fetchedBars + progress.fetchedBars, oldestEndMs });
          } },
        );
        signal.throwIfAborted();
        // 성공한 빈 응답은 누락으로 남기고 다음 날짜로 진행한다. 실제 요청·파싱 오류는 catch에서 실패로 처리한다.
        if (bars.length) {
          await this.options.store.merge(symbol, bars, this.now());
          oldestEndMs = Math.min(oldestEndMs ?? Infinity, ...bars.map((bar) => bar.endMs));
        }
        pages += dayPages;
        fetchedBars += bars.length;
        update({ pages, fetchedBars, oldestEndMs });
      }
      signal.throwIfAborted();
      update({ status: "COMPLETED", fetchedBars, pages, oldestEndMs });
      this.notifyTerminal("collection", id);
    } catch (error) {
      const suspended = signal.aborted && this.closing && !this.cancelled.has(id);
      update({
        status: suspended ? "QUEUED" : signal.aborted ? "CANCELLED" : "FAILED",
        error: suspended ? null : signal.aborted
          ? "수집이 취소되었습니다."
          : error instanceof Error
            ? error.message
            : "분봉 수집에 실패했습니다.",
      });
      if (!signal.aborted) this.notifyTerminal("collection", id);
      if (!signal.aborted && this.recovering.has(id) && !this.isValidationRun(id)) this.options.onRecoveryFailure?.(true);
      throw error;
    }
  }
  listRunGroups(ownerId: string): HistoryGroup[] {
    return this.options.db
      .select({ strategyId: historyStrategyId, total: count() })
      .from(intradayRuns)
      .where(this.runHistoryWhere(ownerId))
      .groupBy(historyStrategyId)
      .orderBy(asc(historyStrategyId))
      .all();
  }
  private runHistoryWhere(ownerId: string, strategyId?: string) {
    return and(
      eq(intradayRuns.ownerId, ownerId),
      sql`NOT EXISTS (SELECT 1 FROM intraday_validation_trials WHERE run_id = ${intradayRuns.id})`,
      sql`NOT EXISTS (SELECT 1 FROM configuration_search_items WHERE job_id = ${intradayRuns.id})`,
      strategyId === undefined ? undefined :
        eq(historyStrategyId, strategyId),
    );
  }
  countRuns(ownerId: string, strategyId?: string): number {
    return this.options.db
      .select({ total: count() })
      .from(intradayRuns)
      .where(this.runHistoryWhere(ownerId, strategyId))
      .get()!.total;
  }
  /** 전략별 최상위 분봉 백테스트의 전체 건수·삭제 가능 건수·제외 반영 선택 건수를 집계한다. */
  countRunsSelection(
    ownerId: string,
    strategyId?: string,
    excludeIds: readonly string[] = [],
  ): { total: number; deletableCount: number; selectionCount: number } {
    const deletable = sql`${intradayRuns.status} IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
    const included = excludeIds.length
      ? sql`${deletable} AND ${intradayRuns.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(excludeIds)}))`
      : deletable;
    const row = this.options.db
      .select({
        total: count(),
        deletableCount: sql<number>`coalesce(sum(CASE WHEN ${deletable} THEN 1 ELSE 0 END), 0)`,
        selectionCount: sql<number>`coalesce(sum(CASE WHEN ${included} THEN 1 ELSE 0 END), 0)`,
      })
      .from(intradayRuns)
      .where(this.runHistoryWhere(ownerId, strategyId))
      .get();
    return {
      total: row?.total ?? 0,
      deletableCount: row?.deletableCount ?? 0,
      selectionCount: row?.selectionCount ?? 0,
    };
  }
  listRuns(
    ownerId: string,
    query: HistoryQuery = historyQuerySchema.parse({ limit: 100 }),
  ): IntradayRunSummary[] {
    const periodEnd = sql`json_extract(${intradayRuns.requestJson}, '$.period.to')`;
    const returnPct = sql<number | null>`json_extract(${historyMetrics}, '$[0]')`;
    const columns = {
      createdAt: intradayRuns.createdAtMs,
      periodEnd,
      duration: sql`julianday(${periodEnd}) - julianday(json_extract(${intradayRuns.requestJson}, '$.period.from'))`,
      returnPct,
      cagrPct: sql`NULL`,
    };
    const column = columns[query.sort];
    const sort = query.dir === "asc" ? asc(column) : desc(column);
    const ordering = query.sort === "createdAt" ? sort : sql`${column} IS NULL, ${sort}, ${desc(intradayRuns.createdAtMs)}`;
    // 전략 필터가 없으면 SQLite는 날짜 인덱스를 선택해 대용량 결과 JSON을 다시 읽을 수 있다.
    const rows = this.options.db.all<RunRow & { metricsJson: string | null }>(sql`
      SELECT id, owner_id AS ownerId, request_json AS requestJson, status, error,
             created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs, ${historyMetrics} AS metricsJson
      FROM ${intradayRuns} INDEXED BY intraday_runs_history
      WHERE ${this.runHistoryWhere(ownerId, query.strategyId)}
      ORDER BY ${ordering}, ${desc(intradayRuns.id)}
      LIMIT ${query.limit} OFFSET ${query.offset}
    `);
    const runs = rows.map((row) => {
      const [returns, drawdown, sharpe] = row.metricsJson ? JSON.parse(row.metricsJson) as (number | null)[] : [];
      return {
        ...this.run(row),
        metrics: returns == null || drawdown == null ? null : {
          returnPct: returns, maxDrawdownPct: normalizeDrawdown(drawdown), sharpe: sharpe ?? null,
        },
      };
    });
    if (runs.length === 0) return [];
    const symbols = [...new Set(runs.map((run) => run.request.symbol))];
    const names = this.options.db.all<{ symbol: string; name: string | null }>(sql`
      SELECT requested.value AS symbol,
        COALESCE(
          CASE WHEN d.source = 'toss' OR (d.source = 'local' AND
            (m.recorded_at_ms IS NULL OR d.updated_at_ms >= m.recorded_at_ms)) THEN NULLIF(trim(d.name), '') END,
          CASE WHEN m.valid_to_date IS NULL THEN trim(m.name) END, NULLIF(trim(d.name), ''), NULLIF(trim(s.name), ''), trim(m.name)
        ) AS name
      FROM json_each(${JSON.stringify(symbols)}) AS requested
      LEFT JOIN symbol_directory d ON d.symbol = requested.value AND trim(d.name) != d.symbol
      LEFT JOIN data.symbol_master_versions m ON m.id = (
        SELECT id FROM data.symbol_master_versions WHERE short_code = requested.value AND trim(name) NOT IN ('', short_code)
        ORDER BY (valid_to_date IS NULL) DESC, valid_from_date DESC, recorded_at_ms DESC, id DESC LIMIT 1
      )
      LEFT JOIN data.symbols s ON s.code = requested.value AND trim(s.name) != s.code
    `);
    const nameBySymbol = new Map(names.map((row) => [row.symbol, row.name]));
    return runs.map((run) => ({ ...run, symbolName: nameBySymbol.get(run.request.symbol) ?? null }));
  }
  getRun(ownerId: string, id: string): IntradayRun {
    const row = this.options.db
      .select()
      .from(intradayRuns)
      .where(and(eq(intradayRuns.id, id), eq(intradayRuns.ownerId, ownerId)))
      .get();
    if (!row) throw new IntradayError("분봉 백테스트를 찾을 수 없습니다.", 404);
    return this.run(row);
  }
  /** 취소 표시 이후에도 I/O가 끝나지 않은 작업은 관찰 화면에서 진행 중으로 취급한다. */
  pendingCancellationIds(): string[] {
    return [...this.controllers].filter(([, controller]) => controller.signal.aborted).map(([id]) => id);
  }
  deleteRunHistory(ownerId: string, id: string): void {
    try {
      new BacktestDeletionService(this.options.db, { isIntradayDraining: runId => this.controllers.has(runId) }).delete(ownerId, "intraday", [id]);
    } catch (error) {
      if (error instanceof BacktestDeletionError) throw new IntradayError(error.message, error.statusCode);
      throw error;
    }
  }
  submit(ownerId: string, raw: unknown): IntradayRun {
    this.checkCapacity();
    const request = intradayRunRequestSchema.parse(raw);
    this.bounds(request.period, true);
    const id = randomUUID(),
      now = this.now();
    this.options.db
      .insert(intradayRuns)
      .values({
        id,
        ownerId,
        requestJson: JSON.stringify(request),
        status: "QUEUED",
        createdAtMs: now,
        updatedAtMs: now,
      })
      .run();
    this.enqueueRun(ownerId, id, request);
    return this.getRun(ownerId, id);
  }
  async storedRevision(request: IntradayRequest): Promise<string> {
    const { fromMs, toMs } = this.bounds(request.period, true);
    const data = await this.options.store.read(request.symbol, fromMs, toMs);
    if (!data.bars.length) throw new IntradayError("저장된 분봉 데이터가 없습니다.");
    return this.calculationRevision(data.revision);
  }
  getRunRequest(ownerId: string, id: string): { request: IntradayRequest; status: string } {
    const row = this.options.db.select({ requestJson: intradayRuns.requestJson, status: intradayRuns.status }).from(intradayRuns).where(and(eq(intradayRuns.id, id), eq(intradayRuns.ownerId, ownerId))).get();
    if (!row) throw new IntradayError("분봉 백테스트를 찾을 수 없습니다.", 404);
    return { request: intradayRequestSchema.parse(JSON.parse(row.requestJson)), status: row.status };
  }
  async currentStoredRevision(request: IntradayRequest): Promise<string> {
    this.bounds(request.period, true);
    // 보관 범위 밖인 0 구간은 Parquet 봉을 해독하지 않고 manifest revision만 읽는다.
    return this.calculationRevision((await this.options.store.read(request.symbol, 0, 0)).revision);
  }
  private calculationRevision(barRevision: string, rateVersion = readRiskFreeRateHistory(this.options.db).version): string {
    // 기간 검증은 봉뿐 아니라 Sharpe에 사용한 금리표도 동일하게 고정한다.
    return createHash("sha256").update(`${barRevision}:${rateVersion}`).digest("hex");
  }
  /** 계산 DB의 공식 자본변동(분할·병합) 이력을 조회해 분봉 오버나잇 보정에 전달한다. */
  private readCorporateActions(symbol: string, toMs: number): IntradayCorporateAction[] {
    try {
      const rows = this.options.db
        .select()
        .from(factRows)
        .where(
          and(
            eq(factRows.scope, "SYMBOL"),
            eq(factRows.key, symbol),
            eq(factRows.field, CORPORATE_ACTION_FIELD),
          ),
        )
        .all();
      if (rows.length === 0) return [];
      const view = new PitFactView(
        rows.map((row) => ({
          scope: "SYMBOL" as const,
          key: row.key,
          field: row.field,
          periodKey: row.periodKey,
          asOfTsMs: row.asOfTsMs,
          value: row.value,
          unit: row.unit,
          ...(row.corporateActionBeforeShares !== null && row.corporateActionAfterShares !== null
            ? {
                corporateActionCounts: {
                  beforeShares: row.corporateActionBeforeShares,
                  afterShares: row.corporateActionAfterShares,
                },
              }
            : {}),
        })),
      );
      return view.corporateActions(symbol, toMs).map((action) => ({
        effectiveTsMs: action.effectiveTsMs,
        ratio: action.ratio,
      }));
    } catch {
      return [];
    }
  }

  getRunState(ownerId: string, id: string): { status: string; error: string | null } {
    const row = this.options.db.select({ status: intradayRuns.status, error: intradayRuns.error }).from(intradayRuns).where(and(eq(intradayRuns.id, id), eq(intradayRuns.ownerId, ownerId))).get();
    if (!row) throw new IntradayError("분봉 백테스트를 찾을 수 없습니다.", 404);
    return row;
  }
  createInternalRun(ownerId: string, request: IntradayRequest, id: string): void {
    request = intradayRunRequestSchema.parse(request);
    this.checkCapacity();
    this.bounds(request.period, true);
    const now = this.now();
    this.options.db.insert(intradayRuns).values({ id, ownerId, requestJson: JSON.stringify(request), status: "QUEUED", createdAtMs: now, updatedAtMs: now }).run();
  }
  startInternalRun(ownerId: string, id: string, request: IntradayRequest): void {
    if (!this.controllers.has(id) && !this.closing) this.enqueueRun(ownerId, id, request);
  }
  isDraining(id: string): boolean { return this.controllers.has(id); }
  private enqueueRun(ownerId: string, id: string, request: IntradayRequest): void {
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const task = this.runQueue
      .then(() => this.performRun(ownerId, id, request, controller.signal))
      .finally(() => {
        this.controllers.delete(id);
        this.cancelled.delete(id);
        this.recovering.delete(id);
        this.recoveredCollections.delete(id);
      });
    this.runQueue = task.catch(() => {});
    this.track(this.runQueue);
  }
  cancelRun(ownerId: string, id: string): IntradayRun {
    const row = this.getRun(ownerId, id);
    if (ACTIVE.includes(row.status)) {
      this.cancelled.add(id);
      this.controllers.get(id)?.abort();
      const recoveredChild = this.recoveredCollections.get(id);
      if (recoveredChild) this.cancelCollection(ownerId, recoveredChild);
      this.options.db
        .update(intradayRuns)
        .set({
          status: "CANCELLED",
          error: "사용자가 실행을 취소했습니다.",
          updatedAtMs: this.now(),
        })
        .where(eq(intradayRuns.id, id))
        .run();
    }
    return this.getRun(ownerId, id);
  }
  private async performRun(
    ownerId: string,
    id: string,
    request: IntradayRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const update = (values: Partial<typeof intradayRuns.$inferInsert>) =>
      this.options.db
        .update(intradayRuns)
        .set({ ...values, updatedAtMs: this.now() })
        .where(eq(intradayRuns.id, id))
        .run();
    try {
      signal.throwIfAborted();
      request = intradayRunRequestSchema.parse(request);
      const { fromMs, toMs } = this.bounds(request.period, true);
      const tradingDates = this.tradingDates(request.period);
      if (!tradingDates.length)
        throw new IntradayError("기간에 거래일이 없습니다.");
      update({ status: "PREPARING" });
      const instrument = await this.options.validateSymbol?.(request.symbol, signal);
      if (instrument && request.period.from < instrument.listDate)
        throw new IntradayError(
          `현재 종목의 상장일(${instrument.listDate}) 이후 기간을 선택하세요.`,
        );
      const linked = this.options.db.select({ revision: intradayValidations.dataRevision, status: intradayValidations.status, executionVersion: intradayValidations.executionVersion, validationVersion: intradayValidations.validationVersion }).from(intradayValidationTrials).innerJoin(intradayValidations, eq(intradayValidationTrials.validationId, intradayValidations.id)).where(eq(intradayValidationTrials.runId, id)).get();
      const versions = readRuntimeVersions();
      if (linked && (linked.executionVersion !== versions.executionVersion || linked.validationVersion !== versions.validationVersion)) throw new IntradayError("검증 실행 버전이 변경되었습니다.");
      if (linked && linked.status !== "ACTIVE") throw new IntradayError("검증 실험이 종료되었습니다.");
      let data = await this.options.store.read(request.symbol, fromMs, toMs);
      if (linked && (!data.bars.length || this.calculationRevision(data.revision) !== linked.revision)) throw new IntradayError("고정된 시세 또는 금리 데이터가 변경되었거나 만료되었습니다.");
      const recoveredCollection = this.recoveredCollections.get(id);
      if (!linked && (recoveredCollection || intradayGaps(data.bars, tradingDates).length > 0)) {
        const collection = recoveredCollection ? this.getCollection(ownerId, recoveredCollection) : this.collect(
          ownerId,
          { symbol: request.symbol, period: request.period },
          id,
        );
        const cancel = () => {
          if (this.closing && !this.cancelled.has(id)) this.controllers.get(collection.id)?.abort();
          else this.cancelCollection(ownerId, collection.id);
        };
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        try {
          await this.collectionQueue;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        signal.throwIfAborted();
        const completed = this.getCollection(ownerId, collection.id);
        if (completed.status !== "COMPLETED")
          throw new IntradayError(
            completed.error ?? "분봉 준비에 실패했습니다.",
          );
        data = await this.options.store.read(request.symbol, fromMs, toMs);
      }
      signal.throwIfAborted();
      // 토스증권 API는 종목별 분봉 최초 제공일을 별도로 제공하지 않으므로 응답에 데이터가 전혀 없을 때만 실패한다.
      if (data.bars.length === 0) {
        throw new IntradayError(
          "요청한 기간에 토스증권 API에서 제공되는 분봉 데이터가 없습니다.",
        );
      }
      update({ status: "RUNNING" });
      const riskFreeRates = readRiskFreeRateHistory(this.options.db);
      const corporateActions = this.readCorporateActions(request.symbol, toMs);
      // B1·B2·B3 일별 프로파일 워밍업용으로 기간 시작 이전 35일 치 저장 분봉을 외부 수집 없이 읽는다.
      let warmupBars: IntradayBar[] | undefined;
      if (requiredIntradayWarmupDays(request) > 0) {
        const warmupData = await this.options.store.read(
          request.symbol,
          fromMs - 35 * 86_400_000,
          fromMs - 1,
        );
        if (warmupData.bars.length > 0) warmupBars = warmupData.bars;
      }
      const result = await this.options.execute(
        { request, bars: data.bars, warmupBars, dataRevision: this.calculationRevision(data.revision, riskFreeRates.version), tradingDates, riskFreeRates, corporateActions },
        signal,
      );
      signal.throwIfAborted();
      if (linked && (result.executionVersion !== linked.executionVersion || result.dataRevision !== linked.revision || (await this.currentStoredRevision(request)) !== linked.revision)) throw new IntradayError("검증 중 분봉 데이터가 변경되었습니다.");
      signal.throwIfAborted();
      update({
        status: "COMPLETED",
        resultJson: JSON.stringify(result),
        error: null,
      });
      this.notifyTerminal("run", id);
    } catch (error) {
      const suspended = signal.aborted && this.closing && !this.cancelled.has(id);
      const recoveredChild = this.recoveredCollections.get(id);
      if (!suspended && recoveredChild) this.cancelCollection(ownerId, recoveredChild);
      update({
        status: suspended ? "QUEUED" : signal.aborted ? "CANCELLED" : "FAILED",
        error: suspended ? null : signal.aborted
          ? "실행이 취소되었습니다."
          : error instanceof Error
            ? error.message
            : "분봉 백테스트에 실패했습니다.",
      });
      if (!signal.aborted) this.notifyTerminal("run", id);
      if (!signal.aborted && this.recovering.has(id) && !this.isValidationRun(id)) this.options.onRecoveryFailure?.(true);
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    this.chartCache.clear();
    clearInterval(this.timer);
    for (const controller of this.controllers.values()) controller.abort();
    for (const controller of this.paperControllers) controller.abort();
    await Promise.allSettled([
      ...this.tasks,
      ...(this.pruneTask ? [this.pruneTask] : []),
    ]);
  }
}
