import { Info } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

const HOVER_CLOSE_DELAY_MS = 120;

/**
 * 설명 툴팁 (ⓘ 아이콘).
 *
 * PC(마우스·펜)와 모바일(터치)이 동일한 Radix Tooltip 컴포넌트를 공유한다.
 * - 마우스/펜: 포인터 진입 시 즉시 열고, 트리거와 본문 사이를 이동할 때 깜빡이지 않도록 짧은 유예 후 닫는다.
 * - 터치/클릭: 탭·클릭으로 고정(토글)하며 다시 탭, 바깥 영역 탭, Escape, 포커스 이탈 시 닫는다.
 */
export function InfoHint({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const open = hovered || pinned;

  const cancelCloseTimer = (): void => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleHoverClose = (): void => {
    cancelCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  useEffect(() => () => cancelCloseTimer(), []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      // 트리거 자신은 onClick 토글이 처리하고, 본문 내부 클릭은 닫지 않는다.
      if (triggerRef.current?.contains(target) || contentRef.current?.contains(target)) {
        return;
      }
      cancelCloseTimer();
      setHovered(false);
      setPinned(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  return (
    <Tooltip open={open}>
      <TooltipTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={label}
          aria-expanded={open}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            cancelCloseTimer();
            setHovered(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            scheduleHoverClose();
          }}
          onClick={() => {
            cancelCloseTimer();
            if (pinned) {
              setPinned(false);
              setHovered(false);
            } else {
              setPinned(true);
            }
          }}
          onBlur={(event) => {
            const next = event.relatedTarget as Node | null;
            if (next && contentRef.current?.contains(next)) return;
            cancelCloseTimer();
            setPinned(false);
            setHovered(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              cancelCloseTimer();
              setPinned(false);
              setHovered(false);
            }
          }}
        >
          <Info className="size-3.5" aria-hidden />
        </button>
      </TooltipTrigger>
      <TooltipContent
        ref={contentRef}
        side="top"
        align="start"
        collisionPadding={8}
        className="max-w-[min(22rem,calc(100vw-1rem))] flex-col items-start gap-1 text-left whitespace-normal"
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          cancelCloseTimer();
          setHovered(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          scheduleHoverClose();
        }}
      >
        {children}
      </TooltipContent>
    </Tooltip>
  );
}
