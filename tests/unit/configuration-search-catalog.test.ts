import { describe, expect, it } from "vitest";
import { dailySearchCatalog, sampleConfigurations } from "../../src/server/modules/backtest/application/configuration-search-catalog.js";
import { StrategyRegistry } from "../../src/runtime/modules/strategy/application/strategy-registry.js";
import { backtestRequestSchema } from "../../src/shared/schemas/backtest-request.js";

const registry = new StrategyRegistry();
const daily = backtestRequestSchema.parse({ strategyId: "cross-sectional-momentum", parameters: registry.get("cross-sectional-momentum")!.parameterSchema.parse({}),
  universeRule: { markets: ["KOSPI"], stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 100 }], rebalanceInterval: { unit: "MONTH", value: 1 } },
  period: { from: "2021-01-04", to: "2025-12-30" }, capital: { initialCash: 10000000, currency: "KRW" }, execution: { fillTiming: "NEXT_BAR_OPEN", commissionProfileId: "kr-equity-default", slippageProfileId: "fixed-5bps" }, risk: { maxPositions: 40 }, randomSeed: 42 });

describe("설정 탐색의 유효 조합 추출", () => {
  // 시드 복제 테스트에는 숫자·비용·필터 조합이나 고정 시드의 중복 허용 계약이 없다.
  it("이산 조합을 중복 없이 뽑고 원본의 전략·기간·고정값을 유지한다", () => {
    const source = structuredClone(daily), catalog = dailySearchCatalog("original", source, registry);
    const samples = sampleConfigurations(source, catalog, { count: 8, settings: {
      "parameters.formationDays": { kind: "RANGE", min: 20, max: 23 },
      "execution.commissionProfileId": { kind: "CHOICE", values: ["kr-equity-default", "zero-cost"] },
    } }, registry);
    expect(samples).toHaveLength(8);
    expect(new Set(samples.map(s => JSON.stringify(s.values))).size).toBe(8);
    for (const { request } of samples) {
      expect(request).toMatchObject({ strategyId: daily.strategyId, period: daily.period, randomSeed: 42, universeRule: daily.universeRule });
      expect(request.parameters.formationDays).toBeGreaterThanOrEqual(20);
      expect(request.parameters.formationDays).toBeLessThanOrEqual(23);
    }
    expect(source).toEqual(daily);
    expect(() => sampleConfigurations(source, catalog, { count: 1, settings: { "period.from": { kind: "CHOICE", values: ["2020-01-01"] } } }, registry)).toThrow("탐색할 수 없는 설정");
    expect(() => sampleConfigurations(source, catalog, { count: 1, settings: { "parameters.formationDays": { kind: "RANGE", min: 0, max: 1 } } }, registry)).toThrow("범위");
  });

  // 첫 시장만 변경하면 통합 시장에서 기존 두 번째 시장이 남거나 중복된다.
  it("시장 탐색은 통합·단일 선택을 전체 배열에 적용하고 원본을 보존한다", () => {
    const source = backtestRequestSchema.parse({ ...daily, universeRule: { ...daily.universeRule, markets: ["KOSPI", "KOSDAQ"] } });
    const original = structuredClone(source);
    const catalog = dailySearchCatalog("original", source, registry);
    expect(catalog.fields.find(field => field.key === "universeRule.markets.0")).toMatchObject({
      current: "KOSPI+KOSDAQ",
      options: [{ value: "KOSPI+KOSDAQ" }, { value: "KOSPI" }, { value: "KOSDAQ" }],
    });
    const samples = sampleConfigurations(source, catalog, { count: 3, settings: {
      "universeRule.markets.0": { kind: "CHOICE", values: ["KOSPI+KOSDAQ", "KOSPI", "KOSDAQ"] },
    } }, registry);
    const marketsByChoice = Object.fromEntries(samples.map(({ request, values }) => {
      return [String(values["universeRule.markets.0"]), request.universeRule.markets];
    }));
    expect(marketsByChoice).toEqual({ "KOSPI+KOSDAQ": ["KOSPI", "KOSDAQ"], KOSPI: ["KOSPI"], KOSDAQ: ["KOSDAQ"] });
    expect(source).toEqual(original);
    expect(dailySearchCatalog("original", daily, registry).fields.find(field => field.key === "universeRule.markets.0")).toMatchObject({ current: "KOSPI" });
  });

  it("유니버스 단계 순서·기준 중복·topN 상한을 함께 검증한다", () => {
    const source = backtestRequestSchema.parse({ ...daily, strategyId: "cross-sectional-momentum", parameters: registry.get("cross-sectional-momentum")!.parameterSchema.parse({ topN: 10 }),
      universeRule: { ...daily.universeRule, stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 20 }, { criterion: "ROE", direction: "HIGH", limit: 10 }] } });
    const catalog = dailySearchCatalog("original", source, registry);
    expect(catalog.fields.find(f => f.key === "parameters.absoluteMomentumFilter")).toMatchObject({ kind: "choice", current: true });
    const samples = sampleConfigurations(source, catalog, { count: 2, settings: {
      "universeRule.stages.1.criterion": { kind: "CHOICE", values: ["MARKET_CAP", "ROE"] },
      "universeRule.stages.1.limit": { kind: "RANGE", min: 9, max: 11 },
    } }, registry);
    expect(samples.map(sample => sample.values["universeRule.stages.1.limit"]).sort()).toEqual([10, 11]);
    expect(samples.every(sample => sample.values["universeRule.stages.1.criterion"] === "ROE")).toBe(true);
  });
});
