export type ExperimentMode = "daily" | "crypto";

/** 일봉·코인은 같은 실험 화면을 사용하고 실행 API와 결과 경로만 구분한다. */
export function experimentPaths(mode: ExperimentMode = "daily") {
  const base = mode === "crypto" ? "/backtests/crypto" : "/backtests";
  const apiBase = mode === "crypto" ? "/crypto/backtests" : "/backtests";
  const apiValidationBase = mode === "crypto" ? "/crypto/validations" : "/backtest-validations";
  return {
    result: (id: string) => `${base}/${encodeURIComponent(id)}`,
    search: (id: string) => `${base}/${encodeURIComponent(id)}/search`,
    validations: (id: string) => `${base}/${encodeURIComponent(id)}/validations`,
    validation: (id: string) => `${base}/validations/${encodeURIComponent(id)}`,
    apiResult: (id: string) => `${apiBase}/${encodeURIComponent(id)}`,
    apiValidations: (id: string) => `${apiBase}/${encodeURIComponent(id)}/validations`,
    apiValidation: (id: string) => `${apiValidationBase}/${encodeURIComponent(id)}`,
    summaries: mode === "crypto" ? "/crypto/experiments/summary" : "/backtests/history-extras",
    summaryKey: mode === "crypto" ? "crypto-experiments" : "backtest-experiments",
    validationsKey: mode === "crypto" ? "crypto-validations" : "period-validations",
    validationKey: mode === "crypto" ? "crypto-validation" : "period-validation",
    lineageKey: mode === "crypto" ? "crypto-lineage" : "backtest-lineage",
  };
}
