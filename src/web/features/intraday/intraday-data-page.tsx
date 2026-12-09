import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, PanelLeftClose, PanelLeftOpen, Star } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, postJson } from "@/lib/api-client";
import { useStockNames } from "@/lib/use-stock-names";
import { intradayDate, intradayFirstBacktestDate, intradayRetentionDate, type IntradayChartTimeframe, type IntradayCollection, type IntradayDataOverview, type IntradaySymbolData } from "../../../shared/schemas/intraday";
import type { SymbolDirectoryEntry, SymbolLibrary } from "../../../shared/schemas/symbol-library";
import { IntradayChartView } from "./intraday-chart";

type SymbolListTab = "favorites" | "recent" | "stored";
type SymbolRow = SymbolDirectoryEntry & { stored?: IntradaySymbolData };

const symbolTabs: readonly { id: SymbolListTab; label: string }[] = [
  { id: "favorites", label: "관심 종목" },
  { id: "recent", label: "최근 조회 종목" },
  { id: "stored", label: "데이터 있는 종목" },
];
const timeframes: [IntradayChartTimeframe, string][] = [["1m", "1분"], ["5m", "5분"], ["10m", "10분"], ["15m", "15분"], ["30m", "30분"], ["1h", "1시간"], ["1d", "일"], ["1w", "주"], ["1mo", "월"]];
const time = (ms: number | null) => ms === null ? "없음" : new Date(ms).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
const errorText = (error: unknown) => error instanceof Error ? error.message : "요청에 실패했습니다.";
const storedSummary = (data: IntradaySymbolData) => {
  const count = `${data.bars.toLocaleString("ko-KR")}개`;
  if (data.firstEndMs === null || data.lastEndMs === null) return count;
  const start = intradayDate(data.firstEndMs);
  const end = intradayDate(data.lastEndMs);
  return `${start === end ? start : `${start} ~ ${end}`} · ${count}`;
};

export function IntradayDataPage() {
  const [params, setParams] = useSearchParams();
  const symbol = params.get("symbol") ?? "";
  const [from, setFrom] = useState(intradayRetentionDate());
  const [to, setTo] = useState(intradayDate(Date.now()));
  const [timeframe, setTimeframe] = useState<IntradayChartTimeframe>("5m");
  const [tab, setTab] = useState<SymbolListTab>("favorites");
  const [collapsed, setCollapsed] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const tabsId = useId();
  const tabRefs = useRef<Record<SymbolListTab, HTMLButtonElement | null>>({
    favorites: null,
    recent: null,
    stored: null,
  });
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [collectFrom, setCollectFrom] = useState(from);
  const [collectTo, setCollectTo] = useState(to);
  const client = useQueryClient();
  const navigate = useNavigate();
  const library = useQuery({ queryKey: ["symbol-library"], queryFn: () => api<SymbolLibrary>("/symbols/library") });
  const searchResults = useQuery({
    queryKey: ["intraday-symbols", debouncedSearch],
    queryFn: () => api<{ symbols: SymbolDirectoryEntry[] }>(`/intraday/symbols?${new URLSearchParams({ q: debouncedSearch })}`),
    enabled: !!debouncedSearch,
  });
  const overview = useQuery({
    queryKey: ["intraday-data"],
    queryFn: () => api<IntradayDataOverview>("/intraday/data"),
    refetchInterval: (q) => q.state.data?.collections.some((c) => ["QUEUED", "RUNNING"].includes(c.status)) ? 1000 : false,
  });
  const updateLibrary = useMutation({
    scope: { id: "symbol-library" },
    mutationFn: ({ code, ...body }: { code: string; favorite?: boolean; viewed?: true }) => api<SymbolLibrary>(`/symbols/library/${encodeURIComponent(code)}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: (data) => client.setQueryData(["symbol-library"], data),
  });
  const collect = useMutation({
    mutationFn: () => postJson<IntradayCollection>("/intraday/collections", { symbol, period: { from: collectFrom, to: collectTo } }),
    onSuccess: () => {
      setDialogOpen(false);
      void client.invalidateQueries({ queryKey: ["intraday-data"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      toast.success("분봉 데이터 수집을 시작했습니다.", { action: { label: "작업 보기", onClick: () => navigate("/jobs") } });
    },
  });
  const favorites = library.data?.favorites ?? [];
  const recent = library.data?.recent ?? [];
  const storedData = (overview.data?.symbols ?? [])
    .filter((entry) => entry.bars > 0)
    .sort((a, b) => (a.updatedAtMs !== b.updatedAtMs ? b.updatedAtMs - a.updatedAtMs : a.symbol.localeCompare(b.symbol)));
  const knownBySymbol = new Map(
    [...favorites, ...recent, ...(searchResults.data?.symbols ?? [])]
      .filter((entry) => entry.name && entry.name !== entry.symbol)
      .map((entry) => [entry.symbol, entry]),
  );
  // 데이터 있는 종목 탭은 보관 종목 전체를 한 번에 조회해 즐겨찾기·선택 변경 시 재조회를 피한다.
  const lookupSymbols = tab === "stored"
    ? storedData.map((entry) => entry.symbol).sort()
    : !library.isPending && /^\d{6}$/.test(symbol) && !knownBySymbol.has(symbol)
      ? [symbol]
      : [];
  const stockNames = useStockNames(lookupSymbols);
  const storedRows: SymbolRow[] = storedData.map((data) => {
    const known = knownBySymbol.get(data.symbol);
    const info = stockNames.get(data.symbol);
    return {
      symbol: data.symbol,
      name: info?.name || known?.name || data.symbol,
      market: info?.market || known?.market || "",
      stored: data,
    };
  });
  const searching = !!search.trim();
  const searchPending = searching && (search.trim() !== debouncedSearch || searchResults.isFetching);
  const rows: SymbolRow[] = searching
    ? (searchPending ? [] : searchResults.data?.symbols ?? [])
    : tab === "stored"
      ? storedRows
      : (library.data?.[tab] ?? []);
  const knownSelected = [...favorites, ...recent, ...(searchResults.data?.symbols ?? [])].find((entry) => entry.symbol === symbol);
  const selectedInfo = stockNames.get(symbol);
  const selected = knownSelected && knownSelected.name !== knownSelected.symbol
    ? knownSelected
    : selectedInfo
      ? { symbol, name: selectedInfo.name, market: selectedInfo.market }
      : knownSelected ?? storedRows.find((entry) => entry.symbol === symbol);
  const stored = overview.data?.symbols.find((entry) => entry.symbol === symbol);
  const activeCollections = overview.data?.collections.filter((entry) => entry.status === "QUEUED" || entry.status === "RUNNING") ?? [];
  const collecting = activeCollections.some((entry) => entry.status === "RUNNING");
  const selectedFavorite = favorites.some((entry) => entry.symbol === symbol);
  const choose = (entry: SymbolDirectoryEntry) => {
    const next = new URLSearchParams(params);
    next.set("symbol", entry.symbol);
    setParams(next, { replace: true });
    setSearch("");
    updateLibrary.mutate({ code: entry.symbol, viewed: true });
  };
  const quickRange = (days: number) => {
    const end = intradayDate(Date.now());
    const start = intradayDate(Date.parse(`${end}T00:00:00+09:00`) - (days - 1) * 86_400_000);
    setFrom(start < intradayRetentionDate() ? intradayRetentionDate() : start);
    setTo(end);
  };
  const yesterday = intradayDate(Date.now() - 86_400_000);
  const switchTab = (next: SymbolListTab) => {
    setTab(next);
    tabRefs.current[next]?.focus();
  };
  const nextTabForKey = (index: number, key: string): SymbolListTab | null => {
    if (key === "ArrowRight") return symbolTabs[(index + 1) % symbolTabs.length]!.id;
    if (key === "ArrowLeft") return symbolTabs[(index - 1 + symbolTabs.length) % symbolTabs.length]!.id;
    if (key === "Home") return symbolTabs[0]!.id;
    if (key === "End") return symbolTabs[symbolTabs.length - 1]!.id;
    return null;
  };
  const listLoading = tab === "stored" ? overview.isLoading : library.isLoading;
  const emptyMessage = searchPending || (!searching && listLoading)
    ? "불러오는 중…"
    : searching
      ? "검색 결과가 없습니다."
      : tab === "stored" && overview.error
        ? "목록을 불러오지 못했습니다."
        : tab === "favorites"
          ? "관심 종목이 없습니다."
          : tab === "recent"
            ? "최근 조회 종목이 없습니다."
            : "데이터가 있는 종목이 없습니다.";
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h3 className="text-xl font-semibold">최근 시세</h3><p className="text-sm text-muted-foreground">최근 1년 시세를 분·시간·일·주·월 단위로 살펴보세요.</p></div>
        <div className="ml-auto flex flex-col items-end gap-2">
          <div role="status" aria-label="분봉 수집 상태" className="flex h-5 items-center gap-1.5 text-sm text-muted-foreground">
            {activeCollections.length > 0 && <><LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /><span>{collecting ? "수집 중" : "수집 대기"} · {activeCollections.length}건</span></>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" asChild><Link to={`/backtests/intraday/new?${new URLSearchParams({ symbol, from: from < intradayFirstBacktestDate() ? intradayFirstBacktestDate() : from, to: to > yesterday ? yesterday : to })}`}>이 조건으로 백테스트</Link></Button>
            <Button disabled={!/^\d{6}$/.test(symbol)} onClick={() => { setCollectFrom(from); setCollectTo(to); collect.reset(); setDialogOpen(true); }}>데이터 수집</Button>
          </div>
        </div>
      </div>
      {overview.error && <Alert variant="destructive"><AlertDescription>{errorText(overview.error)}</AlertDescription></Alert>}
      {overview.data && !overview.data.configured && <Alert variant="destructive"><AlertDescription>시세 수집을 사용할 수 없습니다. 연결 설정을 확인하세요.</AlertDescription></Alert>}
      <div className={`flex gap-4 ${collapsed ? "flex-row items-start" : "flex-col md:flex-row md:items-stretch"}`}>
        <aside className={collapsed ? "w-12 shrink-0 border-r pr-2" : "w-full shrink-0 border-b pb-3 md:w-64 lg:w-76 md:border-r md:border-b-0 md:pr-3 md:pb-0"} aria-label="종목 검색 및 목록">
          {collapsed ? <Button variant="ghost" size="icon" aria-label="종목 패널 열기" onClick={() => setCollapsed(false)}><PanelLeftOpen /></Button> : <>
            <div className="flex items-start justify-between gap-1 py-2">
              <div role="tablist" aria-label="종목 목록" className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 pt-1.5 text-xs">
                {symbolTabs.map((item, index) => (
                  <button
                    key={item.id}
                    ref={(node) => { tabRefs.current[item.id] = node; }}
                    id={`${tabsId}-${item.id}-tab`}
                    role="tab"
                    aria-controls={`${tabsId}-${item.id}-panel`}
                    aria-selected={tab === item.id}
                    tabIndex={tab === item.id ? 0 : -1}
                    className={`whitespace-nowrap ${tab === item.id ? "font-semibold text-foreground" : "text-muted-foreground"}`}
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
              <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label="종목 패널 접기" onClick={() => setCollapsed(true)}><PanelLeftClose /></Button>
            </div>
            <div className="p-3"><Input aria-label="종목 검색 (이름 또는 6자리 코드)" placeholder="종목명 또는 종목 코드 검색" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
            {(library.error || searchResults.error || updateLibrary.error) && <p role="alert" className="px-3 pb-2 text-sm text-destructive">{errorText(library.error || searchResults.error || updateLibrary.error)}</p>}
            <div id={`${tabsId}-${tab}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}-tab`} className="max-h-96 overflow-y-auto pb-2">
              {rows.map((entry) => {
                const starred = favorites.some((favorite) => favorite.symbol === entry.symbol);
                return <div key={entry.symbol} className={`flex items-center rounded-md ${symbol === entry.symbol ? "bg-muted" : "hover:bg-muted/50"}`}>
                  <button className="min-w-0 flex-1 px-3 py-2 text-left" onClick={() => choose(entry)}>
                    <span className="block truncate text-sm font-medium">{entry.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{entry.symbol}{entry.market ? ` · ${entry.market}` : ""}</span>
                    {entry.stored && <span className="block truncate text-[11px] text-muted-foreground">{storedSummary(entry.stored)}</span>}
                  </button>
                  <Button variant="ghost" size="icon-sm" disabled={updateLibrary.isPending} aria-label={`${entry.name} 관심 종목 ${starred ? "해제" : "추가"}`} aria-pressed={starred} onClick={() => updateLibrary.mutate({ code: entry.symbol, favorite: !starred })}><Star className={starred ? "fill-amber-400 text-amber-400" : "text-muted-foreground"} /></Button>
                </div>;
              })}
              {rows.length === 0 && <p className="px-3 py-4 text-sm text-muted-foreground">{emptyMessage}</p>}
            </div>
            {symbolTabs.filter((item) => item.id !== tab).map((item) => (
              <div key={item.id} id={`${tabsId}-${item.id}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${item.id}-tab`} hidden />
            ))}
          </>}
        </aside>
        <section className="min-w-0 flex-1 space-y-4">
          <div>
            <div className="flex min-w-0 items-center gap-1">
              <h4 className="min-w-0 truncate text-lg font-semibold" title={selected?.name}>{selected?.name ?? (symbol || "종목을 선택하세요")}</h4>
              {symbol && <Button variant="ghost" size="icon-sm" disabled={updateLibrary.isPending} aria-label={selectedFavorite ? "관심 종목 해제" : "관심 종목 추가"} title={selectedFavorite ? "관심 종목 해제" : "관심 종목 추가"} aria-pressed={selectedFavorite} onClick={() => updateLibrary.mutate({ code: symbol, favorite: !selectedFavorite })}><Star aria-hidden="true" className={selectedFavorite ? "fill-amber-400 text-amber-400" : "text-muted-foreground"} /></Button>}
            </div>
            {symbol && <p className="text-sm text-muted-foreground">{symbol}{selected?.market ? ` · ${selected.market}` : ""}</p>}
          </div>
          <div className="flex flex-wrap gap-1" aria-label="봉 주기">{timeframes.map(([value, label]) => <Button key={value} variant={timeframe === value ? "secondary" : "ghost"} size="sm" aria-pressed={timeframe === value} onClick={() => setTimeframe(value)}>{label}</Button>)}</div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1 text-xs text-muted-foreground">시작일<Input type="date" min={intradayRetentionDate()} max={intradayDate(Date.now())} value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="grid gap-1 text-xs text-muted-foreground">종료일<Input type="date" min={intradayRetentionDate()} max={intradayDate(Date.now())} value={to} onChange={(e) => setTo(e.target.value)} /></label>
            <div className="flex flex-wrap gap-1" aria-label="조회 기간">{[[1, "1일"], [7, "1주"], [30, "1개월"], [365, "1년"]].map(([days, label]) => <Button key={days} variant="outline" size="sm" onClick={() => quickRange(Number(days))}>{label}</Button>)}</div>
          </div>
          <IntradayChartView symbol={symbol} from={from} to={to} timeframe={timeframe} showSummary />
          <p className="text-xs text-muted-foreground">보관 범위: {stored ? `${time(stored.firstEndMs)} ~ ${time(stored.lastEndMs)} · ${stored.bars.toLocaleString("ko-KR")}개` : "없음"} · 보관된 1분봉 기준 · 09:00–15:20 KST · 수정주가 미적용</p>
        </section>
      </div>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}><DialogContent>
        <DialogHeader><DialogTitle>분봉 데이터 수집</DialogTitle><DialogDescription>{selected?.name ?? symbol} · {symbol}<br />누락된 날짜만 하루 단위로 수집합니다. 완료·실패는 알림과 작업 기록에서 확인하세요.</DialogDescription></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1">시작일<Input type="date" min={intradayRetentionDate()} max={intradayDate(Date.now())} value={collectFrom} onChange={(e) => setCollectFrom(e.target.value)} /></label>
          <label className="grid gap-1">종료일<Input type="date" min={intradayRetentionDate()} max={intradayDate(Date.now())} value={collectTo} onChange={(e) => setCollectTo(e.target.value)} /></label>
        </div>
        {collect.error && <Alert variant="destructive" role="alert"><AlertDescription>{errorText(collect.error)}</AlertDescription></Alert>}
        <DialogFooter><Button variant="outline" onClick={() => setDialogOpen(false)}>닫기</Button><Button disabled={collect.isPending || !collectFrom || !collectTo || collectFrom > collectTo || collectFrom < intradayRetentionDate() || collectTo > intradayDate(Date.now())} onClick={() => collect.mutate()}>수집 시작</Button></DialogFooter>
      </DialogContent></Dialog>
    </div>
  );
}
