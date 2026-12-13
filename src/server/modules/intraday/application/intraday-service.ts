import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import { intradayCollections } from "../../../shared/db/intraday-schema.js";
import {
  MINUTE_MS,
  intradayCollectSchema,
  intradayDate,
  intradayPeriodMs,
  type IntradayBar,
  type IntradayChart,
  type IntradayChartTimeframe,
  type IntradayCollection,
  type IntradayDataOverview,
  type IntradayPeriod,
  type IntradaySymbolData,
} from "../../../../shared/schemas/intraday.js";
import { intradayGaps } from "../../../../runtime/modules/intraday/domain/session-bars.js";
import { aggregateChartBars } from "./chart-bars.js";
import { BoundedIntradayCache } from "./intraday-cache.js";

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
  mergeMissing?(
    symbol: string,
    bars: IntradayBar[],
    nowMs: number,
  ): Promise<IntradaySymbolData>;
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
  kind: "collection";
  id: string;
  ownerId: string;
  symbol: string;
  period: IntradayPeriod;
  status: "COMPLETED" | "FAILED";
  error: string | null;
};

interface Options {
  db: AppDatabase;
  store: IntradayStore;
  source: IntradaySource | null;
  now?: () => number;
  calendar: { classify(date: string, market: "KOSPI"): { state: string } };
  validateSymbol?: (
    symbol: string,
    signal?: AbortSignal,
  ) => Promise<{ listDate: string; isinCode: string }>;
  search: (query: string) => Promise<{ symbol: string; name: string }[]>;
  onRecoveryFailure?: (terminalNotificationExpected: boolean) => void;
  onTerminal?: (event: IntradayTerminalEvent) => void;
}

type CollectionRow = typeof intradayCollections.$inferSelect;
const ACTIVE = ["QUEUED", "PREPARING", "RUNNING"];

/** 분봉 시세 수집·저장·차트 집계 서비스. */
export class IntradayService {
  private readonly now: () => number;
  private readonly chartCache = new BoundedIntradayCache<{
    bars: IntradayBar[];
    gaps: ReturnType<typeof intradayGaps>;
  }>(200_000, 64);
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelled = new Set<string>();
  private readonly recovering = new Set<string>();
  private recovered = false;
  private readonly tasks = new Set<Promise<void>>();
  private collectionQueue: Promise<void> = Promise.resolve();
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

  /** 저장된 종료 상태만 전달하며 알림 오류는 작업 결과에 영향을 주지 않는다. */
  private notifyTerminal(id: string): void {
    if (!this.options.onTerminal) return;
    try {
      const safeObject = (json: string | null): Record<string, unknown> => {
        try {
          const value: unknown = JSON.parse(json ?? "null");
          return typeof value === "object" && value !== null
            ? (value as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      };
      const safePeriod = (value: unknown): IntradayPeriod => {
        const period =
          typeof value === "object" && value !== null
            ? (value as Record<string, unknown>)
            : {};
        return {
          from: typeof period.from === "string" ? period.from : "기간 정보 없음",
          to: typeof period.to === "string" ? period.to : "기간 정보 없음",
        };
      };
      const row = this.options.db
        .select()
        .from(intradayCollections)
        .where(eq(intradayCollections.id, id))
        .get();
      if (
        !row ||
        row.parentRunId !== null ||
        (row.status !== "COMPLETED" && row.status !== "FAILED")
      ) {
        return;
      }
      this.options.onTerminal({
        kind: "collection",
        id,
        ownerId: row.ownerId,
        symbol: row.symbol,
        period: safePeriod(safeObject(row.periodJson)),
        status: row.status,
        error: row.error,
      });
    } catch {
      /* 알림 실패가 종료 상태를 바꾸지 않는다. */
    }
  }

  /** 서버 부팅에서만 호출한다. 생성자를 공유하는 CLI가 작업을 실행하지 않게 한다. */
  recover(): void {
    if (this.recovered || this.closing) return;
    this.recovered = true;
    const collections = this.options.db
      .select()
      .from(intradayCollections)
      .where(inArray(intradayCollections.status, ACTIVE))
      .orderBy(asc(intradayCollections.createdAtMs))
      .all();
    for (const row of collections) {
      try {
        const request = intradayCollectSchema.parse({
          symbol: row.symbol,
          period: JSON.parse(row.periodJson),
        });
        this.bounds(request.period);
        if (row.parentRunId !== null) {
          throw new IntradayError(
            "주식 분봉 백테스트 기능이 종료되어 연결된 수집을 재개할 수 없습니다.",
          );
        }
        this.options.db
          .update(intradayCollections)
          .set({
            status: "QUEUED",
            error: null,
            pages: 0,
            fetchedBars: 0,
            oldestEndMs: null,
            updatedAtMs: this.now(),
          })
          .where(eq(intradayCollections.id, row.id))
          .run();
        this.recovering.add(row.id);
        this.enqueueCollection(row.id, request.symbol, request.period);
      } catch (error) {
        this.options.db
          .update(intradayCollections)
          .set({
            status: "FAILED",
            updatedAtMs: this.now(),
            error:
              error instanceof Error
                ? error.message
                : "저장된 수집 요청을 복구할 수 없습니다.",
          })
          .where(eq(intradayCollections.id, row.id))
          .run();
        this.notifyTerminal(row.id);
        this.options.onRecoveryFailure?.(row.parentRunId === null);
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
    nowMs = this.now(),
  ): { fromMs: number; toMs: number } {
    if (period.to > intradayDate(nowMs))
      throw new IntradayError(
        "분봉 종료일은 KST 기준 오늘까지 지정하세요.",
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
      const date = new Date(ts).toISOString().slice(0, 10);
      const state = this.options.calendar.classify(date, "KOSPI").state;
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
      const saved = intradayCollectSchema.safeParse({
        symbol: row.symbol,
        period: JSON.parse(row.periodJson),
      });
      if (saved.success) period = saved.data.period;
    } catch {
      /* 손상된 요청도 실패 상태와 복구 사유는 조회할 수 있어야 한다. */
    }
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

  private track(task: Promise<void>): void {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
  }

  private checkCapacity(): void {
    if (this.closing) throw new IntradayError("서버를 종료하는 중입니다.");
    if (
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

  async search(query: string): Promise<{ symbol: string; name: string }[]> {
    return this.options.search(query);
  }

  async chart(
    symbol: string,
    period: IntradayPeriod,
    timeframe: IntradayChartTimeframe,
  ): Promise<IntradayChart> {
    const nowMs = this.now();
    const { fromMs, toMs } = this.bounds(period, nowMs);
    const readToMs = Math.min(toMs, nowMs - MINUTE_MS);
    const data = await this.options.store.read(symbol, fromMs, readToMs);
    const key = JSON.stringify([
      symbol,
      data.revision,
      period.from,
      period.to,
      Math.ceil(fromMs / MINUTE_MS),
      Math.floor(readToMs / MINUTE_MS),
      timeframe,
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

  collect(ownerId: string, raw: unknown): IntradayCollection {
    this.checkCapacity();
    if (!this.options.source)
      throw new IntradayError("서버의 토스증권 API 연결 설정을 확인하세요.");
    const request = intradayCollectSchema.parse(raw);
    this.bounds(request.period);
    const id = randomUUID();
    const now = this.now();
    this.options.db
      .insert(intradayCollections)
      .values({
        id,
        ownerId,
        parentRunId: null,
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

  private enqueueCollection(
    id: string,
    symbol: string,
    period: IntradayPeriod,
  ): void {
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const task = this.collectionQueue
      .then(() =>
        this.performCollection(id, symbol, period, controller.signal),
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
        throw new IntradayError("분봉 보관은 최대 100종목입니다.");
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
      const missingDates = new Set(
        intradayGaps(
          data.bars,
          this.tradingDates({
            from: intradayDate(range.fromMs),
            to: intradayDate(range.toMs),
          }),
        )
          .filter((gap) => {
            const firstMissingEndMs =
              Math.ceil(
                Math.max(gap.fromMs + MINUTE_MS, range.fromMs) / MINUTE_MS,
              ) * MINUTE_MS;
            return firstMissingEndMs <= Math.min(gap.toMs, availableToMs);
          })
          .map((gap) => intradayDate(gap.toMs)),
      );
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
          {
            signal,
            onProgress: (progress) => {
              dayPages = progress.pages;
              if (progress.oldestEndMs !== null)
                oldestEndMs = Math.min(
                  oldestEndMs ?? Infinity,
                  progress.oldestEndMs,
                );
              update({
                pages: pages + dayPages,
                fetchedBars: fetchedBars + progress.fetchedBars,
                oldestEndMs,
              });
            },
          },
        );
        signal.throwIfAborted();
        if (bars.length) {
          await this.options.store.merge(symbol, bars, this.now());
          oldestEndMs = Math.min(
            oldestEndMs ?? Infinity,
            ...bars.map((bar) => bar.endMs),
          );
        }
        pages += dayPages;
        fetchedBars += bars.length;
        update({ pages, fetchedBars, oldestEndMs });
      }
      signal.throwIfAborted();
      update({ status: "COMPLETED", fetchedBars, pages, oldestEndMs });
      this.notifyTerminal(id);
    } catch (error) {
      const suspended = signal.aborted && this.closing && !this.cancelled.has(id);
      update({
        status: suspended ? "QUEUED" : signal.aborted ? "CANCELLED" : "FAILED",
        error: suspended
          ? null
          : signal.aborted
            ? "수집이 취소되었습니다."
            : error instanceof Error
              ? error.message
              : "분봉 수집에 실패했습니다.",
      });
      if (!signal.aborted) this.notifyTerminal(id);
      if (!signal.aborted && this.recovering.has(id))
        this.options.onRecoveryFailure?.(true);
      throw error;
    }
  }

  /** 취소 요청 후 아직 종료 정리 중인 수집 작업 ID 목록을 반환한다. */
  pendingCancellationIds(): string[] {
    return [...this.cancelled].filter((id) => this.controllers.has(id));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.chartCache.clear();
    clearInterval(this.timer);
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled([
      ...this.tasks,
      ...(this.pruneTask ? [this.pruneTask] : []),
    ]);
  }
}
