import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, PanelRightClose, PanelRightOpen, Search, Star } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api-client";
import { useStockNames } from "@/lib/use-stock-names";
import {
  DEFAULT_QUOTE_FALLBACK_SYMBOL,
  getQuoteAssetType,
  QUOTE_MINUTE_TIMEFRAMES,
  resolveInitialQuoteSymbol,
  type QuoteAssetFilter,
  type QuoteTickerResponse,
  type QuoteTimeframe,
} from "../../../shared/schemas/recent-quotes";
import type { SymbolDirectoryEntry, SymbolLibrary } from "../../../shared/schemas/symbol-library";
import { RecentQuotesChart } from "./recent-quotes-chart";

type SymbolListTab = "favorites" | "recent";

const DEFAULT_FALLBACK_SYMBOL = DEFAULT_QUOTE_FALLBACK_SYMBOL;
const DEFAULT_FALLBACK_ENTRY: SymbolDirectoryEntry = {
  symbol: "005930",
  name: "삼성전자",
  market: "KOSPI",
};

const SYMBOL_TABS: readonly { id: SymbolListTab; label: string }[] = [
  { id: "favorites", label: "관심" },
  { id: "recent", label: "최근" },
];

const ASSET_FILTERS: readonly { id: QuoteAssetFilter; label: string }[] = [
  { id: "all", label: "전체" },
  { id: "stock", label: "주식" },
  { id: "coin", label: "코인" },
];

const TIMEFRAME_LABELS: Record<QuoteTimeframe, string> = {
  "1m": "1분",
  "5m": "5분",
  "10m": "10분",
  "15m": "15분",
  "30m": "30분",
  "1h": "1시간",
  "4h": "4시간",
  "1d": "일",
  "1w": "주",
  "1mo": "월",
};

const DIRECT_TIMEFRAMES: readonly QuoteTimeframe[] = ["1h", "4h", "1d", "1w", "1mo"];

const errorText = (error: unknown) => (error instanceof Error ? error.message : "요청에 실패했습니다.");

function formatWon(value: number): string {
  const abs = Math.abs(value);
  const maxFrac = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return new Intl.NumberFormat("ko-KR", { maximumFractionDigits: maxFrac }).format(value);
}

function AssetBadge({ symbol }: { symbol: string }) {
  const assetType = getQuoteAssetType(symbol);
  if (!assetType) return null;
  return (
    <span
      className={
        assetType === "coin"
          ? "inline-flex h-4.5 shrink-0 items-center rounded bg-amber-500/15 px-1.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400"
          : "inline-flex h-4.5 shrink-0 items-center rounded bg-muted px-1.5 text-[10px] font-semibold text-muted-foreground"
      }
    >
      {assetType === "coin" ? "코인" : "주식"}
    </span>
  );
}

export function IntradayDataPage() {
  const [params, setParams] = useSearchParams();
  const urlSymbol = params.get("symbol") ?? "";
  const [timeframe, setTimeframe] = useState<QuoteTimeframe>("1d");
  const [minuteMenuOpen, setMinuteMenuOpen] = useState(false);
  const [tab, setTab] = useState<SymbolListTab>("favorites");
  const [assetFilter, setAssetFilter] = useState<QuoteAssetFilter>("all");
  const [collapsed, setCollapsed] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const tabsId = useId();
  const tabRefs = useRef<Record<SymbolListTab, HTMLButtonElement | null>>({
    favorites: null,
    recent: null,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  const client = useQueryClient();
  const library = useQuery({
    queryKey: ["symbol-library"],
    queryFn: ({ signal }) => api<SymbolLibrary>("/symbols/library", { signal }),
  });

  const librarySettled = !library.isPending;
  const symbol =
    getQuoteAssetType(urlSymbol) !== null
      ? urlSymbol
      : librarySettled
        ? resolveInitialQuoteSymbol(urlSymbol, library.data)
        : "";

  // URL에 유효한 종목이 없을 때 결정된 기본 종목을 주소에 반영한다.
  useEffect(() => {
    if (!librarySettled || getQuoteAssetType(urlSymbol) !== null || !symbol) return;
    const next = new URLSearchParams(params);
    next.set("symbol", symbol);
    setParams(next, { replace: true });
  }, [librarySettled, urlSymbol, symbol, params, setParams]);

  const searchResults = useQuery({
    queryKey: ["quote-symbols", debouncedSearch, assetFilter],
    queryFn: ({ signal }) =>
      api<{ symbols: SymbolDirectoryEntry[] }>(
        `/quotes/symbols?${new URLSearchParams({ q: debouncedSearch, assetType: assetFilter })}`,
        { signal },
      ),
    enabled: !!debouncedSearch,
  });

  const ticker = useQuery({
    queryKey: ["quote-ticker", symbol],
    queryFn: ({ signal }) =>
      api<QuoteTickerResponse>(`/quotes/ticker?${new URLSearchParams({ symbol })}`, { signal }),
    enabled: getQuoteAssetType(symbol) !== null,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });

  const updateLibrary = useMutation({
    scope: { id: "symbol-library" },
    mutationFn: ({ code, ...body }: { code: string; favorite?: boolean; viewed?: true }) =>
      api<SymbolLibrary>(`/symbols/library/${encodeURIComponent(code)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => client.setQueryData(["symbol-library"], data),
  });

  const favorites = library.data?.favorites ?? [];
  const recent = library.data?.recent ?? [];
  const knownEntries = [...favorites, ...recent, ...(searchResults.data?.symbols ?? [])];
  const knownSelected = knownEntries.find((entry) => entry.symbol === symbol);

  const needsStockNameLookup =
    !library.isPending &&
    getQuoteAssetType(symbol) === "stock" &&
    (!knownSelected || knownSelected.name === symbol);
  const stockNames = useStockNames(needsStockNameLookup ? [symbol] : []);
  const stockNameInfo = stockNames.get(symbol);

  const selected: SymbolDirectoryEntry | undefined =
    knownSelected && knownSelected.name !== knownSelected.symbol
      ? knownSelected
      : stockNameInfo
        ? { symbol, name: stockNameInfo.name, market: stockNameInfo.market }
        : knownSelected ?? (symbol === DEFAULT_FALLBACK_SYMBOL ? DEFAULT_FALLBACK_ENTRY : undefined);

  const searching = !!search.trim();
  const searchPending = searching && (search.trim() !== debouncedSearch || searchResults.isFetching);
  const baseRows = library.data?.[tab] ?? [];
  const filteredBaseRows =
    assetFilter === "all"
      ? baseRows
      : baseRows.filter((entry) => getQuoteAssetType(entry.symbol) === assetFilter);
  const rows: SymbolDirectoryEntry[] = searching
    ? searchPending
      ? []
      : (searchResults.data?.symbols ?? [])
    : filteredBaseRows;

  const selectedFavorite = favorites.some((entry) => entry.symbol === symbol);
  const isMinuteActive = QUOTE_MINUTE_TIMEFRAMES.includes(timeframe);

  const choose = (entry: SymbolDirectoryEntry) => {
    const next = new URLSearchParams(params);
    next.set("symbol", entry.symbol);
    setParams(next, { replace: true });
    setSearch("");
    updateLibrary.mutate({ code: entry.symbol, viewed: true });
  };

  const switchTab = (next: SymbolListTab) => {
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  const nextTabForKey = (index: number, key: string): SymbolListTab | null => {
    if (key === "ArrowRight") return SYMBOL_TABS[(index + 1) % SYMBOL_TABS.length]!.id;
    if (key === "ArrowLeft") return SYMBOL_TABS[(index - 1 + SYMBOL_TABS.length) % SYMBOL_TABS.length]!.id;
    if (key === "Home") return SYMBOL_TABS[0]!.id;
    if (key === "End") return SYMBOL_TABS[SYMBOL_TABS.length - 1]!.id;
    return null;
  };

  const emptyMessage =
    searchPending || (!searching && library.isLoading)
      ? "불러오는 중…"
      : searching
        ? "검색 결과가 없습니다."
        : tab === "favorites"
          ? "관심 종목이 없습니다."
          : "최근 조회 종목이 없습니다.";

  const change = ticker.data?.change ?? 0;
  const changePct = ticker.data?.changePct ?? 0;
  const changeSign = change > 0 ? "+" : "";
  const changeClass =
    change > 0 ? "text-gain" : change < 0 ? "text-loss" : "text-muted-foreground";

  return (
    <div className="flex min-h-[580px] flex-col overflow-hidden rounded-xl border bg-card md:h-[calc(100dvh-11rem)] md:flex-row">
      {/* 좌측 메인 차트 영역 */}
      <section className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {symbol && <AssetBadge symbol={symbol} />}
            <h3 className="min-w-0 truncate text-lg font-semibold tracking-tight" title={selected?.name}>
              {selected?.name ?? (symbol || "종목을 선택하세요")}
            </h3>
            {symbol && (
              <span className="shrink-0 text-xs text-muted-foreground">
                {symbol}
                {selected?.market ? ` · ${selected.market}` : ""}
              </span>
            )}
            {symbol && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={updateLibrary.isPending}
                aria-label={selectedFavorite ? "관심 종목 해제" : "관심 종목 추가"}
                title={selectedFavorite ? "관심 종목 해제" : "관심 종목 추가"}
                aria-pressed={selectedFavorite}
                onClick={() => updateLibrary.mutate({ code: symbol, favorite: !selectedFavorite })}
              >
                <Star
                  aria-hidden="true"
                  className={selectedFavorite ? "size-4 fill-amber-400 text-amber-400" : "size-4 text-muted-foreground"}
                />
              </Button>
            )}
          </div>

          {ticker.data && (
            <div className="flex items-baseline gap-2.5 tabular-nums">
              <strong className="text-xl font-bold tracking-tight">
                {formatWon(ticker.data.price)}원
              </strong>
              <span className={`text-sm font-medium ${changeClass}`}>
                {changeSign}
                {formatWon(change)}원 ({changeSign}
                {changePct.toFixed(2)}%)
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1 border-b px-3 py-2" aria-label="봉 주기">
          <Popover open={minuteMenuOpen} onOpenChange={setMinuteMenuOpen}>
            <PopoverTrigger asChild>
              <Button
                variant={isMinuteActive ? "secondary" : "ghost"}
                size="sm"
                aria-label="분봉 주기 선택"
                aria-expanded={minuteMenuOpen}
                className="gap-1"
              >
                <span>{isMinuteActive ? TIMEFRAME_LABELS[timeframe] : "분"}</span>
                <ChevronDown aria-hidden="true" className="size-3.5 opacity-70" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-28 p-1">
              <div className="flex flex-col gap-0.5" role="menu" aria-label="분봉 목록">
                {QUOTE_MINUTE_TIMEFRAMES.map((value) => (
                  <Button
                    key={value}
                    role="menuitemradio"
                    aria-checked={timeframe === value}
                    variant={timeframe === value ? "secondary" : "ghost"}
                    size="sm"
                    className="justify-start"
                    onClick={() => {
                      setTimeframe(value);
                      setMinuteMenuOpen(false);
                    }}
                  >
                    {TIMEFRAME_LABELS[value]}
                  </Button>
                ))}
              </div>
            </PopoverContent>
          </Popover>

          {DIRECT_TIMEFRAMES.map((value) => (
            <Button
              key={value}
              variant={timeframe === value ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={timeframe === value}
              onClick={() => setTimeframe(value)}
            >
              {TIMEFRAME_LABELS[value]}
            </Button>
          ))}
        </div>

        {symbol ? (
          <RecentQuotesChart symbol={symbol} timeframe={timeframe} />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            불러오는 중…
          </div>
        )}
      </section>

      {/* 우측 종목 패널 (접기 가능) */}
      <aside
        aria-label="종목 검색 및 목록"
        className={
          collapsed
            ? "flex shrink-0 items-start justify-center border-t bg-muted/20 p-2 md:w-12 md:border-t-0 md:border-l"
            : "flex w-full shrink-0 flex-col border-t bg-muted/20 md:w-72 md:border-t-0 md:border-l"
        }
      >
        {collapsed ? (
          <Button
            variant="ghost"
            size="icon"
            aria-label="종목 패널 열기"
            onClick={() => setCollapsed(false)}
          >
            <PanelRightOpen className="size-4" />
          </Button>
        ) : (
          <>
            <div className="flex flex-col gap-2.5 border-b p-3">
              <div className="flex items-center justify-between gap-2">
                <div role="tablist" aria-label="종목 목록" className="flex items-center gap-3 text-xs">
                  {SYMBOL_TABS.map((item, index) => (
                    <button
                      key={item.id}
                      ref={(node) => {
                        tabRefs.current[item.id] = node;
                      }}
                      id={`${tabsId}-${item.id}-tab`}
                      role="tab"
                      aria-controls={`${tabsId}-${item.id}-panel`}
                      aria-selected={tab === item.id}
                      tabIndex={tab === item.id ? 0 : -1}
                      className={`border-b-2 pb-1 whitespace-nowrap transition-colors ${
                        tab === item.id
                          ? "border-foreground font-semibold text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() => setTab(item.id)}
                      onKeyDown={(e) => {
                        const next = nextTabForKey(index, e.key);
                        if (next) {
                          e.preventDefault();
                          switchTab(next);
                        }
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="종목 패널 접기"
                  onClick={() => setCollapsed(true)}
                >
                  <PanelRightClose className="size-4" />
                </Button>
              </div>

              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  aria-label="종목 검색 (이름, 종목 코드, 코인 심볼)"
                  placeholder="종목명 · 코드 · 심볼 검색"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="h-8 bg-background pl-8 text-xs"
                />
              </div>

              <div
                role="group"
                aria-label="자산 유형 필터"
                className="grid grid-cols-3 gap-0.5 rounded-lg bg-muted p-0.5 text-xs"
              >
                {ASSET_FILTERS.map((filter) => (
                  <button
                    key={filter.id}
                    type="button"
                    aria-pressed={assetFilter === filter.id}
                    onClick={() => setAssetFilter(filter.id)}
                    className={`rounded-md py-1 font-medium transition-colors ${
                      assetFilter === filter.id
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
            </div>

            {(library.error || searchResults.error || updateLibrary.error) && (
              <p role="alert" className="px-3 pt-2 text-xs text-destructive">
                {errorText(library.error || searchResults.error || updateLibrary.error)}
              </p>
            )}

            <div
              id={`${tabsId}-${tab}-panel`}
              role="tabpanel"
              aria-labelledby={`${tabsId}-${tab}-tab`}
              className="flex-1 overflow-y-auto p-2"
            >
              {rows.map((entry) => {
                const starred = favorites.some((favorite) => favorite.symbol === entry.symbol);
                return (
                  <div
                    key={entry.symbol}
                    className={`flex items-center rounded-md ${
                      symbol === entry.symbol ? "bg-muted" : "hover:bg-muted/60"
                    }`}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 px-2.5 py-2 text-left"
                      onClick={() => choose(entry)}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{entry.name}</span>
                        <AssetBadge symbol={entry.symbol} />
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {entry.symbol}
                        {entry.market ? ` · ${entry.market}` : ""}
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={updateLibrary.isPending}
                      aria-label={`${entry.name} 관심 종목 ${starred ? "해제" : "추가"}`}
                      aria-pressed={starred}
                      onClick={() => updateLibrary.mutate({ code: entry.symbol, favorite: !starred })}
                    >
                      <Star
                        className={
                          starred ? "size-3.5 fill-amber-400 text-amber-400" : "size-3.5 text-muted-foreground"
                        }
                      />
                    </Button>
                  </div>
                );
              })}
              {rows.length === 0 && (
                <p className="px-2.5 py-4 text-xs text-muted-foreground">{emptyMessage}</p>
              )}
            </div>

            {SYMBOL_TABS.filter((item) => item.id !== tab).map((item) => (
              <div
                key={item.id}
                id={`${tabsId}-${item.id}-panel`}
                role="tabpanel"
                aria-labelledby={`${tabsId}-${item.id}-tab`}
                hidden
              />
            ))}
          </>
        )}
      </aside>
    </div>
  );
}
