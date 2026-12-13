import { expect, test, type Locator, type Page } from "@playwright/test";
import { login } from "./login";
import type { TradingArtifact, TradingSnapshot } from "../../src/shared/schemas/trading";

const snapshot: TradingSnapshot = {
  revision: 17,
  deployment: null,
  dataPreparation: null,
  paperCapital: { initialCashKrw: 100_000_000, canEdit: true },
  broker: {
    provider: "PAPER",
    configured: true,
    accounts: [],
    selectedAccountId: "PAPER",
    lastSyncAtMs: null,
    error: null,
  },
  account: null,
  performance: null,
  positions: [],
  orders: [],
  events: [],
  blockers: [],
};

async function mockPresetList(page: Page, id = "deployment-a") {
  await page.route("**/api/v1/trading/presets", route => route.fulfill({ json: { presets: [{ id, title: "검증 계좌", status: "INACTIVE", createdAtMs: 1 }], archived: [], defaultAccountPresetId: id } }));
}

async function expectResponsiveGroups(page: Page, dialog: Locator, first: string, second: string) {
  const a = await dialog.getByRole("heading", { name: first, exact: true }).boundingBox();
  const b = await dialog.getByRole("heading", { name: second, exact: true }).boundingBox();
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  if (page.viewportSize()!.width >= 1024) {
    expect(b!.x).toBeGreaterThan(a!.x + a!.width);
    expect(b!.y).toBeLessThan(a!.y + a!.height);
    expect(a!.y).toBeLessThan(b!.y + b!.height);
  } else {
    expect(b!.y).toBeGreaterThan(a!.y + a!.height);
    expect(b!.x).toBeLessThan(a!.x + a!.width);
    expect(a!.x).toBeLessThan(b!.x + b!.width);
  }
}

// 모달을 연 뒤 주기적인 상태 조회가 작성 중인 설정을 덮지 않아야 한다.
test("전략이 외부에서 교체되어도 초안을 유지하고 명시적 새로 불러오기 뒤 저장한다", async ({ page }) => {
  await login(page);
  await mockPresetList(page);
  await page.clock.install();
  const artifact: TradingArtifact = { strategyId: "range-breakout", name: "전략", description: "검증용",
    version: "1", artifactHash: "a".repeat(64), executionVersion: "b".repeat(64), latest: true,
    parameterSchema: { type: "object", properties: {} } };
  let current: TradingSnapshot = { ...snapshot, deployment: {
    id: "deployment-a", strategyId: artifact.strategyId, name: artifact.name, version: artifact.version,
    artifactHash: artifact.artifactHash, status: "INACTIVE", parameters: {},
    universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } },
    timeframe: "1d", budgetKrw: 10_000_000, maxPositions: 10, maxPositionPercent: 10,
    dailyLossLimitPercent: 3, maxOrderKrw: 1_000_000, maxSlippageBps: 50, randomSeed: 42,
    sourceJobId: null, createdAtMs: 1, updatedAtMs: 1, activatedAtMs: null, lastDecisionAtMs: null,
    lastError: null, activity: "대기", latestArtifactHash: artifact.artifactHash, latestVersion: artifact.version,
  } };
  let reads = 0;
  await page.route("**/api/v1/trading", (route) => { reads++; return route.fulfill({ json: current }); });
  await page.route("**/api/v1/trading/strategies", (route) => route.fulfill({ json: { strategies: [artifact] } }));
  let saved: unknown;
  await page.route("**/api/v1/trading/strategy", (route) => {
    const body = route.request().postDataJSON();
    saved = { method: route.request().method(), body };
    current = { ...current, revision: current.revision + 1, paperCapital: { initialCashKrw: body.initialCashKrw ?? current.paperCapital!.initialCashKrw, canEdit: current.paperCapital!.canEdit } };
    return route.fulfill({ json: current });
  });
  await page.goto("/trading");
  await expect(page.getByText(/초기 모의자금 100,000,000원/)).toBeVisible();
  await page.getByRole("button", { name: "모의투자 설정" }).click();
  const capital = page.getByLabel("초기 모의자금 (원)", { exact: true });
  const dialog = page.getByRole("dialog", { name: "모의투자 설정" });
  await expect(dialog.getByLabel("유니버스 시장")).toHaveText("코스피");
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const save = dialog.getByRole("button", { name: "설정 저장", exact: true });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await expectResponsiveGroups(page, dialog, "1. 전략 및 파라미터", "3. 자금 · 체결 및 리스크");
  await dialog.getByLabel("난수 시드").scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(capital).toHaveValue("100000000");
  await capital.fill("150000000");
  const budget = page.getByLabel("운용 예산 (원)", { exact: true });
  await expect(budget).toHaveValue("10000000");
  await budget.fill("27000000");
  const before = reads;
  await page.clock.runFor(5_100);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(budget).toHaveValue("27000000");
  await expect(capital).toHaveValue("150000000");
  current = { ...current, revision: 18, deployment: { ...current.deployment!, id: "deployment-b", budgetKrw: 30_000_000 } };
  await page.clock.runFor(5_100);
  await expect(page.getByRole("alert")).toContainText("최신 설정을 불러온 뒤 다시 저장해 주세요");
  await expect(budget).toHaveValue("27000000");
  await expect(page.getByRole("button", { name: "설정 저장", exact: true })).toBeDisabled();
  expect(saved).toBeUndefined();
  await page.getByRole("button", { name: "최신 설정 불러오기", exact: true }).click();
  await expect(budget).toHaveValue("30000000");
  await expect(capital).toHaveValue("100000000");
  await capital.fill("150000000");
  await budget.fill("31000000");
  await page.getByRole("button", { name: "설정 저장", exact: true }).click();
  await expect.poll(() => saved).toMatchObject({ method: "PUT", body: { budgetKrw: 31_000_000, initialCashKrw: 150_000_000, expectedRevision: 18 } });
  await expect(page.getByText(/초기 모의자금 150,000,000원/)).toBeVisible();
  current = { ...current, paperCapital: { initialCashKrw: 150_000_000, canEdit: false } };
  await page.clock.runFor(5_100);
  await page.getByRole("button", { name: "모의투자 설정" }).click();
  await expect(capital).toBeDisabled();
  await expect(page.getByText("진행 중인 주문이 있거나 첫 체결 이후에는 초기 모의자금을 변경할 수 없습니다.")).toBeVisible();
  await expect(budget).toBeEnabled();
  await budget.fill("32000000");
  await page.getByRole("button", { name: "설정 저장", exact: true }).click();
  await expect.poll(() => saved).toMatchObject({ body: { budgetKrw: 32_000_000 } });
  expect((saved as { body: Record<string, unknown> }).body).not.toHaveProperty("initialCashKrw");
});

test("자동 매매는 양방향 확인 후 전환하고 ON에서는 설정을 잠근다", async ({ page }) => {
  await login(page);
  await mockPresetList(page);
  const artifact: TradingArtifact = { strategyId: "range-breakout", name: "전략", description: "검증용", version: "1", artifactHash: "a".repeat(64), executionVersion: "b".repeat(64), latest: true, parameterSchema: { type: "object", properties: {} } };
  let current: TradingSnapshot = { ...snapshot, deployment: {
    id: "deployment-a", strategyId: artifact.strategyId, name: artifact.name, version: artifact.version, artifactHash: artifact.artifactHash, status: "INACTIVE", parameters: {}, universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } }, timeframe: "1d", budgetKrw: 10_000_000, maxPositions: 10, maxPositionPercent: 10, dailyLossLimitPercent: 3, maxOrderKrw: 1_000_000, maxSlippageBps: 50, randomSeed: 42, sourceJobId: null, createdAtMs: 1, updatedAtMs: 1, activatedAtMs: null, lastDecisionAtMs: null, lastError: null, activity: "대기", latestArtifactHash: artifact.artifactHash, latestVersion: artifact.version,
  } };
  await page.route("**/api/v1/trading", (route) => route.fulfill({ json: current }));
  await page.route("**/api/v1/trading/strategies", (route) => route.fulfill({ json: { strategies: [{ ...artifact, latest: false }, { ...artifact, version: "2", artifactHash: "c".repeat(64) }] } }));
  let writes = 0;
  await page.route("**/api/v1/trading/activate", (route) => {
    expect(route.request().headers().prefer).toBe("respond-async");
    writes++;
    current = { ...current, toggleJob: { id: "trading-toggle:accepted", action: "activate", status: "RUNNING", message: "계좌와 전략 실행 데이터를 확인하고 있습니다." } };
    return route.fulfill({ status: 202, json: current });
  });
  await page.route("**/api/v1/trading/deactivate", (route) => { writes++; current = { ...current, revision: 19, paperCapital: { ...current.paperCapital!, canEdit: true }, deployment: { ...current.deployment!, status: "INACTIVE" } }; return route.fulfill({ json: current }); });
  await page.goto("/trading");
  await expect(page.getByText("계좌 연결")).toHaveCount(0);
  await expect(page.getByText("호환되는 전략 버전은 활성화할 때와 다음 실행 전에 자동 적용됩니다.")).toBeVisible();
  await page.getByRole("button", { name: "전략 버전 업데이트", exact: true }).click();
  const versionDialog = page.getByRole("dialog", { name: "전략 버전 업데이트" });
  await expect(versionDialog).toContainText("1 → 2");
  await expect(versionDialog.getByRole("button", { name: "전략 버전 업데이트" })).toBeEnabled();
  await versionDialog.getByRole("button", { name: "취소" }).click();
  await page.getByRole("button", { name: "자동 매매 OFF" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("모의 자동 매매");
  const onColor = await page.getByRole("alertdialog").evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "켜기", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "계좌와 전략 실행 데이터" })).toBeVisible();
  await page.getByRole("button", { name: "자동 매매 켜기 취소" }).click();
  await expect(page.getByRole("alertdialog").getByRole("button", { name: "끄기", exact: true })).toBeEnabled();
  await page.getByRole("alertdialog").getByRole("button", { name: "취소", exact: true }).click();
  await page.getByRole("status").getByRole("link", { name: "작업 목록" }).click();
  await expect(page).toHaveURL(/\/jobs$/);
  current = { ...current, revision: 18, toggleJob: null, paperCapital: { ...current.paperCapital!, canEdit: false }, deployment: { ...current.deployment!, status: "ACTIVE" } };
  await page.goto("/trading");
  await expect(page.getByRole("button", { name: "자동 매매 ON" })).toBeVisible();
  await page.getByRole("button", { name: "모의투자 설정" }).click();
  await expect(page.getByLabel("운용 예산 (원)", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("초기 모의자금 (원)", { exact: true })).toBeDisabled();
  await expect(page.getByText("자동매매 OFF 상태에서 변경할 수 있습니다.")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "자동 매매 ON" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("자동으로 매도하지 않습니다");
  const offColor = await page.getByRole("alertdialog").evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(offColor).not.toBe(onColor);
  expect(writes).toBe(1);
  await page.getByRole("button", { name: "끄기", exact: true }).click();
  await expect(page.getByRole("button", { name: "자동 매매 OFF" })).toBeVisible();
});

test("보유 종목에서 시세와 제공 시각을 확인한다", async ({ page }) => {
  await login(page);
  await mockPresetList(page);
  await page.clock.install();
  const current = { ...snapshot, positions: [{ symbol: "005930", name: "삼성전자", quantity: 1, availableQuantity: 1, averagePrice: 70000, price: 71000, marketValue: 71000, unrealizedPnl: 1000, returnPercent: 1.43, deploymentId: null }] };
  await page.route("**/api/v1/trading", (route) => route.fulfill({ json: current }));
  await page.route("**/api/v1/trading/strategies", (route) => route.fulfill({ json: { strategies: [] } }));
  let quotes = 0;
  await page.route("**/api/v1/trading/quotes/005930", (route) => { quotes++; return route.fulfill({ json: { symbol: "005930", price: 72000, timestampMs: 1700000000000 } }); });
  await page.route("**/api/v1/intraday/chart?*", (route) => route.fulfill({ json: { symbol: "005930", timeframe: "5m", bars: [{ endMs: 1699920300000, open: 70000, high: 71000, low: 69000, close: 70500, volume: 10000 }], totalBars: 1, truncated: false, revision: "1", gaps: [] } }));
  await page.goto("/trading");
  await page.getByRole("button", { name: "삼성전자 (005930)" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("72,000원");
  await expect(dialog).toContainText("제공 시각");
  await expect(dialog).toContainText("오래된 시세");
  await expect(dialog).toContainText("이전에 수집된 시세");
  await expect(dialog.getByRole("img", { name: /가격 캔들/ })).toBeVisible();
  const before = quotes;
  await page.clock.runFor(5100);
  await expect.poll(() => quotes).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "Close" }).click();
  const closed = quotes;
  await page.clock.runFor(5100);
  expect(quotes).toBe(closed);
});


test("데이터 복구 상태를 확인하고 실패 후 재시도해도 자동 매매는 꺼져 있다", async ({ page }) => {
  await login(page);
  await mockPresetList(page);
  await page.clock.install();
  const artifact: TradingArtifact = { strategyId: "range-breakout", name: "전략", description: "검증용", version: "1", artifactHash: "a".repeat(64), executionVersion: "b".repeat(64), latest: true, parameterSchema: { type: "object", properties: {} } };
  let current: TradingSnapshot = { ...snapshot, deployment: {
    id: "deployment-a", strategyId: artifact.strategyId, name: artifact.name, version: artifact.version, artifactHash: artifact.artifactHash, status: "INACTIVE", parameters: {}, universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } }, timeframe: "1d", budgetKrw: 10_000_000, maxPositions: 10, maxPositionPercent: 10, dailyLossLimitPercent: 3, maxOrderKrw: 1_000_000, maxSlippageBps: 50, randomSeed: 42, sourceJobId: null, createdAtMs: 1, updatedAtMs: 1, activatedAtMs: null, lastDecisionAtMs: null, lastError: "이전 데이터 오류", activity: "대기", latestArtifactHash: artifact.artifactHash, latestVersion: artifact.version,
  } };
  const revisions: number[] = [];
  let activations = 0;
  let reads = 0;
  await page.route("**/api/v1/trading", (route) => { reads++; return route.fulfill({ json: current }); });
  await page.route("**/api/v1/trading/strategies", (route) => route.fulfill({ json: { strategies: [artifact] } }));
  await page.route("**/api/v1/trading/activate", (route) => { activations++; return route.fulfill({ json: current }); });
  await page.route("**/api/v1/trading/prepare", (route) => {
    revisions.push(route.request().postDataJSON().expectedRevision);
    current = { ...current, revision: current.revision + 1, dataPreparation: { status: "RUNNING", message: "005930 자본변동 확인 중" } };
    return route.fulfill({ status: 202, json: current });
  });
  await page.goto("/trading");
  await page.getByRole("button", { name: "데이터 확인·복구" }).click();
  await expect(page.getByRole("button", { name: "데이터 준비 중" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "자동 매매 OFF" })).toBeEnabled();
  expect(revisions).toEqual([17]);
  const before = reads;
  current = { ...current, revision: 19, dataPreparation: { status: "FAILED", message: "005930 2024: 자본변동 결손" }, deployment: { ...current.deployment!, lastError: "005930 2024: 자본변동 결손" } };
  await page.clock.runFor(5_100);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(page.getByText("005930 2024: 자본변동 결손", { exact: false })).toHaveCount(1);
  await page.getByRole("button", { name: "데이터 복구 재시도" }).click();
  await expect(page.getByRole("button", { name: "데이터 준비 중" })).toBeDisabled();
  expect(revisions).toEqual([17, 19]);
  current = { ...current, revision: 21, dataPreparation: { status: "READY", message: "전체 입력 확인 완료" }, deployment: { ...current.deployment!, lastError: null } };
  await page.clock.runFor(5_100);
  await expect(page.getByText(/전체 입력 확인 완료/)).toBeVisible();
  await expect(page.getByRole("button", { name: "자동 매매 OFF" })).toBeEnabled();
  expect(activations).toBe(0);
});

// 실제 저장소에서 계좌를 두 개 만들고 선택한 계좌만 수정한다.
test("모의투자를 만들고 계좌별 자금과 설정을 분리한다", async ({ page }, testInfo) => {
  await login(page);
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const first = `첫 계좌 ${suffix}`;
  const second = `둘째 계좌 ${suffix}`;
  await page.goto("/trading");
  const create = async (title: string, capital: string, market = "코스피+코스닥") => {
    await page.getByRole("button", { name: "새 모의투자" }).click();
    const marketSelect = page.getByLabel("유니버스 시장");
    await expect(marketSelect).toHaveText("코스피+코스닥");
    await marketSelect.click();
    await expect(page.getByRole("option")).toHaveText(["코스피+코스닥", "코스피", "코스닥"]);
    await page.getByRole("option", { name: market, exact: true }).click();
    await page.getByLabel("모의투자 이름 (선택)").fill(title);
    await page.getByLabel("초기 모의자금 (원)").fill(capital);
    const response = page.waitForResponse((res) => res.url().endsWith("/api/v1/trading/presets") && res.request().method() === "POST");
    await page.getByRole("button", { name: "설정 저장" }).click();
    const result = await response;
    expect(result.status()).toBe(201);
    const body = await result.json() as { id: string };
    await expect(page).toHaveURL(new RegExp(`presetId=${body.id}`));
    return body.id;
  };
  const firstId = await create(first, "11000000");
  await expect(page.getByText(/초기 모의자금 11,000,000원/)).toBeVisible();
  const secondId = await create(second, "22000000", "코스닥");
  await expect(page.getByText(/초기 모의자금 22,000,000원/)).toBeVisible();
  await page.goto("/");
  const firstLink = page.getByRole("link", { name: new RegExp(`${first}.*꺼짐`) });
  const secondLink = page.getByRole("link", { name: new RegExp(`${second}.*꺼짐`) });
  await expect(firstLink).toBeVisible();
  await expect(secondLink).toBeVisible();
  await firstLink.click();
  await expect(page).toHaveURL(new RegExp(`presetId=${firstId}`));
  await expect(page.getByText(/초기 모의자금 11,000,000원/)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByLabel("모의투자 선택").selectOption(secondId);
  await expect(page.getByText(/초기 모의자금 22,000,000원/)).toBeVisible();
  await page.getByRole("button", { name: "모의투자 설정" }).click();
  await expect(page.getByLabel("모의투자 이름 (선택)")).toHaveValue(second);
  await page.getByLabel("운용 예산 (원)").fill("9000000");
  const saved = page.waitForResponse((res) => res.request().method() === "PUT" && new URL(res.url()).pathname === "/api/v1/trading/strategy");
  await page.getByRole("button", { name: "설정 저장" }).click();
  const result = await saved;
  expect(result.status()).toBe(200);
  expect(new URL(result.url()).searchParams.get("presetId")).toBe(secondId);
  const firstSnapshot = await (await page.request.get(`/api/v1/trading?presetId=${firstId}`)).json() as TradingSnapshot;
  const secondSnapshot = await (await page.request.get(`/api/v1/trading?presetId=${secondId}`)).json() as TradingSnapshot;
  expect(firstSnapshot.deployment).toMatchObject({ title: first, budgetKrw: 10_000_000, universeRule: { markets: ["KOSPI", "KOSDAQ"] } });
  expect(secondSnapshot.deployment).toMatchObject({ title: second, budgetKrw: 9_000_000, universeRule: { markets: ["KOSDAQ"] } });
  expect(firstSnapshot.paperCapital?.initialCashKrw).toBe(11_000_000);
  expect(secondSnapshot.paperCapital?.initialCashKrw).toBe(22_000_000);
  const defaultSnapshot = await (await page.request.get("/api/v1/trading")).json() as TradingSnapshot;
  if (defaultSnapshot.deployment) {
    const selector = page.getByLabel("모의투자 선택");
    await expect(selector.locator(`option[value="${defaultSnapshot.deployment.id}"]`)).toHaveCount(1);
    await expect(selector.locator('option[value=""]')).toHaveCount(0);
  }
});

// 분봉 계좌는 주식 분봉 탭으로 자동 이동하고 OFF 상태에서 설정을 편집·확인한 뒤 켤 수 있다.
test("분봉 모의투자는 주식 분봉 탭에서 설정을 표시하고 확인 후 켠다", async ({ page }) => {
  await login(page);
  await page.route("**/api/v1/trading/presets", (route) => route.fulfill({ json: { presets: [{ id: "minute-preset", title: "분봉 전략", status: "INACTIVE", createdAtMs: 1, kind: "intraday", timeframe: "5m", strategyId: "intraday-opening-range-breakout", symbol: "005930" }], archived: [], defaultAccountPresetId: "minute-preset" } }));
  let current: TradingSnapshot = { ...snapshot, deployment: {
    id: "minute-preset", kind: "intraday", name: "오프닝 레인지 돌파 (A2)", strategyId: "intraday-opening-range-breakout", version: "1.0.0", status: "INACTIVE",
    timeframe: "5m", sourceRunId: "run-1", executionVersion: "execution-1", createdAtMs: 1, updatedAtMs: 1,
    activatedAtMs: null, lastDecisionAtMs: null, lastError: null, activity: "대기",
    request: { mode: "intraday", strategyId: "intraday-opening-range-breakout", symbol: "005930", timeframe: "5m", period: { from: "2026-01-02", to: "2026-01-02" }, initialCash: 10_000_000,
      parameters: { openingMinutes: 15, breakoutBufferBps: 10, minRangePct: 1, maxRangePct: 3, breakoutVolumeMultiple: 1.2, entryDeadlineMinutes: 90, takeProfitRangeMultiple: 1.5, takeProfitPct: 3, stopLossPct: 1.2, maxHoldingMinutes: 90, allocationPct: 50 },
      execution: { holdingPolicy: "DAY_ONLY", commissionBps: 1.5, taxBps: 20, slippageBps: 5, latencyMs: 1000, orderExpiryMinutes: 3, maxParticipationPct: 1 } },
  } };
  await page.route("**/api/v1/trading?presetId=minute-preset", (route) => route.fulfill({ json: current }));
  await page.route("**/api/v1/trading/strategies", (route) => route.fulfill({ json: { strategies: [] } }));
  await page.route("**/api/v1/trading/activate?presetId=minute-preset", (route) => {
    current = { ...current, revision: 18, deployment: { ...current.deployment!, status: "ACTIVE" } };
    return route.fulfill({ json: current });
  });
  await page.goto("/trading?presetId=minute-preset");
  await expect(page).toHaveURL(/\/trading\/intraday\?presetId=minute-preset/);
  await expect(page.getByText(/확정된 1분 OHLCV로 모의 체결/)).toBeVisible();
  await expect(page.getByText("호환되는 전략 버전은 활성화할 때와 다음 실행 전에 자동 적용됩니다.")).toBeVisible();
  await expect(page.getByRole("button", { name: "데이터 확인·복구" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "전략 버전 업데이트" })).toHaveCount(0);
  await page.getByRole("button", { name: "모의투자 설정" }).click();
  const dialog = page.getByRole("dialog", { name: "모의투자 설정" });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByLabel("종목 (이름 또는 6자리 코드)")).toHaveValue("005930");
  await expect(dialog.getByRole("button", { name: "설정 저장" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "자동 매매 OFF" }).click();
  await page.getByRole("button", { name: "켜기", exact: true }).click();
  await expect(page.getByRole("button", { name: "자동 매매 ON" })).toBeVisible();
});

test("제거한 모의투자는 목록과 북마크에서 사라지고 빈 화면에서 새로 만들 수 있다", async ({ page }) => {
  await login(page);
  const id = "8dcf8959-6b08-4f00-a873-45d7c01ccf39";
  const artifact: TradingArtifact = { strategyId: "range-breakout", name: "전략", description: "검증용", version: "1", artifactHash: "a".repeat(64), executionVersion: "b".repeat(64), latest: true, parameterSchema: { type: "object", properties: {} } };
  let removed = false;
  const current: TradingSnapshot = { ...snapshot, account: { cashBuyingPower: 12345678, marketValue: 0, unrealizedPnl: 0 }, deployment: {
    id, strategyId: artifact.strategyId, name: artifact.name, version: artifact.version, artifactHash: artifact.artifactHash,
    status: "INACTIVE", parameters: {}, universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } },
    timeframe: "1d", budgetKrw: 10_000_000, maxPositions: 10, maxPositionPercent: 10, dailyLossLimitPercent: 3,
    maxOrderKrw: 1_000_000, maxSlippageBps: 50, randomSeed: 42, sourceJobId: null, createdAtMs: 1, updatedAtMs: 1,
    activatedAtMs: null, lastDecisionAtMs: null, lastError: null, activity: "대기", latestArtifactHash: artifact.artifactHash, latestVersion: artifact.version,
  } };
  await page.route("**/api/v1/trading/presets", route => route.fulfill({ json: { presets: removed ? [] : [{ id, title: "삭제 대상", status: "INACTIVE", createdAtMs: 1 }], archived: removed ? [{ id, title: "삭제 대상", status: "INACTIVE", createdAtMs: 1 }] : [], defaultAccountPresetId: removed ? null : id } }));
  await page.route("**/api/v1/trading/strategies", route => route.fulfill({ json: { strategies: [artifact] } }));
  await page.route("**/api/v1/trading/strategy**", route => { removed = true; return route.fulfill({ json: { ...current, deployment: null } }); });
  await page.route("**/api/v1/trading?*", route => removed ? route.fulfill({ status: 404, json: { error: "없음" } }) : route.fulfill({ json: current }));
  await page.route("**/api/v1/trading", route => route.fulfill({ json: removed ? { ...current, deployment: null } : current }));
  await page.goto(`/trading?presetId=${id}`);
  await page.getByRole("button", { name: "모의투자 삭제" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "모의투자 삭제", exact: true }).click();
  await expect(page.getByText(/등록된 주식 일봉 모의투자가 없습니다/)).toBeVisible();
  await expect(page.getByText(/12,345,678/)).toHaveCount(0);
  await expect(page.getByRole("option", { name: /삭제 대상/ })).toHaveCount(0);
  await page.goto(`/trading?presetId=${id}`);
  await expect(page).not.toHaveURL(new RegExp(id));
  await expect(page.getByText(/등록된 주식 일봉 모의투자가 없습니다/)).toBeVisible();
  await page.getByRole("button", { name: "새 모의투자" }).click();
  await expect(page.getByRole("dialog", { name: "새 모의투자 설정" })).toBeVisible();
});
