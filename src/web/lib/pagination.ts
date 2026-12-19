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

/**
 * 네이티브 `<select>` 페이지 선택기에 표시할 1-based 페이지 번호 목록을 만든다.
 * 일반 범위(기본 500페이지 이하)는 전체 페이지를 모두 제공하고,
 * 매우 큰 목록에서는 첫 페이지·현재 페이지 주변·마지막 페이지만 추려 DOM 과부하를 막는다.
 */
export function selectablePageNumbers(
  currentPage: number,
  pageCount: number,
  maxOptions = 500,
): number[] {
  const safePageCount = Math.max(1, Math.trunc(pageCount));
  const safeMaxOptions = Math.max(3, Math.trunc(maxOptions));
  if (safePageCount <= safeMaxOptions) {
    return Array.from({ length: safePageCount }, (_, index) => index + 1);
  }
  const safeCurrent = Math.min(Math.max(0, Math.trunc(currentPage)), safePageCount - 1) + 1;
  const innerBudget = safeMaxOptions - 2;
  const half = Math.floor(innerBudget / 2);
  let start = Math.max(2, safeCurrent - half);
  const end = Math.min(safePageCount - 1, start + innerBudget - 1);
  start = Math.max(2, end - innerBudget + 1);

  const pages = [1];
  for (let p = start; p <= end; p += 1) pages.push(p);
  pages.push(safePageCount);
  return pages;
}
