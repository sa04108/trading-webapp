import { usePaginationPosition } from "./use-pagination-position";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { selectablePageNumbers } from "@/lib/pagination";
import { cn } from "@/lib/utils";

export interface PaginationProps {
  readonly currentPage: number;
  readonly pageCount: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly ariaLabel: string;
  readonly total?: { readonly count: number; readonly unit: string };
  readonly className?: string;
  readonly pending?: boolean;
}

/**
 * 모바일·PC 공통 네이티브 `<select>` 기반 페이지네이션.
 * 화면 폭 계산 없이 OS 기본 선택기(모바일)와 드롭다운(PC)으로 원하는 페이지에 바로 이동한다.
 */
export function Pagination({
  currentPage,
  pageCount,
  onPageChange,
  ariaLabel,
  total,
  className,
  pending = false,
}: PaginationProps) {
  const preservePosition = usePaginationPosition(currentPage, pending);
  const safePageCount = Math.max(1, Math.trunc(pageCount));
  const safeCurrentPage = Math.min(
    Math.max(0, Math.trunc(currentPage)),
    safePageCount - 1,
  );

  if (safePageCount <= 1) return null;

  const pageNumbers = selectablePageNumbers(safeCurrentPage, safePageCount);
  const changePage = (nextPage: number, control: HTMLElement): void => {
    const target = Math.min(Math.max(0, nextPage), safePageCount - 1);
    if (pending || target === safeCurrentPage) return;
    preservePosition(control);
    onPageChange(target);
  };

  return (
    <nav
      data-pagination-controls
      aria-busy={pending}
      aria-label={ariaLabel}
      className={cn("w-full space-y-1.5", className)}
    >
      <div className="flex items-center justify-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          aria-label="첫 페이지"
          disabled={pending || safeCurrentPage === 0}
          onClick={(event) => changePage(0, event.currentTarget)}
        >
          <ChevronsLeft aria-hidden />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          aria-label="이전 페이지"
          disabled={pending || safeCurrentPage === 0}
          onClick={(event) =>
            changePage(safeCurrentPage - 1, event.currentTarget)
          }
        >
          <ChevronLeft aria-hidden />
        </Button>

        <select
          aria-label="페이지 선택"
          value={safeCurrentPage}
          disabled={pending}
          onChange={(event) =>
            changePage(Number(event.currentTarget.value), event.currentTarget)
          }
          className="h-9 min-w-[5.5rem] rounded-md border border-input bg-background px-2.5 text-center text-xs font-medium tabular-nums text-foreground shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pageNumbers.map((pageNumber) => (
            <option key={pageNumber} value={pageNumber - 1}>
              {pageNumber} / {safePageCount}
            </option>
          ))}
        </select>

        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          aria-label="다음 페이지"
          disabled={pending || safeCurrentPage === safePageCount - 1}
          onClick={(event) =>
            changePage(safeCurrentPage + 1, event.currentTarget)
          }
        >
          <ChevronRight aria-hidden />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0"
          aria-label="마지막 페이지"
          disabled={pending || safeCurrentPage === safePageCount - 1}
          onClick={(event) =>
            changePage(safePageCount - 1, event.currentTarget)
          }
        >
          <ChevronsRight aria-hidden />
        </Button>
      </div>
      {total ? (
        <p className="text-center text-xs text-muted-foreground">
          총 {total.count}
          {total.unit}
        </p>
      ) : null}
    </nav>
  );
}

export interface PageSizeInputProps {
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly label: string;
  readonly unit: "종목" | "건";
}

export function PageSizeInput({
  value,
  onChange,
  label,
  unit,
}: PageSizeInputProps) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
      페이지당
      <Input
        type="number"
        min={1}
        max={200}
        value={value}
        className="h-8 w-20"
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
      />
      {unit}
    </label>
  );
}
