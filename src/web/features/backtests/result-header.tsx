import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** 주식 일봉·코인 백테스트 결과 화면의 공통 헤더(제목·상태·액션·실행 요약). */
export function ResultHeader({
  title,
  titleHint,
  status,
  running,
  tradingAction,
  actions,
  meta,
  metaClassName,
}: {
  title: string;
  titleHint?: ReactNode;
  status?: ReactNode;
  running: boolean;
  tradingAction?: ReactNode;
  actions: ReactNode;
  meta: ReactNode;
  metaClassName?: string;
}) {
  return (
    <header className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center gap-1.5">
          <h2 className="text-lg font-semibold">{title}</h2>
          {titleHint}
        </div>
        {status}
        {tradingAction}
        <div
          className={cn(
            "flex flex-wrap items-center gap-2",
            running ? "ml-auto" : "w-full justify-end sm:ml-auto sm:w-auto",
          )}
        >
          {actions}
        </div>
      </div>
      <p
        className={cn("text-sm text-muted-foreground", metaClassName)}
        aria-label="백테스트 실행 정보"
      >
        {meta}
      </p>
    </header>
  );
}
