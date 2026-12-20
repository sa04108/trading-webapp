import { expect, test } from "@playwright/test";
import { login } from "./login";

const baseTs = Date.parse("2026-12-01T01:00:00Z");

function makeDetail(id: string, topN: number, totalReturnPct: number) {
  return {
    job: {
      id,
      status: "COMPLETED",
      strategyId: "cross-sectional-momentum",
      request: {
        strategyId: "cross-sectional-momentum",
        parameters: { formationDays: 252, topN },
        universeRule: {
          markets: ["KOSPI"],
          stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }],
          rebalanceInterval: { unit: "MONTH", value: 1 },
        },
        timeframe: "1d",
        period: { from: "2024-01-02", to: "2025-12-30" },
        capital: { initialCash: 100_000_000, currency: "KRW" },
        execution: {
          fillTiming: "NEXT_BAR_OPEN",
          commissionProfileId: "krx-default",
          slippageProfileId: "bps-5",
        },
        risk: { maxPositions: 40, maxPositionWeightPercent: 10 },
        randomSeed: 42,
      },
      progressBars: null,
      totalBars: null,
      progressLabel: null,
      error: null,
      createdAtMs: baseTs,
      startedAtMs: baseTs,
      completedAtMs: baseTs + 60_000,
      cloneSourceJobId: null,
    },
    run: {
      strategyId: "cross-sectional-momentum",
      strategyVersion: "3.0.0",
      strategySourceHash: "abc123",
      parameterJson: "{}",
      universeHash: "uni123",
      universeJson: "[]",
      engineVersion: "1.0.0",
      feeModelVersion: "krx-default@1",
      slippageModelVersion: "bps-5@1",
      randomSeed: 42,
      gitCommitSha: "deadbeef",
      warningsJson: null,
      openPositionsJson: null,
      startedAtMs: baseTs,
      completedAtMs: baseTs + 60_000,
    },
    metrics: {
      initialCash: 100_000_000,
      finalEquity: 100_000_000 * (1 + totalReturnPct / 100),
      totalReturnPct,
      cagrPct: totalReturnPct / 2,
      maxDrawdownPct: -10,
      maxDrawdownDurationMs: 86_400_000,
      volatilityPct: 15,
      sharpe: 1.2,
      sortino: 1.5,
      calmar: 0.8,
      winRate: 55,
      profitFactor: 1.4,
      avgWin: 100_000,
      avgLoss: -50_000,
      maxConsecutiveWins: 4,
      maxConsecutiveLosses: 2,
      tradeCount: 120,
      avgHoldingTimeMs: 86_400_000,
      maxConcurrentPositions: 20,
      totalCommission: 10_000,
      totalTax: 20_000,
      totalSlippage: 5_000,
    },
    provenancePin: null,
    universeRebalancing: [],
  };
}

// 모바일 가로 스크롤 시 섹션 제목 행(차이 항목·성과·동일 항목)이 왼쪽으로 밀려 사라지는 회귀를 잡는다.
test("백테스트 비교 표를 오른쪽으로 스크롤해도 섹션 제목이 왼쪽 가장자리에 고정된다", async ({ page }) => {
  await login(page);
  const items = [
    makeDetail("cmp-1", 10, 22),
    makeDetail("cmp-2", 15, 25),
    makeDetail("cmp-3", 20, 18),
    makeDetail("cmp-4", 25, 31),
  ];

  for (const item of items) {
    await page.route(`**/api/v1/backtests/${item.job.id}`, (route) =>
      route.fulfill({ json: item }),
    );
    await page.route(`**/api/v1/backtests/${item.job.id}/series`, (route) =>
      route.fulfill({
        json: {
          equity: [
            { tsMs: Date.parse("2024-01-02T00:00:00Z"), value: 100_000_000 },
            { tsMs: Date.parse("2025-12-30T00:00:00Z"), value: item.metrics.finalEquity },
          ],
          benchmark: [],
          drawdown: [],
          monthly: [],
          symbols: [],
          totalEquityPoints: 2,
        },
      }),
    );
  }
  await page.route("**/api/v1/strategies/cross-sectional-momentum/schema", (route) =>
    route.fulfill({
      json: {
        schema: {
          properties: {
            formationDays: { title: "수익률 측정 기간 (봉 수)" },
            topN: { title: "보유 종목 수" },
          },
        },
      },
    }),
  );

  await page.goto("/backtests/compare?ids=cmp-1,cmp-2,cmp-3,cmp-4");
  const table = page.getByRole("table", { name: "백테스트 파라미터 비교" });
  await expect(table).toBeVisible();

  const container = table.locator("..");
  const metrics = await container.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));

  // 데스크톱처럼 가로 오버플로우가 없는 뷰포트에서는 스크롤 고정 검증 대상이 아니므로 모바일 오버플로우 구간만 검증한다.
  if (metrics.scrollWidth <= metrics.clientWidth) return;

  const sectionLocators = [
    table.getByText("차이 항목 (1)"),
    table.getByText("성과", { exact: true }),
    table.getByText(/^동일 항목 \(\d+\)$/),
  ];

  const containerBox = await container.boundingBox();
  expect(containerBox).not.toBeNull();
  const beforeX = await Promise.all(
    sectionLocators.map(async (loc) => {
      const box = await loc.boundingBox();
      expect(box).not.toBeNull();
      return box!.x;
    }),
  );

  const scrolled = await container.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft;
  });
  expect(scrolled).toBeGreaterThan(50);

  for (let i = 0; i < sectionLocators.length; i += 1) {
    const afterBox = await sectionLocators[i]!.boundingBox();
    expect(afterBox).not.toBeNull();
    // 가로로 끝까지 스크롤해도 섹션 제목이 왼쪽으로 밀리지 않고 컨테이너 좌측 가장자리에 그대로 남는다.
    expect(Math.abs(afterBox!.x - beforeX[i]!)).toBeLessThanOrEqual(2);
    expect(afterBox!.x).toBeGreaterThanOrEqual(containerBox!.x);
  }
});

test("기준 결과 1건으로 진입하면 유사 결과를 불러오고 플로우·성과 도형·자산 곡선 탭을 전환한다", async ({ page }) => {
  await login(page);
  const items = [
    makeDetail("anc-1", 15, 42.5),
    makeDetail("sim-1", 20, 48.1),
    makeDetail("sim-2", 10, 31.4),
  ];

  await page.route("**/api/v1/backtests/anc-1/similar?*", (route) =>
    route.fulfill({
      json: {
        anchorId: "anc-1",
        items: [
          {
            id: "sim-1",
            similarityPct: 94.2,
            breakdown: { period: 100, strategy: 88, target: 100, execution: 100 },
          },
          {
            id: "sim-2",
            similarityPct: 86.5,
            breakdown: { period: 100, strategy: 61, target: 100, execution: 100 },
          },
        ],
      },
    }),
  );

  for (const item of items) {
    await page.route(`**/api/v1/backtests/${item.job.id}`, (route) =>
      route.fulfill({ json: item }),
    );
    await page.route(`**/api/v1/backtests/${item.job.id}/series`, (route) =>
      route.fulfill({
        json: {
          equity: [
            { tsMs: Date.parse("2024-01-02T00:00:00Z"), value: 100_000_000 },
            { tsMs: Date.parse("2025-12-30T00:00:00Z"), value: item.metrics.finalEquity },
          ],
          benchmark: [],
          drawdown: [],
          monthly: [],
          symbols: [],
          totalEquityPoints: 2,
        },
      }),
    );
  }
  await page.route("**/api/v1/strategies/cross-sectional-momentum/schema", (route) =>
    route.fulfill({
      json: {
        schema: {
          properties: {
            formationDays: { title: "수익률 측정 기간 (봉 수)" },
            topN: { title: "보유 종목 수" },
          },
        },
      },
    }),
  );

  await page.goto("/backtests/compare?anchor=anc-1");
  await expect(page.getByText("기준 1 + 유사 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "유사도 측정 근거" })).toBeVisible();
  await expect(page.getByRole("img", { name: "설정에서 성과로 이어지는 평행 좌표 플로우 차트" })).toBeVisible();

  // 범례 칩·플로우 선 호버/클릭 시 하단 비교 표의 Y 위치가 움직이지 않고, 해제 시 즉시 노란색 배경으로 복귀해야 한다.
  const table = page.getByRole("table", { name: "백테스트 파라미터 비교" });
  const beforeTableY = (await table.boundingBox())!.y;
  const diffCell = page.locator('tr[data-diff-row="true"] td').nth(2);
  await expect(diffCell).toHaveClass(/bg-amber-500\/10/);
  const simChip = page.getByRole("button", { name: /유사 94%/ });
  await simChip.hover();
  await expect(diffCell).toHaveClass(/bg-primary\/10/);
  expect(Math.abs((await table.boundingBox())!.y - beforeTableY)).toBeLessThanOrEqual(1);
  await page.mouse.move(1, 1);
  await expect(diffCell).toHaveClass(/bg-amber-500\/10/);
  await expect(diffCell).not.toHaveClass(/bg-primary\/10/);
  expect(Math.abs((await table.boundingBox())!.y - beforeTableY)).toBeLessThanOrEqual(1);

  // 클릭 토글(모바일 터치 포함) 시에도 하단 비교 표가 흔들리지 않는다.
  await simChip.click();
  await expect(diffCell).toHaveClass(/bg-primary\/10/);
  expect(Math.abs((await table.boundingBox())!.y - beforeTableY)).toBeLessThanOrEqual(1);
  await simChip.click();
  await expect(diffCell).toHaveClass(/bg-amber-500\/10/);

  await page.getByRole("tab", { name: "성과 도형" }).click();
  await expect(page.getByRole("img", { name: "성과 균형 레이더 도형 차트" })).toBeVisible();
  const scatter = page.getByRole("img", { name: "수익률 대 MDD 산점도 차트" });
  await expect(scatter).toBeVisible();
  await expect(page.getByText("최대 낙폭")).toHaveCount(0);
  await expect(page.getByText("MDD 방어")).toHaveCount(0);

  // 산점도 점 호버 시 sharpeSize가 아니라 실제 Sharpe·MDD·수익률을 표시한다.
  await scatter.locator("g.cursor-pointer").first().hover();
  const scatterStatus = scatter.locator("..").getByRole("status");
  await expect(scatterStatus).toContainText("Sharpe");
  await expect(scatterStatus).toContainText("1.20");
  await expect(scatterStatus).not.toContainText("sharpeSize");

  await page.getByRole("tab", { name: "자산 곡선" }).click();
  await expect(page.getByRole("img", { name: "비교 실행들의 누적 수익률 자산 곡선 오버레이 차트" })).toBeVisible();
  await page.getByRole("button", { name: "경과 일수 (Day 0)" }).click();
  await expect(page.getByRole("img", { name: "비교 실행들의 누적 수익률 자산 곡선 오버레이 차트" })).toBeVisible();
});
