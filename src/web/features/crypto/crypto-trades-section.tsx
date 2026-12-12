import { useMemo, useState } from "react";
import { PageSizeInput, Pagination } from "@/components/pagination";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { parsePageSize } from "@/lib/page-size";
import type {
  CryptoBacktestRequest,
  CryptoBacktestResult,
  CryptoSignalReason,
} from "@shared/crypto";
import { cryptoReasonLabel } from "@shared/crypto-strategies";
import { summarizeCryptoTrades, type CryptoRoundTripTrade } from "@shared/crypto-trades";
import { TradesTable } from "../backtests/trades-table";
import {
  DEFAULT_TRADE_SORT,
  nextTradeSort,
  tradeSortSummary,
  type TradeSort,
  type TradeSortKey,
} from "../backtests/trade-sort";

const valueOf = (trade: CryptoRoundTripTrade, key: TradeSortKey): number =>
  ({
    EXIT_TS: trade.exitTsMs,
    ENTRY_TS: trade.entryTsMs,
    QUANTITY: trade.quantity,
    NET_PNL: trade.netPnl,
    RETURN_PCT: trade.returnPct,
    HOLDING_TIME: trade.holdingTimeMs,
  })[key];

function formatKst(ts: number): string {
  const date = new Date(ts + 9 * 60 * 60_000);
  return `${date.getUTCFullYear()}.${String(date.getUTCMonth() + 1).padStart(2, "0")}.${String(
    date.getUTCDate(),
  ).padStart(2, "0")} ${String(date.getUTCHours()).padStart(2, "0")}:${String(
    date.getUTCMinutes(),
  ).padStart(2, "0")}`;
}

function formatCryptoQty(quantity: number): string {
  return quantity.toLocaleString("ko-KR", { maximumFractionDigits: 8 });
}

function formatCryptoPrice(price: number): string {
  return `${price.toLocaleString("ko-KR", { maximumFractionDigits: 4 })}원`;
}

/** 주식 분봉 거래 내역과 동일한 정렬·페이지네이션·미청산 고정 표로 코인 거래를 보여준다. */
export function CryptoTradesSection({
  result,
  request,
  marketName,
}: {
  result: CryptoBacktestResult;
  request: CryptoBacktestRequest;
  marketName?: string;
}) {
  const [page, setPage] = useState(0);
  const [pageSizeText, setPageSizeText] = useState("10");
  const [sort, setSort] = useState<TradeSort>(DEFAULT_TRADE_SORT);

  const summary = useMemo(() => summarizeCryptoTrades(result, request), [request, result]);
  const sorted = useMemo(() => {
    return [...summary.trades].sort((a, b) => {
      const diff = valueOf(a, sort.key) - valueOf(b, sort.key);
      return (sort.direction === "ASC" ? diff : -diff) || a.id.localeCompare(b.id);
    });
  }, [sort, summary.trades]);

  const pageSize = parsePageSize(pageSizeText, 10);
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const trades = sorted.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const openRows = currentPage === 0 ? summary.openPositions : [];

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="shrink-0 whitespace-nowrap text-base">거래 내역</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="mb-2 flex justify-end">
          <PageSizeInput
            value={pageSizeText}
            label="거래 내역 페이지당 표시 수"
            unit="건"
            onChange={(value) => {
              setPageSizeText(value);
              setPage(0);
            }}
          />
        </div>
        <div data-pagination-content>
          {trades.length || openRows.length ? (
            <>
              <TradesTable
                trades={trades}
                openRows={openRows}
                sort={sort}
                onSort={(key) => {
                  setSort((current) => nextTradeSort(current, key));
                  setPage(0);
                }}
                nameOf={(symbol) => (request.mode === "PORTFOLIO" ? null : symbol === request.market ? marketName ?? null : null)}
                reasonLabel={(reason) =>
                  reason ? cryptoReasonLabel(reason as CryptoSignalReason) : "-"
                }
                formatTimestamp={formatKst}
                formatLastTimestamp={formatKst}
                formatQuantity={formatCryptoQty}
                formatPrice={formatCryptoPrice}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {tradeSortSummary(sort)}으로 정렬했습니다.
                {openRows.length > 0 ? " 미청산 행은 첫 페이지 맨 위에 고정됩니다." : ""}
              </p>
            </>
          ) : (
            <p className="py-4 text-center text-sm text-muted-foreground">거래가 없습니다.</p>
          )}
        </div>
        <Pagination
          className="mt-3"
          ariaLabel="거래 내역 페이지 이동"
          currentPage={currentPage}
          pageCount={pageCount}
          onPageChange={setPage}
        />
      </CardContent>
    </Card>
  );
}
