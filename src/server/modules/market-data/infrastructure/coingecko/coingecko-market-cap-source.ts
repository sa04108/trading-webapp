/** CoinGecko 공개 시가총액 순위 API에서 상위 코인 티커(대문자) 목록을 조회한다. */
export async function fetchCoinGeckoMarketCapSymbols(signal?: AbortSignal): Promise<string[]> {
  const url =
    "https://api.coingecko.com/api/v3/coins/markets?vs_currency=krw&order=market_cap_desc&per_page=250&page=1";
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000);
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "quant-platform/1.0",
    },
    signal: requestSignal,
  });
  if (!response.ok) {
    throw new Error(`CoinGecko 시가총액 조회 실패: HTTP ${response.status}`);
  }
  const data: unknown = await response.json();
  if (!Array.isArray(data)) {
    throw new Error("CoinGecko 시가총액 응답 형식이 올바르지 않습니다");
  }
  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const raw = (row as Record<string, unknown>).symbol;
    if (typeof raw !== "string") continue;
    const upper = raw.trim().toUpperCase();
    if (!upper || !/^[A-Z0-9]+$/.test(upper) || seen.has(upper)) continue;
    seen.add(upper);
    symbols.push(upper);
  }
  return symbols;
}
