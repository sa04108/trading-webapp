import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

type Anchor = {
  element: HTMLElement;
  top: number;
  fromPage: string | number;
  abort: AbortController;
  observer?: ResizeObserver;
  timer?: number;
};

/** 후속 비동기 데이터(탐색·검증 버튼, 종목명 등) 도착으로 인한 높이 변화를 보정하는 안정화 시간(ms). */
const SETTLE_WINDOW_MS = 2_000;

function alignToAnchor(element: HTMLElement, targetTop: number): void {
  if (!element.isConnected) return;
  const difference = () => element.getBoundingClientRect().top - targetTop;
  // 내부 스크롤 구획이 있는 경우 그 구획부터 이동하고, 경계에서 남은 차이를 바깥에 전달한다.
  for (
    let parent = element.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const delta = difference();
    if (Math.abs(delta) <= 1) break;
    if (
      /(auto|scroll)/.test(getComputedStyle(parent).overflowY) &&
      parent.scrollHeight > parent.clientHeight
    ) {
      parent.scrollBy({ top: delta, behavior: "instant" });
    }
  }
  const remaining = difference();
  if (Math.abs(remaining) > 1) {
    window.scrollBy({ top: remaining, behavior: "instant" });
  }
}

/**
 * 페이지 이동 시 페이지네이션 바의 화면 내 세로 위치를 고정한다.
 *
 * - 개별 번호 버튼이 슬라이딩 윈도우 이동으로 언마운트되어도 유지되도록 `[data-pagination-controls]` 컨테이너를 앵커로 삼는다.
 * - 목록 로드 직후뿐 아니라 탐색·검증 버튼, 종목명 등 후속 비동기 데이터가 도착해 위 영역 높이가 변할 때도
 *   안정화 구간 동안 `ResizeObserver`로 즉시 재보정한다.
 * - 사용자가 직접 스크롤하거나 페이지네이션 밖을 조작하면 즉시 보정을 중단한다.
 */
export function usePaginationPosition(page: string | number, pending = false) {
  const anchor = useRef<Anchor | null>(null);

  const clear = useCallback(() => {
    const current = anchor.current;
    if (!current) return;
    current.observer?.disconnect();
    if (current.timer !== undefined) window.clearTimeout(current.timer);
    current.abort.abort();
    anchor.current = null;
  }, []);

  useEffect(() => clear, [clear]);

  const preserve = useCallback(
    (element: HTMLElement) => {
      clear();
      const target =
        element.closest<HTMLElement>("[data-pagination-controls]") ?? element;
      const abort = new AbortController();
      anchor.current = {
        element: target,
        top: target.getBoundingClientRect().top,
        fromPage: page,
        abort,
      };
      const options = { signal: abort.signal, passive: true };
      window.addEventListener("wheel", clear, options);
      window.addEventListener("touchmove", clear, options);
      window.addEventListener("resize", clear, options);
      window.addEventListener(
        "keydown",
        (event) => {
          if (
            [
              "ArrowUp",
              "ArrowDown",
              "PageUp",
              "PageDown",
              "Home",
              "End",
              " ",
              "Tab",
            ].includes(event.key)
          ) {
            clear();
          }
        },
        { signal: abort.signal },
      );
      document.addEventListener(
        "pointerdown",
        (event) => {
          if (!(event.target instanceof Node) || !target.contains(event.target)) {
            clear();
          }
        },
        { signal: abort.signal },
      );
    },
    [clear, page],
  );

  useLayoutEffect(() => {
    const current = anchor.current;
    if (!current || pending || current.fromPage === page) return;

    let secondFrame = 0;
    let rafAlign = 0;
    const scheduleAlign = () => {
      if (anchor.current !== current) return;
      if (!current.element.isConnected) {
        clear();
        return;
      }
      if (rafAlign) cancelAnimationFrame(rafAlign);
      rafAlign = requestAnimationFrame(() => {
        rafAlign = 0;
        if (anchor.current !== current) return;
        alignToAnchor(current.element, current.top);
      });
    };

    // 네이티브 스크롤 앵커링과 1차 레이아웃 반영 뒤 즉시 보정하고,
    // 후속 비동기 렌더링(탐색·검증 버튼 등)에 의한 높이 변화도 안정화 구간 동안 추적한다.
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (anchor.current !== current) return;
        if (!current.element.isConnected) {
          clear();
          return;
        }
        alignToAnchor(current.element, current.top);

        if (typeof ResizeObserver !== "undefined") {
          current.observer?.disconnect();
          const observer = new ResizeObserver(scheduleAlign);
          if (current.element.parentElement) {
            observer.observe(current.element.parentElement);
          }
          if (document.documentElement) {
            observer.observe(document.documentElement);
          }
          current.observer = observer;
        }

        if (current.timer !== undefined) window.clearTimeout(current.timer);
        current.timer = window.setTimeout(() => {
          if (anchor.current === current) clear();
        }, SETTLE_WINDOW_MS);
      });
    });

    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
      if (rafAlign) cancelAnimationFrame(rafAlign);
    };
  }, [page, pending, clear]);

  return preserve;
}
