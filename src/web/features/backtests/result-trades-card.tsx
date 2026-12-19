import type { ReactNode } from "react";
import { PageSizeInput, Pagination } from "@/components/pagination";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/** 주식 일봉·코인 백테스트 결과 화면의 공통 거래 내역 카드 프레임. */
export function ResultTradesCard({
  headerAction,
  pageSizeText,
  onPageSizeChange,
  isLoading = false,
  isEmpty,
  currentPage,
  pageCount,
  pending = false,
  onPageChange,
  children,
}: {
  headerAction?: ReactNode;
  pageSizeText: string;
  onPageSizeChange: (nextValue: string) => void;
  isLoading?: boolean;
  isEmpty: boolean;
  currentPage: number;
  pageCount: number;
  pending?: boolean;
  onPageChange: (page: number) => void;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="shrink-0 whitespace-nowrap text-base">
          거래 내역
        </CardTitle>
        {headerAction}
      </CardHeader>
      <CardContent>
        <div className="mb-2 flex justify-end">
          <PageSizeInput
            value={pageSizeText}
            label="거래 내역 페이지당 표시 수"
            unit="건"
            onChange={onPageSizeChange}
          />
        </div>
        <div data-pagination-content>
          {isLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : isEmpty ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              거래가 없습니다.
            </p>
          ) : (
            children
          )}
        </div>
        <Pagination
          className="mt-3"
          ariaLabel="거래 내역 페이지 이동"
          currentPage={currentPage}
          pending={pending}
          pageCount={pageCount}
          onPageChange={onPageChange}
        />
      </CardContent>
    </Card>
  );
}
