export interface PageWindow {
  readonly pageCount: number;
  readonly currentPage: number;
  readonly from: number;
  readonly to: number;
}

export function pageWindow(
  total: number,
  pageSize: number,
  page: number,
): PageWindow {
  const size = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(total / size));
  const currentPage = Math.min(Math.max(0, page), pageCount - 1);
  const from = currentPage * size;
  return { pageCount, currentPage, from, to: Math.min(total, from + size) };
}

export function visiblePageNumbers(
  currentPage: number,
  pageCount: number,
  maxVisible: number,
): number[] {
  const safePageCount = Math.max(1, Math.trunc(pageCount));
  const safeCurrentPage = Math.min(
    Math.max(0, Math.trunc(currentPage)),
    safePageCount - 1,
  );
  const visibleCount = Math.min(
    safePageCount,
    Math.max(1, Math.trunc(maxVisible)),
  );
  const half = Math.floor(visibleCount / 2);
  const start = Math.min(
    Math.max(0, safeCurrentPage - half),
    safePageCount - visibleCount,
  );

  return Array.from({ length: visibleCount }, (_, index) => start + index + 1);
}

export function pageNumberLimitForWidth(width: number): 5 | 7 | 9 {
  if (width < 640) return 5;
  if (width < 1024) return 7;
  return 9;
}

/**
 * 실제 페이지네이션 컨테이너 폭(px)에 맞춰 가운데에 배치할 수 있는 페이지 번호 버튼 개수를 계산한다.
 * 좌우 고정 화살표 버튼 4개(처음·이전·다음·마지막)와 간격을 제외한 남은 폭을 기준으로 한다.
 */
export function pageNumberLimitForContainerWidth(
  containerWidth: number,
  buttonWidth = 36,
  gap = 4,
  maxCount = 11,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 5;
  const fixedWidth = 4 * buttonWidth + 3 * gap;
  const slotWidth = buttonWidth + gap;
  const fit = Math.floor((containerWidth - fixedWidth) / slotWidth);
  return Math.min(maxCount, Math.max(1, fit));
}
