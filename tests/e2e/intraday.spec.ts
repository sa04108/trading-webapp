import { expect, test } from "@playwright/test";
import { login } from "./login";

const at = Date.parse("2026-01-02T00:05:00Z");

test("최근 시세는 일봉 기본·분봉 드롭다운·4시간봉과 주식·코인 통합 검색 및 당일 등락을 표시한다", async ({ page }) => {
  await login(page);
  const stock = { symbol: "005930", name: "삼성전자", market: "KOSPI" };
  const coin = { symbol: "KRW-BTC", name: "비트코인", market: "UPBIT" };
  let favorites: { symbol: string; name: string; market: string }[] = [];
  let recent: { symbol: string; name: string; market: string }[] = [];
  const candleRequests: { symbol: string; timeframe: string }[] = [];

  await page.route("**/api/v1/symbols/library**", (route) => {
    if (route.request().method() === "PATCH") {
      const code = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!);
      const body = route.request().postDataJSON() as { favorite?: boolean; viewed?: true };
      const entry = code === coin.symbol ? coin : stock;
      if (body.favorite === true) favorites = [entry, ...favorites.filter((item) => item.symbol !== code)];
      if (body.favorite === false) favorites = favorites.filter((item) => item.symbol !== code);
      if (body.viewed) recent = [entry, ...recent.filter((item) => item.symbol !== code)];
    }
    return route.fulfill({ json: { favorites, recent } });
  });
  await page.route("**/api/v1/quotes/symbols?**", (route) => {
    const url = new URL(route.request().url());
    const assetType = url.searchParams.get("assetType");
    const list = assetType === "coin" ? [coin] : assetType === "stock" ? [stock] : [stock, coin];
    return route.fulfill({ json: { symbols: list } });
  });
  await page.route("**/api/v1/quotes/ticker?**", (route) => {
    const sym = new URL(route.request().url()).searchParams.get("symbol")!;
    if (sym === coin.symbol) {
      return route.fulfill({ json: { symbol: coin.symbol, assetType: "coin", price: 142850000, change: -2150000, changePct: -1.48, atMs: at } });
    }
    return route.fulfill({ json: { symbol: stock.symbol, assetType: "stock", price: 71400, change: 1200, changePct: 1.71, atMs: at } });
  });
  await page.route("**/api/v1/quotes/candles?**", (route) => {
    const url = new URL(route.request().url());
    const sym = url.searchParams.get("symbol")!;
    const timeframe = url.searchParams.get("timeframe")!;
    candleRequests.push({ symbol: sym, timeframe });
    const base = sym === coin.symbol ? 142000000 : 70000;
    const bars = Array.from({ length: 40 }, (_, i) => ({
      timeMs: at - (40 - i) * 86_400_000,
      open: base + i * 10,
      high: base + i * 10 + 50,
      low: base + i * 10 - 30,
      close: base + i * 10 + 20,
      volume: 1000 + i,
    }));
    return route.fulfill({
      json: {
        symbol: sym,
        assetType: sym === coin.symbol ? "coin" : "stock",
        timeframe,
        bars,
        nextBeforeMs: null,
        hasMore: false,
      },
    });
  });

  await page.goto("/datasets/chart");
  await expect(page).toHaveURL(/\/datasets\/chart\?symbol=005930$/);
  await expect(page.getByRole("heading", { name: "삼성전자", exact: true })).toBeVisible();
  await expect(page.getByText("71,400원", { exact: true })).toBeVisible();
  await expect(page.getByText("+1,200원 (+1.71%)", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "데이터 수집" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "이 조건으로 백테스트" })).toHaveCount(0);
  await expect(page.getByLabel("시작일")).toHaveCount(0);
  expect(candleRequests[0]).toEqual({ symbol: "005930", timeframe: "1d" });

  // 분봉 드롭다운과 4시간봉 전환
  await page.getByRole("button", { name: "분봉 주기 선택" }).click();
  await page.getByRole("menuitemradio", { name: "5분" }).click();
  await expect.poll(() => candleRequests.at(-1)).toEqual({ symbol: "005930", timeframe: "5m" });
  await page.getByRole("button", { name: "4시간", exact: true }).click();
  await expect.poll(() => candleRequests.at(-1)).toEqual({ symbol: "005930", timeframe: "4h" });

  // 코인 검색·선택 및 관심/최근 반영
  await page.getByLabel("종목 검색 (이름, 종목 코드, 코인 심볼)").fill("비트");
  await page.getByRole("button", { name: /비트코인/ }).click();
  await expect(page).toHaveURL(/\/datasets\/chart\?symbol=KRW-BTC$/);
  await expect(page.getByRole("heading", { name: "비트코인", exact: true })).toBeVisible();
  await expect(page.getByText("142,850,000원", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "관심 종목 추가", exact: true }).click();
  await expect(page.getByRole("button", { name: "비트코인 관심 종목 해제" })).toBeVisible();
});
