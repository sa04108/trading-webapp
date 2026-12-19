import { expect, test } from "@playwright/test";
import { login } from "./login";

const id = "comparison-result";
const request = {
  strategyId: "cross-sectional-momentum", parameters: {},
  universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 10 }], rebalanceInterval: { unit: "MONTH", value: 1 } },
  period: { from: "2023-01-01", to: "2024-01-01" }, capital: { initialCash: 10000000, currency: "KRW" },
  execution: { fillTiming: "NEXT_BAR_OPEN", commissionProfileId: "kr-equity-default", slippageProfileId: "fixed-5bps" }, risk: { maxPositions: 5 }, randomSeed: 42,
  benchmarkId: "KOSPI",
};
const metrics = { initialCash: 10000000, finalEquity: 11000000, totalReturnPct: 10, cagrPct: 3, maxDrawdownPct: -5, sharpe: 1, tradeCount: 12, winRate: 50, totalCommission: 100, totalTax: 100, totalSlippage: 100 };
const first = Date.parse("2023-01-02T00:00:00Z"), last = Date.parse("2023-12-29T00:00:00Z");

// 결과 UI가 과거 pin을 선택으로 복원하거나 비교 실패 때문에 원래 결과를 숨기는 회귀를 잡는다.
test("완료 결과에서 여러 지수 선택을 저장하고 비교 실패를 격리한다", async ({ page }) => {
  await login(page);
  let selected: string[] = [];
  let failLoad = true;
  let failNextRefresh = false;
  let failedRefresh = false;
  let failSave = false;
  let attempts = 0;
  const backfill = { benchmarkId: null, state: "IDLE", from: null, to: null, cursorDate: null, error: null };
  await page.route(`**/api/v1/backtests/${id}`, (route) => route.fulfill({ json: {
    job: { id, status: "COMPLETED", request, strategyId: request.strategyId, createdAtMs: first, completedAtMs: last, cloneSourceJobId: null, error: null },
    run: null, metrics, benchmark: { name: "과거 벤치마크", available: true, totalReturnPct: 99, excessReturnPct: -89 }, provenancePin: null, universeRebalancing: [],
  } }));
  await page.route(`**/api/v1/backtests/${id}/series`, (route) => route.fulfill({ json: { equity: [{ tsMs: first, value: 10000000 }, { tsMs: last, value: 11000000 }], benchmark: [{ tsMs: first, value: 100 }], drawdown: [], monthly: [], symbols: [], totalEquityPoints: 2 } }));
  await page.route(`**/api/v1/backtests/${id}/trades?**`, (route) => route.fulfill({ json: { trades: [], total: 0 } }));
  await page.route(`**/api/v1/backtests/${id}/benchmarks`, (route) => {
    if (route.request().method() === "PATCH") {
      if (failSave) {
        failSave = false;
        return route.fulfill({ status: 503, json: { error: "선택 저장 실패" } });
      }
      selected = route.request().postDataJSON().benchmarkIds;
      if (!failedRefresh && selected.length === 1 && selected[0] === "KOSPI") failNextRefresh = true;
      return route.fulfill({ json: { benchmarkIds: selected } });
    }
    if (failLoad || failNextRefresh) {
      if (failNextRefresh) { failNextRefresh = false; failedRefresh = true; }
      return route.fulfill({ status: 503, json: { error: "비교 조회 실패" } });
    }
    return route.fulfill({ json: { benchmarkIds: selected, backfill, comparisons: selected.map((benchmarkId) => benchmarkId === "KOSPI" ? {
      benchmarkId, name: "코스피", available: true, unavailableReason: null, totalReturnPct: 4, maxDrawdownPct: -3, excessReturnPct: 6, points: [{ tsMs: first, value: 0 }, { tsMs: last, value: 4 }],
    } : { benchmarkId, name: "S&P 500", available: false, unavailableReason: "기간 데이터가 없습니다", totalReturnPct: null, maxDrawdownPct: null, excessReturnPct: null, points: [] }) } });
  });
  await page.route("**/api/v1/benchmarks/backfill", (route) => {
    attempts++;
    expect(route.request().postDataJSON()).toEqual({ benchmarkId: "SP500", from: request.period.from, to: request.period.to });
    return route.fulfill(attempts === 1 ? { status: 503, json: { error: "수집 실패" } } : { json: { ...backfill, state: "RUNNING", benchmarkId: "SP500" } });
  });
  await page.goto(`/backtests/${id}`);
  await expect(page.getByText("누적 수익률", { exact: true })).toBeVisible();
  await expect(page.getByText("Sharpe", { exact: true }).locator("..").locator("p").nth(1)).toHaveClass(/text-gain/);
  await expect(page.getByText("비교 조회 실패")).toBeVisible();
  await expect(page.getByText("과거 벤치마크")).toHaveCount(0);
  // 벤치마크 조회가 실패해도 자산 곡선 차트 자체는 정상 표시되어야 한다.
  await expect(page.getByRole("img", { name: /^자산 곡선 차트/ })).toBeVisible();
  failLoad = false;
  await page.getByRole("button", { name: "다시 시도" }).click();
  await expect(page.getByRole("checkbox", { name: "코스피", exact: true })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "코스피", exact: true }).check();
  await expect(page.getByText("비교 조회 실패")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "코스피", exact: true })).toBeChecked();
  await page.getByRole("checkbox", { name: "S&P 500", exact: true }).check();
  await expect.poll(() => selected).toEqual(["KOSPI", "SP500"]);
  // 벤치마크 비교 활성 시 별도 차트를 띄우지 않고 자산 곡선 차트 자리에 비교 차트 1개만 표시한다.
  await expect(page.getByRole("img", { name: "전략과 선택한 벤치마크 수익률 비교 차트" })).toBeVisible();
  await expect(page.getByRole("img", { name: /^자산 곡선 차트/ })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "코스피 비교" })).toContainText("초과 수익률 +6.00%p");
  const unavailable = page.getByRole("region", { name: "S&P 500 비교" });
  await expect(unavailable).toContainText("기간 데이터가 없습니다");
  // 수동 수집 버튼 없이 누락된 지수에 대해 자동으로 수집을 시도하고, 실패 시 다시 시도 버튼만 노출한다.
  await expect(unavailable.getByRole("button", { name: "비교 데이터 수집" })).toHaveCount(0);
  await expect.poll(() => attempts).toBe(1);
  await expect(unavailable).toContainText("수집 실패");
  await expect(page.getByText("누적 수익률", { exact: true })).toBeVisible();
  await unavailable.getByRole("button", { name: "다시 시도" }).click();
  await expect.poll(() => attempts).toBe(2);
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "코스피", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "S&P 500", exact: true })).toBeChecked();
  // 저장 실패 시 낙관적으로 해제한 체크를 실제 저장된 선택으로 돌려야 한다.
  failSave = true;
  await page.getByRole("checkbox", { name: "코스피", exact: true }).uncheck();
  await expect(page.getByText("선택 저장 실패")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "코스피", exact: true })).toBeChecked();
  expect(selected).toEqual(["KOSPI", "SP500"]);
  await page.getByRole("checkbox", { name: "코스피", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "S&P 500", exact: true }).uncheck();
  await expect.poll(() => selected).toEqual([]);
  await page.reload();
  await expect(page.getByText("선택한 비교 지수가 없습니다.")).toBeVisible();
  // 비교 지수를 모두 해제하면 단일 자산 곡선 차트로 돌아간다.
  await expect(page.getByRole("img", { name: /^자산 곡선 차트/ })).toBeVisible();
  await expect(page.getByRole("img", { name: "전략과 선택한 벤치마크 수익률 비교 차트" })).toHaveCount(0);
});

test("데이터 벤치마크 화면 진입 시 누락된 기간 데이터를 수동 버튼 없이 자동으로 수집한다", async ({ page }) => {
  await login(page);
  let collected = false;
  const backfillRequests: Array<{ benchmarkId: string; from: string; to: string }> = [];

  await page.route(/\/api\/v1\/benchmarks\?/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const benchmarkId = query.get("benchmarkId") ?? "KOSPI";
    const from = query.get("from") ?? "";
    const to = query.get("to") ?? "";
    return route.fulfill({
      json: collected
        ? {
            benchmarkId,
            points: [
              { date: from, close: 2500 },
              { date: to, close: 2625 },
            ],
            covered: true,
            backfill: { benchmarkId, state: "IDLE", cursorDate: null, from, to, error: null },
          }
        : {
            benchmarkId,
            points: [],
            covered: false,
            backfill: { benchmarkId: null, state: "IDLE", cursorDate: null, from: null, to: null, error: null },
          },
    });
  });

  await page.route("**/api/v1/benchmarks/backfill", (route) => {
    const body = route.request().postDataJSON() as { benchmarkId: string; from: string; to: string };
    backfillRequests.push(body);
    collected = true;
    return route.fulfill({
      status: 202,
      json: { benchmarkId: body.benchmarkId, state: "RUNNING", cursorDate: body.from, from: body.from, to: body.to, error: null },
    });
  });

  await page.goto("/datasets/benchmarks");
  await expect(page.getByRole("button", { name: "기간 수집" })).toHaveCount(0);
  await expect.poll(() => backfillRequests.length).toBe(1);
  expect(backfillRequests[0]!.benchmarkId).toBe("KOSPI");
  await expect(page.getByRole("img", { name: "코스피 종가 차트" })).toBeVisible();
});

// 단위 테스트는 Recharts 툴팁의 실제 호버/터치 렌더링을 검증하지 못한다.
test("벤치마크 비교 차트 호버 시 같은 날짜의 모든 지수를 함께 표시하고 휴장 지수는 그래프 선상 수치를 표시한다", async ({ page }, testInfo) => {
  await login(page);
  const d1 = Date.parse("2023-01-02T00:00:00Z");
  const d2 = Date.parse("2023-01-03T00:00:00Z");
  const d3 = Date.parse("2023-01-04T00:00:00Z");
  const backfill = { benchmarkId: null, state: "IDLE", from: null, to: null, cursorDate: null, error: null };

  await page.route(`**/api/v1/backtests/${id}`, (route) => route.fulfill({ json: {
    job: { id, status: "COMPLETED", request, strategyId: request.strategyId, createdAtMs: d1, completedAtMs: d3, cloneSourceJobId: null, error: null },
    run: null, metrics, benchmark: null, provenancePin: null, universeRebalancing: [],
  } }));
  await page.route(`**/api/v1/backtests/${id}/series`, (route) => route.fulfill({ json: {
    equity: [
      { tsMs: d1, value: 10_000_000 },
      { tsMs: d2, value: 10_500_000 },
      { tsMs: d3, value: 11_000_000 },
    ],
    benchmark: [],
    drawdown: [],
    monthly: [],
    symbols: [],
    totalEquityPoints: 3,
  } }));
  await page.route(`**/api/v1/backtests/${id}/trades?**`, (route) => route.fulfill({ json: { trades: [], total: 0 } }));
  await page.route(`**/api/v1/backtests/${id}/benchmarks`, (route) => route.fulfill({ json: {
    benchmarkIds: ["KOSPI", "SP500"],
    backfill,
    comparisons: [
      {
        benchmarkId: "KOSPI",
        name: "코스피",
        available: true,
        unavailableReason: null,
        totalReturnPct: 4,
        maxDrawdownPct: 0,
        excessReturnPct: 6,
        points: [
          { tsMs: d1, value: 0 },
          { tsMs: d2, value: 2 },
          { tsMs: d3, value: 4 },
        ],
      },
      {
        benchmarkId: "SP500",
        name: "S&P 500",
        available: true,
        unavailableReason: null,
        totalReturnPct: 6,
        maxDrawdownPct: 0,
        excessReturnPct: 4,
        // d2(2023-01-03)에는 S&P 500 가격이 없는 휴장일로 가정
        points: [
          { tsMs: d1, value: 0 },
          { tsMs: d3, value: 6 },
        ],
      },
    ],
  } }));

  await page.goto(`/backtests/${id}`);
  const chart = page.getByRole("img", { name: "전략과 선택한 벤치마크 수익률 비교 차트" });
  await expect(chart).toBeVisible();
  const surface = chart.getByRole("application");
  await expect(surface).toBeVisible();
  await surface.scrollIntoViewIfNeeded();
  const box = await surface.boundingBox();
  expect(box).not.toBeNull();
  const inspectAt = async (xRatio: number) => {
    const x = box!.x + box!.width * xRatio;
    const y = box!.y + box!.height * 0.5;
    if (testInfo.project.use.hasTouch) {
      await page.touchscreen.tap(x, y);
    } else {
      await page.mouse.move(x, y);
    }
  };

  // 가운데(2023-01-03) 호버/터치: 전략·코스피는 당일 수익률, 휴장인 S&P 500은 0%~6% 선상의 보간값(3.00%)으로 표시되어야 한다.
  await inspectAt(0.52);
  const tooltip = chart.locator(".recharts-default-tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("2023-01-03");
  await expect(tooltip).toContainText("전략: 5.00%");
  await expect(tooltip).toContainText("코스피: 2.00%");
  await expect(tooltip).toContainText("S&P 500: 3.00%");

  // 오른쪽 끝(2023-01-04) 호버/터치: 세 시리즈 모두 실제 수익률로 함께 표시되어야 한다.
  await inspectAt(0.95);
  await expect(tooltip).toContainText("2023-01-04");
  await expect(tooltip).toContainText("전략: 10.00%");
  await expect(tooltip).toContainText("S&P 500: 6.00%");
  await expect(tooltip).toContainText("코스피: 4.00%");
});
