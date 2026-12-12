import { useInfiniteQuery } from "@tanstack/react-query";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  TickMarkType,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { LoaderCircle } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import {
  computeBarChangePct,
  formatCompactChartPrice,
  getQuoteAssetType,
  mergeQuoteBarPages,
  type QuoteBar,
  type QuoteCandlesResponse,
  type QuoteTimeframe,
} from "../../../shared/schemas/recent-quotes";

interface RecentQuotesChartProps {
  symbol: string;
  timeframe: QuoteTimeframe;
}

const kstDateTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const kstDateOnly = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const kstTick = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const kstDay = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "2-digit",
  day: "2-digit",
});
const kstMonth = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
});
const kstYear = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
});

const timestamp = (ms: number) => Math.floor(ms / 1000) as UTCTimestamp;
const seconds = (time: Time) => (typeof time === "number" ? time : 0);

function formatBarPrice(value: number): string {
  const abs = Math.abs(value);
  const maxFrac = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return new Intl.NumberFormat("ko-KR", { maximumFractionDigits: maxFrac }).format(value);
}

function formatVolume(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 }).format(value);
}

function priceFormatForBars(bars: readonly QuoteBar[]): { precision: number; minMove: number } {
  const sample = bars[bars.length - 1]?.close ?? 1000;
  if (sample >= 1000) return { precision: 0, minMove: 1 };
  if (sample >= 100) return { precision: 1, minMove: 0.1 };
  if (sample >= 1) return { precision: 2, minMove: 0.01 };
  return { precision: 4, minMove: 0.0001 };
}

export function RecentQuotesChart({ symbol, timeframe }: RecentQuotesChartProps) {
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candlesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const barIndexBySecRef = useRef<Map<number, number>>(new Map());
  const prevFirstTimeRef = useRef<number | null>(null);
  const prevLengthRef = useRef<number>(0);
  const hasMoreRef = useRef(false);
  const fetchingNextRef = useRef(false);
  const fetchNextRef = useRef<() => void>(() => {});

  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const valid = getQuoteAssetType(symbol) !== null;

  const query = useInfiniteQuery({
    queryKey: ["recent-quotes-candles", symbol, timeframe],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ symbol, timeframe });
      if (pageParam !== undefined) params.set("beforeMs", String(pageParam));
      return api<QuoteCandlesResponse>(`/quotes/candles?${params}`, { signal });
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextBeforeMs !== null ? lastPage.nextBeforeMs : undefined,
    enabled: valid,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const bars = useMemo(
    () => (query.data?.pages ? mergeQuoteBarPages(query.data.pages) : []),
    [query.data?.pages],
  );

  hasMoreRef.current = Boolean(query.hasNextPage);
  fetchingNextRef.current = query.isFetchingNextPage || query.isLoading;
  fetchNextRef.current = () => {
    if (hasMoreRef.current && !fetchingNextRef.current) {
      void query.fetchNextPage();
    }
  };

  // 종목·봉 주기·테마가 바뀔 때만 차트 인스턴스를 새로 만든다.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    prevFirstTimeRef.current = null;
    prevLengthRef.current = 0;
    barIndexBySecRef.current = new Map();
    setHoveredIndex(null);

    const background = dark ? "#0a0a0a" : "#ffffff";
    const foreground = dark ? "#a3a3a3" : "#737373";
    const grid = dark ? "#262626" : "#f1f1f1";
    const isCalendar = timeframe === "1d" || timeframe === "1w" || timeframe === "1mo";

    const chart = createChart(element, {
      width: element.clientWidth,
      height: Math.max(360, element.clientHeight),
      layout: {
        background: { type: ColorType.Solid, color: background },
        textColor: foreground,
        attributionLogo: true,
      },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: grid },
      timeScale: {
        borderColor: grid,
        timeVisible: !isCalendar,
        secondsVisible: false,
        tickMarkFormatter: (t: Time, type: TickMarkType) => {
          const ms = seconds(t) * 1000;
          if (type === TickMarkType.Year) return kstYear.format(ms);
          if (type === TickMarkType.Month || timeframe === "1mo") return kstMonth.format(ms);
          if (type === TickMarkType.DayOfMonth || isCalendar) return kstDay.format(ms);
          return kstTick.format(ms);
        },
      },
      localization: {
        timeFormatter: (t: Time) => {
          const ms = seconds(t) * 1000;
          return isCalendar ? kstDateOnly.format(ms) : kstDateTime.format(ms);
        },
        locale: "ko-KR",
      },
      crosshair: { mode: 0 },
    });

    const candles = chart.addSeries(CandlestickSeries, {
      upColor: "#ef4444",
      downColor: "#3b82f6",
      borderUpColor: "#ef4444",
      borderDownColor: "#3b82f6",
      wickUpColor: "#ef4444",
      wickDownColor: "#3b82f6",
      priceFormat: { type: "custom", formatter: formatCompactChartPrice, minMove: 1 },
    });
    const volume = chart.addSeries(
      HistogramSeries,
      { priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false },
      1,
    );
    chart.panes()[0]?.setStretchFactor(4);
    chart.panes()[1]?.setStretchFactor(1);

    chartRef.current = chart;
    candlesRef.current = candles;
    volumeRef.current = volume;

    const onCrosshair = (param: Parameters<Parameters<typeof chart.subscribeCrosshairMove>[0]>[0]) => {
      const data = param.seriesData.get(candles) as CandlestickData<Time> | undefined;
      const idx = data && typeof data.time === "number" ? barIndexBySecRef.current.get(data.time) : undefined;
      setHoveredIndex(idx ?? null);
    };
    const onRangeChange = (range: { from: number; to: number } | null) => {
      if (!range) return;
      if (range.from < 20 && hasMoreRef.current && !fetchingNextRef.current) {
        fetchNextRef.current();
      }
    };

    chart.subscribeCrosshairMove(onCrosshair);
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);

    const observer = new ResizeObserver(() => {
      if (!containerRef.current) return;
      chart.applyOptions({
        width: containerRef.current.clientWidth,
        height: Math.max(360, containerRef.current.clientHeight),
      });
    });
    observer.observe(element);

    return () => {
      observer.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
      chart.remove();
      chartRef.current = null;
      candlesRef.current = null;
      volumeRef.current = null;
    };
  }, [symbol, timeframe, dark]);

  // 과거 페이지가 추가될 때는 보고 있던 논리 범위를 보정해 화면이 튀지 않게 한다.
  useEffect(() => {
    const chart = chartRef.current;
    const candles = candlesRef.current;
    const volume = volumeRef.current;
    if (!chart || !candles || !volume) return;

    barIndexBySecRef.current = new Map(bars.map((bar, index) => [Math.floor(bar.timeMs / 1000), index]));

    if (bars.length === 0) {
      candles.setData([]);
      volume.setData([]);
      prevFirstTimeRef.current = null;
      prevLengthRef.current = 0;
      return;
    }

    const fmt = priceFormatForBars(bars);
    candles.applyOptions({
      priceFormat: { type: "custom", formatter: formatCompactChartPrice, minMove: fmt.minMove },
    });

    const prevRange = chart.timeScale().getVisibleLogicalRange();
    const prevFirstTime = prevFirstTimeRef.current;
    const prevLength = prevLengthRef.current;

    candles.setData(
      bars.map((bar) => ({
        time: timestamp(bar.timeMs),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    );
    volume.setData(
      bars.map((bar) => ({
        time: timestamp(bar.timeMs),
        value: bar.volume,
        color: bar.close >= bar.open ? "#ef444488" : "#3b82f688",
      })),
    );

    if (prevLength === 0) {
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, bars.length - 100),
        to: bars.length + 3,
      });
    } else if (prevFirstTime !== null && bars[0]!.timeMs < prevFirstTime && prevRange) {
      const added = bars.length - prevLength;
      if (added > 0) {
        chart.timeScale().setVisibleLogicalRange({
          from: prevRange.from + added,
          to: prevRange.to + added,
        });
      }
    }

    prevFirstTimeRef.current = bars[0]!.timeMs;
    prevLengthRef.current = bars.length;
  }, [bars]);

  const displayedIndex =
    hoveredIndex !== null && hoveredIndex < bars.length
      ? hoveredIndex
      : bars.length > 0
        ? bars.length - 1
        : -1;
  const displayed = displayedIndex >= 0 ? bars[displayedIndex]! : null;
  const displayedChangePct = displayedIndex >= 0 ? computeBarChangePct(bars, displayedIndex) : null;
  const isCalendar = timeframe === "1d" || timeframe === "1w" || timeframe === "1mo";
  const loading = query.isLoading || query.isFetchingNextPage;

  return (
    <div className="relative isolate z-0 flex-1 min-h-[420px] bg-background">
      <div
        ref={containerRef}
        role="img"
        aria-label="가격 캔들 및 거래량 차트. 드래그하여 과거 시세를 불러오고 스크롤하여 확대하거나 축소할 수 있습니다."
        className="h-full w-full"
      />

      {displayed && (
        <div
          aria-live="off"
          className="pointer-events-none absolute top-2.5 left-3 z-[2] flex flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground tabular-nums backdrop-blur-xs"
        >
          <span>{isCalendar ? kstDateOnly.format(displayed.timeMs) : kstDateTime.format(displayed.timeMs)}</span>
          <span>
            시 <strong className="font-medium text-foreground">{formatBarPrice(displayed.open)}</strong>
          </span>
          <span>
            고 <strong className="font-medium text-gain">{formatBarPrice(displayed.high)}</strong>
          </span>
          <span>
            저 <strong className="font-medium text-loss">{formatBarPrice(displayed.low)}</strong>
          </span>
          <span>
            종 <strong className="font-medium text-foreground">{formatBarPrice(displayed.close)}</strong>
          </span>
          {displayedChangePct !== null && (
            <strong
              className={
                displayedChangePct > 0
                  ? "font-medium text-gain"
                  : displayedChangePct < 0
                    ? "font-medium text-loss"
                    : "font-medium text-muted-foreground"
              }
            >
              {displayedChangePct > 0 ? "+" : ""}
              {displayedChangePct.toFixed(2)}%
            </strong>
          )}
          <span>
            거래량 <strong className="font-medium text-foreground">{formatVolume(displayed.volume)}</strong>
          </span>
        </div>
      )}

      {loading && (
        <div
          role="status"
          aria-label="차트 불러오는 중"
          className="pointer-events-none absolute top-10 left-3 z-[2] inline-flex items-center gap-1.5 rounded-full border bg-background/95 px-2.5 py-1 text-xs text-muted-foreground shadow-xs"
        >
          <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
          <span>불러오는 중</span>
        </div>
      )}

      {query.error && bars.length === 0 && (
        <div
          role="alert"
          className="absolute inset-0 z-[3] flex items-center justify-center bg-background/80 p-6 text-sm text-destructive"
        >
          {query.error instanceof Error ? query.error.message : "차트를 불러오지 못했습니다."}
        </div>
      )}

      {!loading && !query.error && bars.length === 0 && valid && (
        <div className="pointer-events-none absolute inset-0 z-[3] flex items-center justify-center text-sm text-muted-foreground">
          표시할 시세가 없습니다.
        </div>
      )}
    </div>
  );
}
