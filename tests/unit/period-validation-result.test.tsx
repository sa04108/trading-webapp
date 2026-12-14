import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ValidationResult } from "@/features/backtests/period-validation-section";
import type { PeriodValidationDto, ValidationTrialDto } from "../../src/shared/schemas/period-validation.js";

const period = { from: "2020-01-01", to: "2020-06-30" };
const base = { fold: 0, candidate: 0, period, parameters: { x: 10 }, jobId: null, progress: null, error: null, skipReason: null, selection: null };
const config: PeriodValidationDto["config"] = { mode: "HOLDOUT", splitDate: "2020-07-01", optimization: { axes: [{ key: "x", values: [10, 20] }], objective: "sharpe", minTrades: 5, maxDrawdownPct: 30 } };
const experiment = (trials: ValidationTrialDto[]): PeriodValidationDto => ({
  id: "v", sourceJobId: "source", status: "COMPLETED", config,
  plan: { folds: [{ ordinal: 0, train: period, test: period }], candidates: [{ x: 10 }, { x: 20 }], totalRuns: 4, unusedPeriod: null },
  initialCash: 1000, createdAtMs: 1, error: null, trials,
});
const render = (trials: ValidationTrialDto[], validation = experiment(trials)) => renderToStaticMarkup(
  <QueryClientProvider client={new QueryClient()}><MemoryRouter><TooltipProvider><ValidationResult experiment={validation} specs={[]} refresh={async () => {}} /></TooltipProvider></MemoryRouter></QueryClientProvider>,
);

describe("기간 검증 결과 표시", () => {
  it("후보 없는 회차를 0 수익률로 표시하지 않는다", () => {
    const html = render([{ ...base, id: "oos", role: "OOS", status: "NOT_EVALUATED", candidate: null, parameters: null, metrics: null, skipReason: "NO_ELIGIBLE_CANDIDATE" }]);
    expect(html).not.toContain("0.00%");
  });

  it("후보별 실제 수치와 경계 기준을 함께 보여준다", () => {
    const metrics = { totalReturnPct: 1, cagrPct: 1, sharpe: 1, tradeCount: 4, maxDrawdownPct: -31 };
    const html = render([{ ...base, id: "train", role: "TRAIN", status: "COMPLETED", metrics, selection: { eligible: false, reasons: ["INSUFFICIENT_TRADES", "DRAWDOWN_LIMIT_EXCEEDED"] } }]);
    expect(html).toMatch(/4건.*5건 이상/);
    expect(html).toMatch(/31\.00%.*30% 이하/);
  });

  it("MDD가 한도를 근소하게 넘으면 반올림으로 차이를 숨기지 않는다", () => {
    const metrics = { totalReturnPct: 1, cagrPct: 1, sharpe: 1, tradeCount: 5, maxDrawdownPct: -30.00001 };
    const html = render([{ ...base, id: "train", role: "TRAIN", status: "COMPLETED", metrics, selection: { eligible: false, reasons: ["DRAWDOWN_LIMIT_EXCEEDED"] } }]);
    expect(html).toContain("30.00001%");
  });

  it("IS와 OOS 길이가 다를 때 공통 환산 단위·WFE·Sharpe 변화·고정 전략 대조를 표시한다", () => {
    const trainPeriod = { from: "2019-01-01", to: "2020-12-30" }; // 730일
    const testPeriod = { from: "2021-01-01", to: "2021-12-31" }; // 365일
    const trials: ValidationTrialDto[] = [
      { ...base, id: "train", role: "TRAIN", status: "COMPLETED", period: trainPeriod, metrics: { totalReturnPct: 44, cagrPct: 20, sharpe: 1.8, tradeCount: 12, maxDrawdownPct: -8 } },
      { ...base, id: "oos", role: "OOS", status: "COMPLETED", period: testPeriod, metrics: { totalReturnPct: 20, cagrPct: 20, sharpe: 1.2, tradeCount: 3, maxDrawdownPct: -6 } },
      { ...base, id: "base", role: "BASELINE", status: "COMPLETED", candidate: null, period: testPeriod, metrics: { totalReturnPct: 10, cagrPct: 10, sharpe: 0.9, tradeCount: 6, maxDrawdownPct: -7 } },
    ];
    const validation: PeriodValidationDto = {
      ...experiment(trials),
      plan: { folds: [{ ordinal: 0, train: trainPeriod, test: testPeriod }], candidates: [{ x: 10 }, { x: 20 }], totalRuns: 4, unusedPeriod: null },
    };
    const html = render(trials, validation);
    expect(html).toContain("연환산(CAGR)");
    expect(html).toContain("+20.00%");
    expect(html).toContain("100.0%");
    expect(html).toContain("1.80 → ");
    expect(html).toContain("-0.60");
    expect(html).toContain("우위 1/1회");
    expect(html).toContain("체결 적음");
  });

  it("cagrPct가 없는 단기 코인 검증에서도 일환산(CDGR)으로 IS·OOS를 비교한다", () => {
    const trainPeriod = { from: "2024-01-01", to: "2024-01-14" }; // 14일
    const testPeriod = { from: "2024-01-15", to: "2024-01-21" }; // 7일
    const trials: ValidationTrialDto[] = [
      { ...base, id: "train", role: "TRAIN", status: "COMPLETED", period: trainPeriod, metrics: { totalReturnPct: 14, cagrPct: null, sharpe: 2.1, tradeCount: 9, maxDrawdownPct: -4 } },
      { ...base, id: "oos", role: "OOS", status: "COMPLETED", period: testPeriod, metrics: { totalReturnPct: 7, cagrPct: null, sharpe: 1.5, tradeCount: 6, maxDrawdownPct: -3 } },
    ];
    const validation: PeriodValidationDto = {
      id: "v-crypto", sourceJobId: "source", status: "COMPLETED",
      config: { mode: "HOLDOUT", splitDate: "2024-01-15" },
      plan: { folds: [{ ordinal: 0, train: trainPeriod, test: testPeriod }], candidates: [{ x: 10 }], totalRuns: 2, unusedPeriod: null },
      initialCash: 1000, createdAtMs: 1, error: null, trials,
    };
    const html = render(trials, validation);
    expect(html).toContain("일환산(CDGR)");
    expect(html).toContain("총 +14.00% · 14일");
    expect(html).toContain("총 +7.00% · 7일");
  });
});
