import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import {
  DEFAULT_TRADE_SORT_DIRECTION,
  DEFAULT_TRADE_SORT_KEY,
  type SortDirection,
  type TradeSortKey,
} from "../../../../shared/schemas/trade-sort.js";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import {
  backtestMetrics,
  backtestMonthlyReturns,
  backtestRuns,
  backtestSeries,
  backtestTrades,
  backtestWarningDetails,
} from "../../../shared/db/backtest-result-schema.js";
import { decodeBacktestSeriesBlob } from "../../../shared/db/backtest-series-codec.js";
import { downsampleLttb } from "./downsample.js";

const CHART_MAX_POINTS = 1_000;

/**
 * 정렬 축 → 컬럼. `satisfies` 로 축을 하나 더하면 여기도 채우게 만든다 — 빠뜨리면
 * 그 축은 조회 시점에 undefined 컬럼으로 터진다.
 *
 * `exit_ts_ms` 외의 축은 인덱스가 없어 SQLite 가 정렬한다. 정렬 대상은 한 작업의
 * 거래로 한정되므로(job_id 필터) 전체 테이블을 훑지 않는다 — 축마다 인덱스를 다는
 * 것은 쓰기 비용만 늘린다.
 */
const TRADE_SORT_COLUMNS = {
  EXIT_TS: backtestTrades.exitTsMs,
  ENTRY_TS: backtestTrades.entryTsMs,
  QUANTITY: backtestTrades.quantity,
  NET_PNL: backtestTrades.netPnl,
  RETURN_PCT: backtestTrades.returnPct,
  HOLDING_TIME: backtestTrades.holdingTimeMs,
} satisfies Record<TradeSortKey, unknown>;

export class ResultsService {
  constructor(private readonly db: AppDatabase) {}

  getRun(jobId: string) {
    return (
      this.db
        .select()
        .from(backtestRuns)
        .where(eq(backtestRuns.jobId, jobId))
        .get() ?? null
    );
  }

  /** 작은 묶음으로 읽어 다운로드 중 HTTP 서버의 DB 연결을 점유하지 않는다. */
  *iterateWarningDetails(jobId: string): Generator<string> {
    let sequence = -1;
    for (;;) {
      const rows = this.db.select({
        sequence: backtestWarningDetails.sequence,
        warning: backtestWarningDetails.warning,
      }).from(backtestWarningDetails).where(and(
        eq(backtestWarningDetails.jobId, jobId),
        gt(backtestWarningDetails.sequence, sequence),
      )).orderBy(asc(backtestWarningDetails.sequence)).limit(100).all();
      if (rows.length === 0) break;
      sequence = rows.at(-1)!.sequence;
      for (const row of rows) yield row.warning;
    }
    // 이전 결과에는 별도 원문 테이블이 없으므로 보관된 기존 경고를 그대로 반환한다.
    if (sequence === -1) {
      const warnings: unknown = JSON.parse(this.getRun(jobId)?.warningsJson ?? "[]");
      if (Array.isArray(warnings)) {
        for (const warning of warnings) if (typeof warning === "string") yield warning;
      }
    }
  }

  getMetrics(jobId: string): Record<string, unknown> | null {
    const row = this.db
      .select()
      .from(backtestMetrics)
      .where(eq(backtestMetrics.jobId, jobId))
      .get();
    if (!row) return null;
    const { totalReturnPct, cagrPct, maxDrawdownPct, sharpe, winRate, tradeCount } = row;
    return { ...JSON.parse(row.metricsJson) as Record<string, unknown>, totalReturnPct, cagrPct, maxDrawdownPct, sharpe, winRate, tradeCount };
  }

  getMetricsSummary(jobId: string) {
    return this.db.select({
      totalReturnPct: backtestMetrics.totalReturnPct,
      cagrPct: backtestMetrics.cagrPct,
      maxDrawdownPct: backtestMetrics.maxDrawdownPct,
      sharpe: backtestMetrics.sharpe,
      winRate: backtestMetrics.winRate,
      tradeCount: backtestMetrics.tradeCount,
    }).from(backtestMetrics).where(eq(backtestMetrics.jobId, jobId)).get() ?? null;
  }

  /**
   * 알림 설명이 쓰는 수익률. `getMetrics` 는 metricsJson 을 통째로 파싱하니 값
   * 하나엔 과하다. 결과가 없으면 null — 0 을 돌려주면 "수익 0%" 로 읽힌다.
   */
  getTotalReturnPct(jobId: string): number | null {
    const row = this.db
      .select({ totalReturnPct: backtestMetrics.totalReturnPct })
      .from(backtestMetrics)
      .where(eq(backtestMetrics.jobId, jobId))
      .get();
    return row?.totalReturnPct ?? null;
  }

  /** 차트용 시리즈 — 서버 측 LTTB 다운샘플 (표시 전용) */
  getChartSeries(jobId: string) {
    const series = this.db
      .select({
        equityBlob: backtestSeries.equityBlob,
        drawdownBlob: backtestSeries.drawdownBlob,
      })
      .from(backtestSeries)
      .where(eq(backtestSeries.jobId, jobId))
      .get();
    const equity = decodeBacktestSeriesBlob(series?.equityBlob).map(
      ([tsMs, value]) => ({ tsMs, value }),
    );
    const drawdown = decodeBacktestSeriesBlob(series?.drawdownBlob).map(
      ([tsMs, value]) => ({ tsMs, value }),
    );
    const monthly = this.db
      .select()
      .from(backtestMonthlyReturns)
      .where(eq(backtestMonthlyReturns.jobId, jobId))
      .orderBy(
        asc(backtestMonthlyReturns.year),
        asc(backtestMonthlyReturns.month),
      )
      .all()
      .map((row) => ({
        year: row.year,
        month: row.month,
        returnPct: row.returnPct,
      }));
    const symbols = this.db
      .selectDistinct({ symbol: backtestTrades.symbol })
      .from(backtestTrades)
      .where(eq(backtestTrades.jobId, jobId))
      .orderBy(asc(backtestTrades.symbol))
      .all()
      .map((row) => row.symbol);

    return {
      equity: downsampleLttb(equity, CHART_MAX_POINTS),
      drawdown: downsampleLttb(drawdown, CHART_MAX_POINTS),
      monthly,
      symbols,
      totalEquityPoints: equity.length,
    };
  }

  getTrades(
    jobId: string,
    options: {
      limit: number;
      offset: number;
      symbol?: string;
      sort?: TradeSortKey;
      direction?: SortDirection;
    },
  ) {
    const conditions = [eq(backtestTrades.jobId, jobId)];
    if (options.symbol)
      conditions.push(eq(backtestTrades.symbol, options.symbol));
    const column = TRADE_SORT_COLUMNS[options.sort ?? DEFAULT_TRADE_SORT_KEY];
    const primary =
      (options.direction ?? DEFAULT_TRADE_SORT_DIRECTION) === "DESC"
        ? desc(column)
        : asc(column);
    const trades = this.db
      .select()
      .from(backtestTrades)
      .where(and(...conditions))
      // id 로 한 번 더 정렬한다 — 수량·보유기간·청산시각은 동률이 흔하고, 동률의 순서가
      // 정해지지 않으면 LIMIT/OFFSET 페이지 경계에서 같은 거래가 두 번 나오거나 빠진다.
      .orderBy(primary, asc(backtestTrades.id))
      .limit(options.limit)
      .offset(options.offset)
      .all();
    // 페이지네이션 UI 가 전체 페이지 수를 계산할 수 있게 필터 기준 총 건수를 함께 준다
    const total =
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(backtestTrades)
        .where(and(...conditions))
        .get()?.count ?? 0;
    return { trades, total };
  }

  /** 전체 결과 export (다운샘플 없음) */
  getFullExport(jobId: string) {
    const series = this.db
      .select({ equityBlob: backtestSeries.equityBlob })
      .from(backtestSeries)
      .where(eq(backtestSeries.jobId, jobId))
      .get();
    return {
      run: this.getRun(jobId),
      metrics: this.getMetrics(jobId),
      equityPoints: decodeBacktestSeriesBlob(series?.equityBlob).map(
        ([tsMs, equity]) => ({ tsMs, equity }),
      ),
      trades: this.db
        .select()
        .from(backtestTrades)
        .where(eq(backtestTrades.jobId, jobId))
        .orderBy(asc(backtestTrades.exitTsMs))
        .all(),
      monthlyReturns: this.db
        .select()
        .from(backtestMonthlyReturns)
        .where(eq(backtestMonthlyReturns.jobId, jobId))
        .orderBy(
          asc(backtestMonthlyReturns.year),
          asc(backtestMonthlyReturns.month),
        )
        .all(),
    };
  }
}
