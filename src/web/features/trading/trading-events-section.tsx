import { useMemo, useState } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  TradingEvent,
  TradingEventCounts,
  TradingEventSeverity,
} from "@shared/schemas/trading";
import { useTradingEvents } from "./api";

type SeverityFilter = "ALL" | TradingEventSeverity;

const SEVERITY_LABEL: Record<TradingEventSeverity, string> = {
  INFO: "정보",
  WARNING: "경고",
  ERROR: "오류",
};

const FILTER_OPTIONS: readonly { value: SeverityFilter; label: string }[] = [
  { value: "ALL", label: "전체" },
  { value: "ERROR", label: "오류" },
  { value: "WARNING", label: "경고" },
  { value: "INFO", label: "정보" },
];

function formatEventTime(tsMs: number): string {
  return new Date(tsMs).toLocaleString();
}

function fallbackCounts(events: readonly TradingEvent[]): TradingEventCounts {
  let info = 0;
  let warning = 0;
  let error = 0;
  for (const event of events) {
    if (event.severity === "INFO") info += 1;
    else if (event.severity === "WARNING") warning += 1;
    else if (event.severity === "ERROR") error += 1;
  }
  return { total: events.length, info, warning, error };
}

function countForFilter(counts: TradingEventCounts, filter: SeverityFilter): number {
  if (filter === "ALL") return counts.total;
  if (filter === "ERROR") return counts.error;
  if (filter === "WARNING") return counts.warning;
  return counts.info;
}

function EventSeverityBadge({ severity }: { severity: TradingEventSeverity }) {
  if (severity === "ERROR") {
    return <Badge variant="destructive">{SEVERITY_LABEL[severity]}</Badge>;
  }
  if (severity === "WARNING") {
    return (
      <Badge
        variant="outline"
        className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      >
        {SEVERITY_LABEL[severity]}
      </Badge>
    );
  }
  return <Badge variant="secondary">{SEVERITY_LABEL[severity]}</Badge>;
}

function EventsTable({ events }: { events: readonly TradingEvent[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-44 whitespace-nowrap">시각</TableHead>
          <TableHead className="w-20 whitespace-nowrap">심각도</TableHead>
          <TableHead>내용</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((event) => (
          <TableRow key={event.id}>
            <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
              {formatEventTime(event.createdAtMs)}
            </TableCell>
            <TableCell className="whitespace-nowrap">
              <EventSeverityBadge severity={event.severity} />
            </TableCell>
            <TableCell className="break-words whitespace-normal text-sm">
              {event.message}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * 모의투자 이벤트 전체 이력을 커서 페이지 단위로 조회하는 다이얼로그.
 */
function TradingEventsDialog({
  open,
  onOpenChange,
  presetId,
  initialSeverity,
  initialCounts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presetId: string | null;
  initialSeverity: SeverityFilter;
  initialCounts: TradingEventCounts;
}) {
  const [severity, setSeverity] = useState<SeverityFilter>(initialSeverity);
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setSeverity(initialSeverity);
  }

  const query = useTradingEvents(presetId, { severity, enabled: open, limit: 20 });

  const counts = query.data?.pages[0]?.counts ?? initialCounts;
  const events = useMemo(() => {
    const pages = query.data?.pages ?? [];
    const seen = new Set<number>();
    const merged: TradingEvent[] = [];
    for (const page of pages) {
      for (const event of page.events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        merged.push(event);
      }
    }
    return merged;
  }, [query.data?.pages]);

  const loadedPages = query.data?.pages.length ?? 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>이벤트 전체 보기</DialogTitle>
          <DialogDescription>
            최신순으로 표시합니다.{" "}
            {loadedPages > 1
              ? "과거 페이지를 보는 동안에는 자동 갱신이 일시 중지됩니다."
              : "첫 페이지에서는 5초마다 자동 갱신됩니다."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="심각도 필터">
            {FILTER_OPTIONS.map((option) => {
              const active = severity === option.value;
              const count = countForFilter(counts, option.value);
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={active ? "default" : "outline"}
                  aria-pressed={active}
                  onClick={() => setSeverity(option.value)}
                >
                  {option.label}
                  <span className="ml-1 text-xs opacity-80">{count.toLocaleString()}</span>
                </Button>
              );
            })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className={`mr-1 size-3.5 ${query.isFetching ? "animate-spin" : ""}`} />
            새로고침
          </Button>
        </div>

        {query.isError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-2">
              <span>이벤트 목록을 불러오지 못했습니다.</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>
                다시 시도
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
          {query.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" />
              이벤트를 불러오는 중...
            </div>
          ) : events.length > 0 ? (
            <EventsTable events={events} />
          ) : (
            <p className="py-12 text-center text-sm text-muted-foreground">
              조건에 맞는 이벤트가 없습니다.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
          <span>
            표시 {events.length.toLocaleString()}건 /{" "}
            {countForFilter(counts, severity).toLocaleString()}건
          </span>
          {query.hasNextPage ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? (
                <>
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                  불러오는 중...
                </>
              ) : (
                "이전 이벤트 더 보기"
              )}
            </Button>
          ) : events.length > 0 ? (
            <span>모든 이벤트를 불러왔습니다.</span>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 모의투자 메인 화면의 이벤트 미리보기 카드 + 전체 보기 다이얼로그.
 */
export function TradingEventsCard({
  presetId,
  events,
  counts,
}: {
  presetId: string | null;
  events: readonly TradingEvent[];
  counts?: TradingEventCounts;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [initialSeverity, setInitialSeverity] = useState<SeverityFilter>("ALL");

  const resolvedCounts = counts ?? fallbackCounts(events);
  const hasMoreThanPreview = resolvedCounts.total > events.length;

  const openDialog = (filter: SeverityFilter) => {
    setInitialSeverity(filter);
    setDialogOpen(true);
  };

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>이벤트</CardTitle>
            {resolvedCounts.error > 0 ? (
              <button
                type="button"
                className="cursor-pointer"
                onClick={() => openDialog("ERROR")}
                title="오류 이벤트만 보기"
              >
                <Badge variant="destructive">
                  오류 {resolvedCounts.error.toLocaleString()}
                </Badge>
              </button>
            ) : null}
            {resolvedCounts.warning > 0 ? (
              <button
                type="button"
                className="cursor-pointer"
                onClick={() => openDialog("WARNING")}
                title="경고 이벤트만 보기"
              >
                <Badge
                  variant="outline"
                  className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                >
                  경고 {resolvedCounts.warning.toLocaleString()}
                </Badge>
              </button>
            ) : null}
            {resolvedCounts.total > 0 ? (
              <span className="text-xs text-muted-foreground">
                총 {resolvedCounts.total.toLocaleString()}건
              </span>
            ) : null}
          </div>
          {resolvedCounts.total > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => openDialog("ALL")}
            >
              전체 보기
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-3">
          {events.length > 0 ? (
            <>
              <div className="overflow-x-auto">
                <EventsTable events={events} />
              </div>
              {hasMoreThanPreview ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    최근 {events.length}건만 표시 중입니다 (전체{" "}
                    {resolvedCounts.total.toLocaleString()}건).
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => openDialog("ALL")}
                  >
                    전체 이벤트 보기
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">이벤트가 없습니다.</p>
          )}
        </CardContent>
      </Card>

      <TradingEventsDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        presetId={presetId}
        initialSeverity={initialSeverity}
        initialCounts={resolvedCounts}
      />
    </>
  );
}
