import { EventEmitter } from "node:events";
import { newId } from "../../../../runtime/shared/ids.js";
import type { JobItem, JobStatus } from "../../../../shared/schemas/jobs.js";
import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import {
  BENCHMARK_NAMES,
  BENCHMARK_SOURCES,
  type BenchmarkPoint,
  type BenchmarkId,
  type CryptoBenchmarkId,
  type FredBenchmarkId,
} from "../../../../shared/schemas/benchmark.js";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import {
  benchmarkDailyValues,
  fredBenchmarkCoverage,
  symbolMasterCoverage,
  symbolMasterTradingDays,
} from "../../../../runtime/shared/db/data-schema.js";
import type { Clock } from "../../../../runtime/shared/clock.js";
import type { Logger } from "../../../shared/logger.js";
import {
  addCalendarDays,
  isWeekendDate,
  kstDateOf,
} from "../../../../runtime/modules/market-data/domain/kst-date.js";
import {
  KrxNotConfiguredError,
  type CryptoBenchmarkSource,
  type FredBenchmarkSource,
  type KrxHistoricalUniverseSource,
} from "../../../../runtime/modules/market-data/application/ports.js";
import { ProviderRequestBlockedError } from "../../../../runtime/shared/provider-request-blocked-error.js";

export type BenchmarkBackfillState = "IDLE" | "RUNNING" | "FAILED";

export interface BenchmarkBackfillStatus {
  benchmarkId: BenchmarkId | null;
  state: BenchmarkBackfillState;
  cursorDate: string | null;
  from: string | null;
  to: string | null;
  error: string | null;
}

function isFredBenchmarkId(
  benchmarkId: BenchmarkId,
): benchmarkId is FredBenchmarkId {
  return BENCHMARK_SOURCES[benchmarkId] === "FRED_API";
}

function isCryptoBenchmarkId(
  benchmarkId: BenchmarkId,
): benchmarkId is CryptoBenchmarkId {
  return BENCHMARK_SOURCES[benchmarkId] === "UPBIT_PUBLIC_API";
}

function isKrxEmptyPendingError(error: unknown): boolean {
  return (
    error instanceof ProviderRequestBlockedError &&
    error.reason === "PENDING_PUBLICATION" &&
    error.evidence.startsWith("KRX_EMPTY_PENDING:")
  );
}

interface DateRange {
  readonly startDate: string;
  readonly endDate: string;
}

/**
 * 구간의 모든 달력일이 값·수집 coverage·(주말 제외 시장의 경우) 주말 중 하나로 설명되는지 본다.
 * 평일 휴장일은 성공한 source coverage가 있을 때만 인정해 시장별 휴일을 추측하지 않는다.
 * 24/7 코인 벤치마크는 주말도 거래일이므로 skipWeekends=false로 검사한다.
 */
function isCalendarRangeAccountedFor(
  from: string,
  to: string,
  pointDates: ReadonlySet<string>,
  coverage: readonly DateRange[],
  skipWeekends = true,
): boolean {
  for (let date = from; date <= to; date = addCalendarDays(date, 1)) {
    if ((skipWeekends && isWeekendDate(date)) || pointDates.has(date)) continue;
    const attempted = coverage.some(
      (range) => range.startDate <= date && date <= range.endDate,
    );
    if (!attempted) return false;
  }
  return true;
}

export class BenchmarkService {
  readonly jobEvents = new EventEmitter();
  private job: JobItem | null = null;
  private stopRequested = false;

  currentJob(): JobItem | null { return this.job; }

  private updateJob(status: JobStatus, current: number | null, total: number | null, label: string | null, error: string | null = null): void {
    if (!this.job) return;
    const now = this.deps.clock.now();
    const finished = ["COMPLETED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(status);
    this.job = { ...this.job, status, phase: label, error, updatedAtMs: now,
      finishedAtMs: finished ? now : null, cancellable: status === "RUNNING",
      progress: { current, total, percent: current !== null && total ? Math.min(100, current / total * 100) : null, label } };
    for (const listener of this.jobEvents.rawListeners("job")) {
      try { listener.call(this.jobEvents, this.job); } catch { /* 관찰자 오류가 수집을 중단하지 않는다. */ }
    }
  }

  cancelJob(id: string): boolean {
    if (!this.job || this.job.id !== id || this.job.status !== "RUNNING") return false;
    this.stopRequested = true;
    const p = this.job.progress!;
    this.updateJob("CANCELLING", p.current, p.total, p.label);
    return true;
  }

  private finishCancelled(): void {
    this.backfill = { ...this.backfill, state: "IDLE", error: "사용자가 수집을 취소했습니다." };
    const p = this.job!.progress!;
    this.updateJob("CANCELLED", p.current, p.total, p.label, this.backfill.error);
  }
  private backfill: BenchmarkBackfillStatus = {
    benchmarkId: null,
    state: "IDLE",
    cursorDate: null,
    from: null,
    to: null,
    error: null,
  };

  constructor(
    private readonly deps: {
      db: AppDatabase;
      krxSource: KrxHistoricalUniverseSource;
      fredSource: FredBenchmarkSource;
      cryptoSource?: CryptoBenchmarkSource;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  list(benchmarkId: BenchmarkId, from: string, to: string) {
    return this.deps.db
      .select({
        date: benchmarkDailyValues.date,
        close: benchmarkDailyValues.close,
      })
      .from(benchmarkDailyValues)
      .where(
        and(
          eq(benchmarkDailyValues.benchmarkId, benchmarkId),
          gte(benchmarkDailyValues.date, from),
          lte(benchmarkDailyValues.date, to),
        ),
      )
      .orderBy(asc(benchmarkDailyValues.date))
      .all();
  }

  /** 저장된 벤치마크 종가 중 가장 최근 기준일을 반환한다. */
  latestDate(benchmarkId: BenchmarkId): string | undefined {
    return this.deps.db
      .select({ date: benchmarkDailyValues.date })
      .from(benchmarkDailyValues)
      .where(eq(benchmarkDailyValues.benchmarkId, benchmarkId))
      .orderBy(desc(benchmarkDailyValues.date))
      .limit(1)
      .get()?.date;
  }

  status(benchmarkId: BenchmarkId, from: string, to: string) {
    const points = this.list(benchmarkId, from, to);
    if (isFredBenchmarkId(benchmarkId) || isCryptoBenchmarkId(benchmarkId)) {
      const dates = new Set(points.map((point) => point.date));
      return {
        points,
        covered: isCalendarRangeAccountedFor(
          from,
          to,
          dates,
          this.benchmarkCoverageRanges(benchmarkId, from, to),
          !isCryptoBenchmarkId(benchmarkId),
        ),
      };
    }

    const tradingDays = this.deps.db
      .select({ date: symbolMasterTradingDays.date })
      .from(symbolMasterTradingDays)
      .where(
        and(
          gte(symbolMasterTradingDays.date, from),
          lte(symbolMasterTradingDays.date, to),
        ),
      )
      .orderBy(asc(symbolMasterTradingDays.date))
      .all()
      // 0005 legacy 이행은 이벤트 경계일도 최선 추정 거래일로 넣었다. 주말은 확실히
      // 잘못된 추정이므로 벤치마크 누락 거래일로 세지 않는다.
      .filter(({ date }) => !isWeekendDate(date));
    const dates = new Set(points.map((point) => point.date));
    const missingTradingDays = tradingDays.filter(
      ({ date }) => !dates.has(date),
    ).length;
    const masterCoverage = this.deps.db
      .select({
        startDate: symbolMasterCoverage.startDate,
        endDate: symbolMasterCoverage.endDate,
      })
      .from(symbolMasterCoverage)
      .where(
        and(
          lte(symbolMasterCoverage.startDate, to),
          gte(symbolMasterCoverage.endDate, from),
        ),
      )
      .orderBy(asc(symbolMasterCoverage.startDate))
      .all();
    const benchmarkCoverage = this.benchmarkCoverageRanges(
      benchmarkId,
      from,
      to,
    );

    // 달력일마다 "왜 벤치마크 행이 없을 수 있는지"를 설명할 수 있어야 한다.
    // - 벤치마크 값 자체가 있으면 종목 마스터 coverage가 하루 늦어도 충분한 증거다.
    // - 종목 마스터가 조회한 날인데 trading_days에 없으면 확인된 휴장일이다.
    // - 주말은 별도 API 조회 없이 확정할 수 있다.
    // 이 판정은 요청 종료일 자체에 행을 강제하지 않아 금요일 데이터로 그 직후 주말까지
    // 자연스럽게 커버하면서도, 아직 확인하지 않은 평일을 휴장으로 추측하지 않는다.
    return {
      points,
      covered:
        missingTradingDays === 0 &&
        isCalendarRangeAccountedFor(from, to, dates, [
          ...masterCoverage,
          ...benchmarkCoverage,
        ]),
    };
  }

  private benchmarkCoverageRanges(
    benchmarkId: BenchmarkId,
    from: string,
    to: string,
  ): DateRange[] {
    return this.deps.db
      .select({
        startDate: fredBenchmarkCoverage.startDate,
        endDate: fredBenchmarkCoverage.endDate,
      })
      .from(fredBenchmarkCoverage)
      .where(
        and(
          eq(fredBenchmarkCoverage.benchmarkId, benchmarkId),
          lte(fredBenchmarkCoverage.startDate, to),
          gte(fredBenchmarkCoverage.endDate, from),
        ),
      )
      .orderBy(asc(fredBenchmarkCoverage.startDate))
      .all();
  }

  private saveBenchmarkCoverage(
    benchmarkId: BenchmarkId,
    from: string,
    to: string,
  ): void {
    const syncedAtMs = this.deps.clock.now();
    this.deps.db
      .insert(fredBenchmarkCoverage)
      .values({
        benchmarkId,
        startDate: from,
        endDate: to,
        syncedAtMs,
      })
      .onConflictDoUpdate({
        target: [
          fredBenchmarkCoverage.benchmarkId,
          fredBenchmarkCoverage.startDate,
          fredBenchmarkCoverage.endDate,
        ],
        set: { syncedAtMs },
      })
      .run();
  }

  private savePoints(
    benchmarkId: BenchmarkId,
    points: readonly BenchmarkPoint[],
  ): void {
    if (points.length === 0) return;
    const syncedAtMs = this.deps.clock.now();
    this.deps.db.transaction((tx) => {
      for (const { date, close } of points) {
        tx.insert(benchmarkDailyValues)
          .values({
            benchmarkId,
            date,
            close,
            syncedAtMs,
          })
          .onConflictDoUpdate({
            target: [
              benchmarkDailyValues.benchmarkId,
              benchmarkDailyValues.date,
            ],
            set: { close, syncedAtMs },
          })
          .run();
      }
    });
  }

  async syncDate(benchmarkId: BenchmarkId, date: string, options?: { retryMissing?: boolean }): Promise<void> {
    const isRangeSource =
      isFredBenchmarkId(benchmarkId) || isCryptoBenchmarkId(benchmarkId);
    // 기존 값과 확인된 무자료 날짜는 원문이 없는 과거 자료도 재사용한다.
    if (!isRangeSource && (this.list(benchmarkId, date, date).length > 0 ||
      (!options?.retryMissing && this.benchmarkCoverageRanges(benchmarkId, date, date).length > 0))) return;
    if (isFredBenchmarkId(benchmarkId)) {
      const points = await this.deps.fredSource.fetchBenchmarkRange(
        benchmarkId,
        date,
        date,
      );
      this.savePoints(benchmarkId, points);
      this.saveBenchmarkCoverage(benchmarkId, date, date);
      return;
    }
    if (isCryptoBenchmarkId(benchmarkId)) {
      if (!this.deps.cryptoSource) {
        throw new Error("코인 벤치마크 수집 소스가 설정되지 않았습니다.");
      }
      const points = await this.deps.cryptoSource.fetchBenchmarkRange(
        benchmarkId,
        date,
        date,
      );
      this.savePoints(benchmarkId, points);
      this.saveBenchmarkCoverage(benchmarkId, date, date);
      return;
    }

    const fetchClose = this.deps.krxSource.fetchBenchmarkClose;
    if (!fetchClose) throw new KrxNotConfiguredError();
    const close = await fetchClose(benchmarkId, date);
    if (close !== null) this.savePoints(benchmarkId, [{ date, close }]);
    // 빈 성공 응답도 이 날짜를 확인했다는 증거다. 이를 남기지 않으면 종목 마스터보다
    // 먼저 실행되는 백테스트 기간 게이트가 평일 휴장일에서 영구히 막힌다.
    this.saveBenchmarkCoverage(benchmarkId, date, date);
  }

  startBackfill(
    benchmarkId: BenchmarkId,
    from: string,
    to: string,
  ): BenchmarkBackfillStatus {
    if (this.backfill.state === "RUNNING") return this.backfill;
    this.stopRequested = false;
    const now = this.deps.clock.now();
    const isRangeSource =
      isFredBenchmarkId(benchmarkId) || isCryptoBenchmarkId(benchmarkId);
    const total = isRangeSource ? null : Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1);
    this.job = { id: `benchmark:${newId("sync")}`, kind: "benchmark", title: `${BENCHMARK_NAMES[benchmarkId]} 수집`, status: "RUNNING", phase: from, description: `${from} ~ ${to}`, progress: null, error: null, createdAtMs: now, updatedAtMs: now, finishedAtMs: null, cancellable: true, link: "/datasets/benchmarks" };
    this.backfill = {
      benchmarkId,
      state: "RUNNING",
      cursorDate: from,
      from,
      to,
      error: null,
    };
    this.updateJob("RUNNING", total === null ? null : 0, total, from);
    void this.runBackfill(benchmarkId, from, to);
    return this.backfill;
  }

  backfillStatus(): BenchmarkBackfillStatus {
    return this.backfill;
  }

  private async runBackfill(
    benchmarkId: BenchmarkId,
    from: string,
    to: string,
  ): Promise<void> {
    try {
      if (isFredBenchmarkId(benchmarkId) || isCryptoBenchmarkId(benchmarkId)) {
        const points = isFredBenchmarkId(benchmarkId)
          ? await this.deps.fredSource.fetchBenchmarkRange(
              benchmarkId,
              from,
              to,
            )
          : await (async () => {
              if (!this.deps.cryptoSource) {
                throw new Error("코인 벤치마크 수집 소스가 설정되지 않았습니다.");
              }
              return this.deps.cryptoSource.fetchBenchmarkRange(
                benchmarkId,
                from,
                to,
              );
            })();
        this.savePoints(benchmarkId, points);
        this.saveBenchmarkCoverage(benchmarkId, from, to);
        if (this.stopRequested) { this.finishCancelled(); return; }
        this.backfill = {
          benchmarkId,
          state: "IDLE",
          cursorDate: null,
          from,
          to,
          error: null,
        };
        this.updateJob("COMPLETED", null, null, null);
        return;
      }

      const todayKst = kstDateOf(this.deps.clock.now());
      const yesterdayKst = addCalendarDays(todayKst, -1);
      const existingDates = new Set(
        this.list(benchmarkId, from, to).map(({ date }) => date),
      );
      const total = this.job!.progress!.total!;
      let completed = 0;
      for (let date = from; date <= to; date = addCalendarDays(date, 1)) {
        if (this.stopRequested) { this.finishCancelled(); return; }
        this.backfill.cursorDate = date;
        if (!isWeekendDate(date) && !existingDates.has(date)) {
          try {
            await this.syncDate(benchmarkId, date);
          } catch (error) {
            // KST 기준 어제·오늘의 KRX 미게시 빈 응답은 커버리지를 남기지 않고 건너뛰어
            // 이후 게시 시 다시 수집할 수 있게 유지하면서 백필을 완료한다.
            if (
              !isKrxEmptyPendingError(error) ||
              date < yesterdayKst ||
              date > todayKst
            ) {
              throw error;
            }
            this.deps.logger.info(
              {
                module: "market-data",
                event: "benchmark.backfill-skipped-pending",
                benchmarkId,
                from,
                to,
                date,
              },
              "어제·오늘 날짜의 KRX 미게시 빈 응답을 건너뛰고 백필을 계속한다",
            );
          }
        }
        completed++;
        this.updateJob(this.stopRequested ? "CANCELLING" : "RUNNING", completed, total, date);
      }
      if (this.stopRequested) { this.finishCancelled(); return; }
      this.backfill = {
        benchmarkId,
        state: "IDLE",
        cursorDate: null,
        from,
        to,
        error: null,
      };
      this.updateJob("COMPLETED", completed, total, null);
    } catch (error) {
      if (this.stopRequested) { this.finishCancelled(); return; }
      const originalMessage = error instanceof Error ? error.message : String(error);
      const cursorDate = this.backfill.cursorDate;
      const pendingEmpty = isKrxEmptyPendingError(error);
      const explanation = pendingEmpty
        ? "KRX 응답이 비어 있어 수집을 중단했습니다. 미게시로 추정한 상태이며 실제 미게시 여부는 확인되지 않았습니다. 자동으로 수집 중인 상태가 아니므로 이후 다시 동기화해 주세요.\n"
        : "";
      const message = `${BENCHMARK_NAMES[benchmarkId]} (${benchmarkId}) ${cursorDate ?? "날짜 확인 불가"}: ${explanation}${originalMessage}`;
      this.backfill = {
        benchmarkId,
        state: "FAILED",
        cursorDate: this.backfill.cursorDate,
        from,
        to,
        error: message,
      };
      const p = this.job!.progress!;
      this.updateJob("FAILED", p.current, p.total, cursorDate, message);
      this.deps.logger.error(
        {
          module: "market-data",
          event: "benchmark.backfill-failed",
          benchmarkId,
          from,
          to,
          date: cursorDate,
          error: message,
        },
        "벤치마크 백필이 날짜 처리 중 실패했다",
      );
    }
  }
}
