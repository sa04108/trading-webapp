import type { ReactNode } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export interface ResultMetricItem {
  label: string;
  value: string;
  className?: string;
  detail?: string;
}

/** 주식 일봉·코인 백테스트 결과 화면의 공통 성과 요약 KPI 카드 그리드. */
export function ResultMetricCards({
  items,
  footer,
}: {
  items: readonly ResultMetricItem[];
  footer?: ReactNode;
}) {
  return (
    <section
      aria-label="성과 요약"
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
    >
      {items.map((item) => (
        <Card key={item.label}>
          <CardContent className="px-4 py-3">
            <p className="text-xs text-muted-foreground">{item.label}</p>
            <p
              className={cn(
                "break-words text-lg font-semibold tabular-nums",
                item.className,
              )}
            >
              {item.value}
            </p>
            {item.detail ? (
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {item.detail}
              </p>
            ) : null}
          </CardContent>
        </Card>
      ))}
      {footer}
    </section>
  );
}
