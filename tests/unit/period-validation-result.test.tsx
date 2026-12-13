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
});
