export type ExperimentMode = "daily" | "intraday" | "crypto";

/** 일봉·분봉·코인 단기는 같은 실험 화면을 사용하고 실행 API와 결과 경로만 구분한다. */
export function experimentPaths(mode: ExperimentMode = "daily") {
  const base =
    mode === "intraday"
      ? "/backtests/intraday"
      : mode === "crypto"
        ? "/backtests/crypto"
        : "/backtests";
  const apiBase =
    mode === "intraday"
      ? "/intraday/runs"
      : mode === "crypto"
        ? "/crypto/backtests"
        : "/backtests";
  const apiValidationBase =
    mode === "intraday"
      ? "/intraday/validations"
      : mode === "crypto"
        ? "/crypto/validations"
        : "/backtest-validations";
  return {
    result: (id: string) => `${base}/${encodeURIComponent(id)}`,
    search: (id: string) => `${base}/${encodeURIComponent(id)}/search`,
    validations: (id: string) => `${base}/${encodeURIComponent(id)}/validations`,
    validation: (id: string) => `${base}/validations/${encodeURIComponent(id)}`,
    apiResult: (id: string) => `${apiBase}/${encodeURIComponent(id)}`,
    apiValidations: (id: string) => `${apiBase}/${encodeURIComponent(id)}/validations`,
    apiValidation: (id: string) => `${apiValidationBase}/${encodeURIComponent(id)}`,
    summaries:
      mode === "intraday"
        ? "/intraday/experiments/summary"
        : mode === "crypto"
          ? "/crypto/experiments/summary"
          : "/backtests/history-extras",
    summaryKey:
      mode === "intraday"
        ? "intraday-experiments"
        : mode === "crypto"
          ? "crypto-experiments"
          : "backtest-experiments",
    validationsKey:
      mode === "intraday"
        ? "intraday-validations"
        : mode === "crypto"
          ? "crypto-validations"
          : "period-validations",
    validationKey:
      mode === "intraday"
        ? "intraday-validation"
        : mode === "crypto"
          ? "crypto-validation"
          : "period-validation",
    lineageKey:
      mode === "intraday"
        ? "intraday-lineage"
        : mode === "crypto"
          ? "crypto-lineage"
          : "backtest-lineage",
  };
}
