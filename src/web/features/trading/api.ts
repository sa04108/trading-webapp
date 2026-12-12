import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import type {
  TradingArtifact,
  TradingEventSeverity,
  TradingEventsPage,
  TradingPresetSummary,
  TradingSnapshot,
  TradingSource,
} from "@shared/schemas/trading";

export const tradingKey = (presetId: string | null) => ["trading", "snapshot", presetId] as const;
export const tradingPresetsKey = ["trading", "presets"] as const;
export const tradingEventsKey = (presetId: string | null, severity: TradingEventSeverity | "ALL") =>
  ["trading", "events", presetId, severity] as const;
export const tradingPath = (path: string, presetId: string | null) => presetId === null ? path : `${path}?presetId=${encodeURIComponent(presetId)}`;
export function useTrading(presetId: string | null = null) {
  return useQuery({ queryKey: tradingKey(presetId), queryFn: () => api<TradingSnapshot>(tradingPath("/trading", presetId)), refetchInterval: query => query.state.data?.toggleJob?.status === "RUNNING" ? 1_000 : 5_000 });
}
export function useTradingEvents(
  presetId: string | null,
  options: { severity: TradingEventSeverity | "ALL"; enabled: boolean; limit?: number },
) {
  const limit = options.limit ?? 20;
  return useInfiniteQuery({
    queryKey: tradingEventsKey(presetId, options.severity),
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (presetId !== null) params.set("presetId", presetId);
      params.set("limit", String(limit));
      if (pageParam !== undefined) params.set("cursor", String(pageParam));
      if (options.severity !== "ALL") params.set("severity", options.severity);
      return api<TradingEventsPage>(`/trading/events?${params}`, { signal });
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor !== null ? lastPage.nextCursor : undefined,
    enabled: options.enabled,
    // 첫 페이지만 5초 주기로 갱신하고, 과거 페이지를 펼친 뒤에는 스크롤이 밀리지 않도록 자동 갱신을 멈춘다.
    refetchInterval: (query) =>
      options.enabled && (query.state.data?.pages.length ?? 0) <= 1 ? 5_000 : false,
  });
}
export function useTradingPresets() {
  return useQuery({ queryKey: tradingPresetsKey, queryFn: () => api<{ presets: TradingPresetSummary[]; archived?: TradingPresetSummary[]; defaultAccountPresetId?: string | null }>("/trading/presets"), refetchInterval: 5_000 });
}
export function useTradingArtifacts() {
  return useQuery({ queryKey: ["trading", "strategies"], queryFn: () => api<{ strategies: TradingArtifact[] }>("/trading/strategies") });
}
export function useTradingSource(id: string | null) {
  return useQuery({ queryKey: ["trading", "source", id], queryFn: () => api<TradingSource>(`/trading/source/${encodeURIComponent(id!)}`), enabled: id !== null });
}
