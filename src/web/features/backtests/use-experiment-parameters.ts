import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { CRYPTO_RISK_FIELDS, CRYPTO_STRATEGIES } from "@shared/crypto-strategies";
import { extractNumberParams, type NumberParamSpec } from "./param-specs";
import type { ExperimentMode } from "./experiment-paths";

export function useExperimentParameters(strategyId: string | undefined, mode: ExperimentMode) {
  const schema = useQuery({
    queryKey: ["strategy-schema", strategyId],
    queryFn: () => api<{ schema: Record<string, unknown> }>(`/strategies/${strategyId}/schema`),
    enabled: Boolean(strategyId) && mode === "daily",
    staleTime: 60_000,
  });
  const specs = useMemo((): NumberParamSpec[] => {
    if (mode === "daily") return extractNumberParams(schema.data?.schema);
    const strategy = CRYPTO_STRATEGIES.find((item) => item.id === strategyId);
    if (!strategy) return [];
    const fields = [...strategy.fields, ...CRYPTO_RISK_FIELDS];
    return fields.map((field) => ({
      kind: "number" as const,
      key: field.key,
      label: field.label,
      minimum: field.min,
      maximum: field.max,
      optional: false,
      isInteger: Number.isInteger(field.step ?? 1),
      defaultValue: strategy.defaults[field.key],
    }));
  }, [mode, schema.data, strategyId]);
  return {
    specs,
    isLoading: mode === "daily" && schema.isLoading,
    error: mode === "daily" ? schema.error : null,
  };
}
