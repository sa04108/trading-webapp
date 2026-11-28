import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import type { NotificationItem, NotificationSeverity } from "./types";

type NotificationsResponse = { notifications: NotificationItem[]; total: number; selectionCount: number };

export function notificationsQueryOptions(severity?: NotificationSeverity, excludeIds: readonly string[] = []) {
  return queryOptions<NotificationsResponse>({
    queryKey: ["notifications", "list", severity ?? "all", excludeIds],
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[2] === (severity ?? "all") ? previous : undefined,
    queryFn: ({ signal }) => api<NotificationsResponse>(
      excludeIds.length ? "/notifications/list" : severity ? `/notifications?severity=${severity}` : "/notifications",
      excludeIds.length ? { signal, method: "POST", body: JSON.stringify({ severity, excludeIds }) } : { signal },
    ),
  });
}

export function useNotifications(severity?: NotificationSeverity, excludeIds: readonly string[] = []) {
  return useQuery(notificationsQueryOptions(severity, excludeIds));
}

export function useNotificationDetail(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ["notifications", "detail", id],
    queryFn: ({ signal }) => api<{ notification: NotificationItem }>(`/notifications/${encodeURIComponent(id)}`, { signal }),
    enabled: enabled && Boolean(id),
    // 저장된 알림 본문은 변하지 않으므로 한 번 펼치면 재조회하지 않는다.
    staleTime: Infinity,
  });
}

export function useUnreadCount(pollingFallback: boolean) {
  return useQuery({
    queryKey: ["notifications", "unread-count"],
    queryFn: () => api<{ count: number }>("/notifications/unread-count"),
    // SSE 가 죽었을 때만 폴링 — 평소에는 push 가 invalidate 한다
    refetchInterval: pollingFallback ? 60_000 : false,
  });
}

/**
 * 전역 알림 SSE (스펙 §14 의 backtest SSE 와 같은 패턴). shell 에서 한 번만 구독한다.
 * 연결이 실패하면 true 를 돌려 호출부가 unread-count 폴링으로 내려앉는다.
 */
export function useNotificationStream(): boolean {
  const queryClient = useQueryClient();
  const [sseFailed, setSseFailed] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (sourceRef.current || sseFailed) return;
    const openedAt = Date.now();
    const source = new EventSource("/api/v1/notifications/events");
    sourceRef.current = source;
    const invalidateListAndCount = (staleBefore?: number) => {
      const predicate = staleBefore === undefined
        ? (query: { queryKey: readonly unknown[] }) => query.queryKey[1] !== "detail"
        : (query: { queryKey: readonly unknown[]; state: { fetchStatus: string; dataUpdatedAt: number } }) =>
            query.queryKey[1] !== "detail" &&
            query.state.fetchStatus !== "fetching" &&
            query.state.dataUpdatedAt < staleBefore;
      void queryClient.invalidateQueries({ queryKey: ["notifications"], predicate });
    };
    source.onmessage = () => invalidateListAndCount();
    // 초기 마운트 직후의 sync는 방금 시작한 REST 조회와 중복되므로, 재연결 등으로
    // 데이터가 오래된 경우에만 재조회한다.
    source.addEventListener("sync", () => invalidateListAndCount(openedAt - 1_000));
    source.onerror = () => {
      source.close();
      sourceRef.current = null;
      setSseFailed(true); // polling fallback 활성화
    };
    return () => {
      source.close();
      sourceRef.current = null;
    };
  }, [sseFailed, queryClient]);

  // SSE 실패가 세션 내내 굳지 않게 30초 후 재시도한다 — 벨은 상주 컴포넌트라
  // 언마운트 리셋 기회가 없다. 재시도 전까지는 unread-count 폴링이 덮는다.
  useEffect(() => {
    if (!sseFailed) return;
    const timer = setTimeout(() => setSseFailed(false), 30_000);
    return () => clearTimeout(timer);
  }, [sseFailed]);

  return sseFailed;
}
