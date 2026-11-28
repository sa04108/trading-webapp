import type { Clock } from "../../../../runtime/shared/clock.js";
import type { Logger } from "../../../shared/logger.js";
import {
  addCalendarDays,
  kstDateOf,
  kstHourOf,
} from "../../../../runtime/modules/market-data/domain/kst-date.js";
import type { SymbolMasterBackfill } from "./symbol-master-backfill.js";
import type { SymbolMasterService } from "../../../../runtime/modules/market-data/application/symbol-master-service.js";

export interface SymbolMasterSchedulerDeps {
  readonly service: SymbolMasterService;
  readonly backfill: SymbolMasterBackfill;
  readonly clock: Clock;
  readonly logger: Logger;
  /** 일봉 시장 필터에 쓰는 KOSPI 지수를 장전에 함께 동기화한다. */
  readonly marketIndex?: {
    isBackfillRunning(): boolean;
    latestDate(): string | undefined;
    syncDate(date: string): Promise<void>;
  };
}

/** KRX 일별 시세·지수가 익일 개장 전 게시되는 기준 시각(KST). */
const PRE_MARKET_SYNC_HOUR_KST = 8;

/**
 * 외부 타이머가 주기적으로 호출하는 종목 마스터·KOSPI 지수 일일 동기화 스케줄러.
 *
 * KST 08:00 이후 매일 자동으로 전날까지의 종목 마스터·확정 일봉과 KOSPI 지수를
 * 개장 전에 수집하고, 백필 예산이 다시 리셋되면 재개한다.
 */
export class SymbolMasterScheduler {
  private currentTick: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly deps: SymbolMasterSchedulerDeps) {}

  /**
   * 일일 동기화 스케줄러 tick.
   *
   * 규약:
   * - KST 08:00 이전이면 아무것도 하지 않는다 (KRX 익일 게시 전 불필요한 조회 방지).
   * - 백필이 RUNNING 중이면 스케줄러의 갭 채움 루프를 건너뛴다 (백필이 이미 처리 중).
   * - 마지막 커버일 < 어제(KST) 이면 그 다음날부터 어제까지 ingestDate 순차 실행 — 갭 자동 보정.
   * - marketIndex가 연결되어 있으면 확인된 거래일 중 미수집 KOSPI 지수를 함께 동기화한다.
   * - 백필이 BUDGET_EXHAUSTED 면 backfill.start(원래 fromDate) 재호출 — 날짜가 바뀌어 예산이 리셋됐을 때 이어가게 한다.
   * - ingest 또는 지수 동기화 중 오류가 발생하면 logger.warn 후 tick 종료 — 다음 tick 이 재시도.
   */
  async tick(): Promise<void> {
    // 종료 중이거나 이전 tick 이 진행 중이면 중복 호출 방지
    if (this.stopping || this.currentTick !== null) {
      return;
    }
    const run = this.tickImpl().finally(() => {
      if (this.currentTick === run) {
        this.currentTick = null;
      }
    });
    this.currentTick = run;
    await run;
  }

  /** 서버 종료 시 새 수집을 막고 진행 중인 tick 이 끝날 때까지 기다린다. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.currentTick;
  }

  private async tickImpl(): Promise<void> {
    const now = this.deps.clock.now();
    const hour = kstHourOf(now);

    // KST 08:00 이전이면 no-op
    if (hour < PRE_MARKET_SYNC_HOUR_KST) {
      return;
    }

    // 어제(KST)
    const today = kstDateOf(now);
    const yesterday = addCalendarDays(today, -1);

    // 마지막 커버일
    const lastCoverageEndDate = this.latestCoverageEndDate();

    // 백필 상태 확인 — RUNNING 중이면 스케줄러의 갭 채움은 건너뜀
    const backfillStatus = this.deps.backfill.status();
    const backfillRunning = backfillStatus.state === "RUNNING";

    // 마지막 커버일 < 어제 이고 백필이 RUNNING 아니면 갭 보정
    if (
      !backfillRunning &&
      lastCoverageEndDate !== undefined &&
      lastCoverageEndDate < yesterday
    ) {
      const nextDate = addCalendarDays(lastCoverageEndDate, 1);
      for (
        let cursor = nextDate;
        cursor <= yesterday;
        cursor = addCalendarDays(cursor, 1)
      ) {
        if (this.stopping) {
          return;
        }
        try {
          await this.deps.service.ingestDate(cursor);
        } catch (error) {
          this.deps.logger.warn(
            {
              module: "market-data",
              event: "symbol-master.scheduler-ingest-error",
              date: cursor,
              error: error instanceof Error ? error.message : String(error),
            },
            `종목 마스터 일일 동기화 중 오류가 발생했다. 다음 tick 에서 재시도한다`,
          );
          return;
        }
      }
    }

    if (this.stopping) {
      return;
    }

    // 종목 마스터가 커버한 확인 거래일까지 KOSPI 지수도 장전에 함께 맞춘다.
    const indexSynced = await this.syncMarketIndex(yesterday, backfillRunning);
    if (!indexSynced || this.stopping) {
      return;
    }

    // 백필이 BUDGET_EXHAUSTED 면 재개
    if (
      backfillStatus.state === "BUDGET_EXHAUSTED" &&
      backfillStatus.targetStartDate !== null
    ) {
      this.deps.backfill.start(backfillStatus.targetStartDate);
    }
  }

  private latestCoverageEndDate(): string | undefined {
    const ranges = this.deps.service.coverageRanges();
    return ranges.length > 0 ? ranges[ranges.length - 1]?.endDate : undefined;
  }

  private async syncMarketIndex(
    yesterday: string,
    backfillRunning: boolean,
  ): Promise<boolean> {
    const marketIndex = this.deps.marketIndex;
    if (
      !marketIndex ||
      backfillRunning ||
      marketIndex.isBackfillRunning()
    ) {
      return true;
    }
    const coveredEndDate = this.latestCoverageEndDate();
    if (coveredEndDate === undefined) {
      return true;
    }
    const syncTo = coveredEndDate < yesterday ? coveredEndDate : yesterday;
    const latestIndexDate = marketIndex.latestDate();
    const dates: readonly string[] =
      latestIndexDate !== undefined
        ? latestIndexDate < syncTo
          ? this.deps.service.tradingDaysBetween(
              addCalendarDays(latestIndexDate, 1),
              syncTo,
            )
          : []
        : (() => {
            // 기존 지수 이력이 없으면 과거 전체를 임의 백필하지 않고 최신 거래일 1건만 시작점으로 맞춘다.
            const latestTradingDay =
              this.deps.service.effectiveTradingDateWithinCoverage(syncTo);
            return latestTradingDay ? [latestTradingDay] : [];
          })();

    for (const date of dates) {
      if (
        this.stopping ||
        this.deps.backfill.status().state === "RUNNING" ||
        marketIndex.isBackfillRunning()
      ) {
        return false;
      }
      try {
        await marketIndex.syncDate(date);
      } catch (error) {
        this.deps.logger.warn(
          {
            module: "market-data",
            event: "symbol-master.scheduler-index-sync-error",
            date,
            error: error instanceof Error ? error.message : String(error),
          },
          `KOSPI 지수 일일 동기화 중 오류가 발생했다. 다음 tick 에서 재시도한다`,
        );
        return false;
      }
    }
    return true;
  }
}
