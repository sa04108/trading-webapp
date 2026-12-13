import { describe, expect, it } from "vitest";
import type { BenchmarkComparison } from "../../src/shared/schemas/benchmark.js";
import { buildBenchmarkComparisonSeries } from "../../src/web/features/backtests/result-charts.js";

function makeComparison(
  benchmarkId: BenchmarkComparison["benchmarkId"],
  name: string,
  points: Array<{ date: string; value: number }>,
): BenchmarkComparison {
  return {
    benchmarkId,
    name,
    available: true,
    unavailableReason: null,
    totalReturnPct: points.at(-1)?.value ?? 0,
    maxDrawdownPct: 0,
    excessReturnPct: 0,
    points: points.map((p) => ({
      tsMs: Date.parse(`${p.date}T00:00:00Z`),
      value: p.value,
    })),
  };
}

describe("벤치마크 비교 차트 일자 정렬 및 툴팁 포맷", () => {
  it("분봉 백테스트의 KST 장중 시각을 일자별 마지막 평가액으로 묶어 일봉 벤치마크와 같은 행에 정렬한다", () => {
    const strategy = [
      { tsMs: Date.parse("2026-01-05T09:05:00+09:00"), value: 10_100_000 },
      { tsMs: Date.parse("2026-01-05T15:20:00+09:00"), value: 10_500_000 },
      { tsMs: Date.parse("2026-01-06T09:05:00+09:00"), value: 10_200_000 },
      { tsMs: Date.parse("2026-01-06T15:20:00+09:00"), value: 11_000_000 },
    ];
    const kospi = makeComparison("KOSPI", "코스피", [
      { date: "2026-01-05", value: 0 },
      { date: "2026-01-06", value: 2.5 },
    ]);

    const rows = buildBenchmarkComparisonSeries(strategy, [kospi], 10_000_000, {
      mode: "intraday",
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      tsMs: Date.parse("2026-01-05T00:00:00Z"),
      KOSPI: 0,
    });
    expect(rows[0]!.strategy).toBeCloseTo(5);
    expect(rows[1]).toMatchObject({
      tsMs: Date.parse("2026-01-06T00:00:00Z"),
      KOSPI: 2.5,
    });
    expect(rows[1]!.strategy).toBeCloseTo(10);
  });

  it("크립토 백테스트의 배타적 종료 시각(자정 00:00:00Z 포함)을 해당 거래일로 귀속해 벤치마크와 병합한다", () => {
    const strategy = [
      { tsMs: Date.parse("2026-01-05T12:00:00Z"), value: 10_200_000 },
      // 2026-01-05 마지막 봉(23:00~24:00Z)의 종료 시각은 2026-01-06T00:00:00Z
      { tsMs: Date.parse("2026-01-06T00:00:00Z"), value: 10_800_000 },
      { tsMs: Date.parse("2026-01-06T12:00:00Z"), value: 11_200_000 },
    ];
    const btc = makeComparison("BTC", "비트코인 (BTC)", [
      { date: "2026-01-05", value: 0 },
      { date: "2026-01-06", value: 4 },
    ]);

    const rows = buildBenchmarkComparisonSeries(strategy, [btc], 10_000_000, {
      mode: "crypto",
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]!.tsMs).toBe(Date.parse("2026-01-05T00:00:00Z"));
    expect(rows[0]!.strategy).toBeCloseTo(8);
    expect(rows[0]!.BTC).toBe(0);
    expect(rows[1]!.tsMs).toBe(Date.parse("2026-01-06T00:00:00Z"));
    expect(rows[1]!.strategy).toBeCloseTo(12);
    expect(rows[1]!.BTC).toBe(4);
  });

  it("일봉 전략이 다운샘플링된 장기 구간에서도 전략 날짜 기준으로 두 거래일 사이의 휴장 지수를 선형 보간한다", () => {
    const strategy = [
      { tsMs: Date.parse("2026-01-05T00:00:00Z"), value: 10_000_000 },
      // 2026-01-06은 LTTB로 전략에서 생략된 거래일이라고 가정
      { tsMs: Date.parse("2026-01-07T00:00:00Z"), value: 11_000_000 },
      { tsMs: Date.parse("2026-01-09T00:00:00Z"), value: 11_500_000 },
    ];
    const kospi = makeComparison("KOSPI", "코스피", [
      { date: "2026-01-05", value: 0 },
      { date: "2026-01-06", value: 1 },
      { date: "2026-01-07", value: 3 },
      { date: "2026-01-09", value: 5 },
    ]);
    // 2026-01-07은 미국 휴장일로 가정 — 2026-01-06(1.5)과 2026-01-08(4.5)의 중간값(3.0)이 보간되어야 한다.
    const sp500 = makeComparison("SP500", "S&P 500", [
      { date: "2026-01-05", value: 0 },
      { date: "2026-01-06", value: 1.5 },
      { date: "2026-01-08", value: 4.5 },
    ]);

    const rows = buildBenchmarkComparisonSeries(
      strategy,
      [kospi, sp500],
      10_000_000,
      { mode: "daily", strategyDownsampled: true },
    );

    expect(rows.map((r) => r.tsMs)).toEqual([
      Date.parse("2026-01-05T00:00:00Z"),
      Date.parse("2026-01-07T00:00:00Z"),
      Date.parse("2026-01-09T00:00:00Z"),
    ]);
    expect(rows[0]).toMatchObject({ strategy: 0, KOSPI: 0, SP500: 0 });
    expect(rows[1]!.strategy).toBeCloseTo(10);
    expect(rows[1]!.KOSPI).toBe(3);
    expect(rows[1]!.SP500).toBeCloseTo(3);
    // 마지막 실제 포인트(2026-01-08) 이후 구간은 선이 없으므로 비워 둔다.
    expect(rows[2]!.SP500).toBeUndefined();
  });

  it("두 거래일 사이의 휴장·주말 구간은 그래프 선상의 보간 값을 채우고, 첫 거래일 이전과 마지막 거래일 이후는 비워 둔다", () => {
    const strategy = [
      { tsMs: Date.parse("2026-01-05T00:00:00Z"), value: 10_000_000 },
      { tsMs: Date.parse("2026-01-07T00:00:00Z"), value: 10_600_000 },
    ];
    // BTC는 2026-01-04(일요일)부터 2026-01-08까지, 전략은 2026-01-05(0%)~2026-01-07(6%)만 존재
    const btc = makeComparison("BTC", "비트코인 (BTC)", [
      { date: "2026-01-04", value: 0 },
      { date: "2026-01-05", value: 2 },
      { date: "2026-01-06", value: 3.5 },
      { date: "2026-01-07", value: 5 },
      { date: "2026-01-08", value: 7 },
    ]);

    const rows = buildBenchmarkComparisonSeries(strategy, [btc], 10_000_000);

    expect(rows).toHaveLength(5);
    expect(rows[0]!.strategy).toBeUndefined();
    expect(rows[0]!.BTC).toBe(0);
    expect(rows[1]!.strategy).toBeCloseTo(0);
    expect(rows[1]!.BTC).toBe(2);
    // 2026-01-06은 2026-01-05(0%)와 2026-01-07(6%)의 정확히 중간이므로 3%
    expect(rows[2]!.strategy).toBeCloseTo(3);
    expect(rows[2]!.BTC).toBe(3.5);
    expect(rows[3]!.strategy).toBeCloseTo(6);
    expect(rows[3]!.BTC).toBe(5);
    expect(rows[4]!.strategy).toBeUndefined();
    expect(rows[4]!.BTC).toBe(7);
  });

  it("병합된 행이 maxPoints를 초과하면 행 단위로 균등 샘플링해 모든 시리즈 정렬을 유지한다", () => {
    const base = Date.parse("2026-01-01T00:00:00Z");
    const dayMs = 86_400_000;
    const strategy = Array.from({ length: 10 }, (_, i) => ({
      tsMs: base + i * dayMs,
      value: 10_000_000 * (1 + i * 0.01),
    }));
    const kospi = makeComparison(
      "KOSPI",
      "코스피",
      Array.from({ length: 10 }, (_, i) => ({
        date: new Date(base + i * dayMs).toISOString().slice(0, 10),
        value: i * 0.5,
      })),
    );

    const rows = buildBenchmarkComparisonSeries(strategy, [kospi], 10_000_000, {
      maxPoints: 4,
    });

    expect(rows).toHaveLength(4);
    expect(rows[0]!.tsMs).toBe(base);
    expect(rows.at(-1)!.tsMs).toBe(base + 9 * dayMs);
    for (const row of rows) {
      expect(typeof row.strategy).toBe("number");
      expect(typeof row.KOSPI).toBe("number");
    }
  });
});
