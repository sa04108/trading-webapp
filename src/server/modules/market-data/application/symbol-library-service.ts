import type Database from "better-sqlite3";
import type { StockInfo } from "../../../../runtime/modules/market-data/application/ports.js";
import {
  COIN_SYMBOL_REGEX,
  STOCK_SYMBOL_REGEX,
  type QuoteAssetFilter,
} from "../../../../shared/schemas/recent-quotes.js";
import type { SymbolDirectoryEntry, SymbolLibrary } from "../../../../shared/schemas/symbol-library.js";
import type { LocalSymbolNameSource } from "./symbol-info-service.js";

const validStockCode = (code: string) => STOCK_SYMBOL_REGEX.test(code);
const validCoinSymbol = (symbol: string) => COIN_SYMBOL_REGEX.test(symbol);

export interface CoinDirectoryInput {
  market: string;
  koreanName: string;
}

export class SymbolLibraryService implements LocalSymbolNameSource {
  constructor(private readonly sqlite: Database.Database, private readonly now: () => number = Date.now) {}

  /** 기존 종목 마스터를 검색 사전에 반영한다. 토스로 확인한 이름을 오래된 로컬 값으로 덮지 않는다. */
  private seed(): void {
    this.sqlite.prepare(`INSERT INTO symbol_directory (symbol, name, market, source, updated_at_ms)
      SELECT short_code, name, market, 'local', recorded_at_ms FROM data.symbol_master_versions
      WHERE valid_to_date IS NULL AND length(short_code) = 6 AND short_code NOT GLOB '*[^0-9]*'
      ON CONFLICT(symbol) DO UPDATE SET name = excluded.name, market = excluded.market, updated_at_ms = excluded.updated_at_ms
      WHERE symbol_directory.source = 'local' AND excluded.updated_at_ms > symbol_directory.updated_at_ms`).run();
    this.sqlite.prepare(`INSERT OR IGNORE INTO symbol_directory (symbol, name, market, source, updated_at_ms)
      SELECT code, name, market, 'local', created_at_ms FROM data.symbols
      WHERE name IS NOT NULL AND trim(name) != '' AND name != code AND length(code) = 6 AND code NOT GLOB '*[^0-9]*'`).run();
  }

  rememberNames(stocks: readonly StockInfo[]): void {
    const upsert = this.sqlite.prepare(`INSERT INTO symbol_directory (symbol, name, market, source, updated_at_ms)
      VALUES (?, ?, ?, 'toss', ?) ON CONFLICT(symbol) DO UPDATE SET name = excluded.name, market = excluded.market,
      source = excluded.source, updated_at_ms = excluded.updated_at_ms`);
    this.sqlite.transaction(() => {
      for (const stock of stocks) {
        if (validStockCode(stock.symbol) && stock.name.trim() && stock.name !== stock.symbol)
          upsert.run(stock.symbol, stock.name, stock.market, this.now());
      }
    })();
  }

  /** 업비트 원화 마켓 목록을 검색 사전에 반영한다. */
  rememberCoins(coins: readonly CoinDirectoryInput[]): void {
    const upsert = this.sqlite.prepare(`INSERT INTO symbol_directory (symbol, name, market, source, updated_at_ms)
      VALUES (?, ?, 'UPBIT', 'upbit', ?) ON CONFLICT(symbol) DO UPDATE SET name = excluded.name, market = excluded.market,
      source = excluded.source, updated_at_ms = excluded.updated_at_ms`);
    this.sqlite.transaction(() => {
      const now = this.now();
      for (const coin of coins) {
        const name = coin.koreanName.trim();
        if (validCoinSymbol(coin.market) && name) {
          upsert.run(coin.market, name, now);
        }
      }
    })();
  }

  getLocalNames(codes: readonly string[]): ReadonlyMap<string, { name: string; market: string }> {
    this.seed();
    const find = this.sqlite.prepare("SELECT name, market FROM symbol_directory WHERE symbol = ?");
    const result = new Map<string, { name: string; market: string }>();
    for (const code of codes) {
      const row = find.get(code) as { name: string; market: string } | undefined;
      if (row) result.set(code, row);
    }
    return result;
  }

  async search(query: string, lookup: (codes: string[]) => Promise<StockInfo[]>): Promise<SymbolDirectoryEntry[]> {
    this.seed();
    if (validStockCode(query) && !this.sqlite.prepare("SELECT 1 FROM symbol_directory WHERE symbol = ? AND trim(name) != '' AND name != symbol").get(query)) {
      this.rememberNames(await lookup([query]));
    }
    const escaped = query.replace(/\s/g, "").replace(/[\\%_]/g, "\\$&");
    const matches = this.sqlite.prepare(`SELECT symbol, name, market FROM symbol_directory
      WHERE length(symbol) = 6 AND symbol NOT GLOB '*[^0-9]*'
        AND (replace(name, ' ', '') LIKE ? ESCAPE '\\' OR symbol LIKE ? ESCAPE '\\')
      ORDER BY CASE WHEN symbol = ? OR name = ? THEN 0 ELSE 1 END, name, symbol LIMIT 20`)
      .all(`%${escaped}%`, `${escaped}%`, query, query) as SymbolDirectoryEntry[];
    // 연결이 없어도 이미 저장된 시세는 코드로 선택한다. 미확인 이름은 사전에 저장하지 않는다.
    return matches.length === 0 && validStockCode(query) ? [{ symbol: query, name: query, market: "" }] : matches;
  }

  /** 주식과 코인을 통합 검색한다(자산 필터 지원). */
  async searchAll(
    query: string,
    assetFilter: QuoteAssetFilter,
    lookupStock: (codes: string[]) => Promise<StockInfo[]>,
  ): Promise<SymbolDirectoryEntry[]> {
    this.seed();
    const trimmed = query.trim();
    if (!trimmed) return [];
    const upper = trimmed.toUpperCase();
    if (
      assetFilter !== "coin" &&
      validStockCode(trimmed) &&
      !this.sqlite.prepare("SELECT 1 FROM symbol_directory WHERE symbol = ? AND trim(name) != '' AND name != symbol").get(trimmed)
    ) {
      this.rememberNames(await lookupStock([trimmed]));
    }
    const escaped = trimmed.replace(/\s/g, "").replace(/[\\%_]/g, "\\$&");
    const escapedUpper = upper.replace(/\s/g, "").replace(/[\\%_]/g, "\\$&");
    const assetClause =
      assetFilter === "stock"
        ? "length(symbol) = 6 AND symbol NOT GLOB '*[^0-9]*'"
        : assetFilter === "coin"
          ? "symbol LIKE 'KRW-%'"
          : "((length(symbol) = 6 AND symbol NOT GLOB '*[^0-9]*') OR symbol LIKE 'KRW-%')";
    const krwCandidate = upper.startsWith("KRW-") ? upper : `KRW-${upper}`;
    const matches = this.sqlite.prepare(`SELECT symbol, name, market FROM symbol_directory
      WHERE ${assetClause}
        AND (replace(name, ' ', '') LIKE ? ESCAPE '\\' OR upper(symbol) LIKE ? ESCAPE '\\')
      ORDER BY CASE
        WHEN upper(symbol) = ? OR upper(symbol) = ? OR name = ? THEN 0
        WHEN upper(symbol) LIKE ? ESCAPE '\\' THEN 1
        ELSE 2
      END, name, symbol LIMIT 30`)
      .all(
        `%${escaped}%`,
        `%${escapedUpper}%`,
        upper,
        krwCandidate,
        trimmed,
        `KRW-${escapedUpper}%`,
      ) as SymbolDirectoryEntry[];
    if (matches.length === 0) {
      if (assetFilter !== "coin" && validStockCode(trimmed)) {
        return [{ symbol: trimmed, name: trimmed, market: "" }];
      }
      if (assetFilter !== "stock" && validCoinSymbol(upper)) {
        return [{ symbol: upper, name: upper, market: "UPBIT" }];
      }
    }
    return matches;
  }

  /** 로컬 KRX 시가총액 스냅샷 기준 최신 거래일의 시가총액 상위 국내 주식 목록을 반환한다. */
  listTopStocksByMarketCap(): SymbolDirectoryEntry[] {
    this.seed();
    const latestMetricsDate = (
      this.sqlite
        .prepare("SELECT max(date) AS d FROM data.daily_selection_metrics WHERE market_cap_krw IS NOT NULL")
        .get() as { d: string | null } | undefined
    )?.d;
    const latestCapDate = (
      this.sqlite
        .prepare("SELECT max(date) AS d FROM data.symbol_master_market_caps")
        .get() as { d: string | null } | undefined
    )?.d;

    const useMetrics =
      latestMetricsDate !== null &&
      latestMetricsDate !== undefined &&
      (!latestCapDate || latestMetricsDate >= latestCapDate);
    const targetDate = useMetrics ? latestMetricsDate : latestCapDate;
    if (!targetDate) return [];

    const sourceTable = useMetrics ? "data.daily_selection_metrics" : "data.symbol_master_market_caps";
    const rows = this.sqlite
      .prepare(
        `WITH active_master AS (
           SELECT standard_code, short_code, name, market,
                  ROW_NUMBER() OVER (
                    PARTITION BY standard_code
                    ORDER BY CASE WHEN valid_to_date IS NULL THEN 0 ELSE 1 END, valid_from_date DESC, recorded_at_ms DESC
                  ) AS rn
           FROM data.symbol_master_versions
           WHERE length(short_code) = 6 AND short_code NOT GLOB '*[^0-9]*'
         )
         SELECT m.short_code AS symbol,
                COALESCE(NULLIF(trim(d.name), ''), m.name) AS name,
                COALESCE(NULLIF(trim(d.market), ''), m.market) AS market
         FROM ${sourceTable} c
         JOIN active_master m ON m.standard_code = c.standard_code AND m.rn = 1
         LEFT JOIN symbol_directory d ON d.symbol = m.short_code
         WHERE c.date = ? AND c.market_cap_krw IS NOT NULL AND CAST(c.market_cap_krw AS INTEGER) > 0
         ORDER BY CAST(c.market_cap_krw AS INTEGER) DESC, m.short_code ASC`,
      )
      .all(targetDate) as SymbolDirectoryEntry[];

    const dedup = new Map<string, SymbolDirectoryEntry>();
    for (const row of rows) {
      if (!dedup.has(row.symbol)) dedup.set(row.symbol, row);
    }
    return [...dedup.values()];
  }

  list(ownerId: string): SymbolLibrary {
    this.seed();
    const rows = (column: "favorite_at_ms" | "viewed_at_ms") => this.sqlite.prepare(`
      SELECT l.symbol, COALESCE(d.name, l.symbol) AS name, COALESCE(d.market, '') AS market
      FROM symbol_library l LEFT JOIN symbol_directory d ON d.symbol = l.symbol
      WHERE l.owner_id = ? AND l.${column} IS NOT NULL ORDER BY l.${column} DESC, l.symbol LIMIT 100`)
      .all(ownerId) as SymbolDirectoryEntry[];
    return { favorites: rows("favorite_at_ms"), recent: rows("viewed_at_ms").slice(0, 30) };
  }

  update(ownerId: string, symbol: string, change: { favorite?: boolean; viewed?: true }): SymbolLibrary {
    this.sqlite.transaction(() => {
      if (change.favorite === true) {
        const count = this.sqlite.prepare("SELECT count(*) AS n FROM symbol_library WHERE owner_id = ? AND favorite_at_ms IS NOT NULL AND symbol != ?")
          .get(ownerId, symbol) as { n: number };
        if (count.n >= 100) throw new Error("관심 종목은 최대 100개까지 등록할 수 있습니다.");
      }
      this.sqlite.prepare("INSERT OR IGNORE INTO symbol_library (owner_id, symbol) VALUES (?, ?)").run(ownerId, symbol);
      if (change.favorite !== undefined) this.sqlite.prepare("UPDATE symbol_library SET favorite_at_ms = ? WHERE owner_id = ? AND symbol = ?")
        .run(change.favorite ? this.now() : null, ownerId, symbol);
      if (change.viewed) {
        // 같은 밀리초에 연속 조회해도 최신 조회 순서를 유지한다.
        this.sqlite.prepare(`UPDATE symbol_library SET viewed_at_ms = max(?, COALESCE((SELECT max(viewed_at_ms) + 1 FROM symbol_library WHERE owner_id = ?), 0))
          WHERE owner_id = ? AND symbol = ?`).run(this.now(), ownerId, ownerId, symbol);
        this.sqlite.prepare(`UPDATE symbol_library SET viewed_at_ms = NULL WHERE owner_id = ? AND symbol NOT IN (
          SELECT symbol FROM symbol_library WHERE owner_id = ? AND viewed_at_ms IS NOT NULL ORDER BY viewed_at_ms DESC, symbol LIMIT 30
        )`).run(ownerId, ownerId);
      }
      this.sqlite.prepare("DELETE FROM symbol_library WHERE owner_id = ? AND favorite_at_ms IS NULL AND viewed_at_ms IS NULL").run(ownerId);
    })();
    return this.list(ownerId);
  }
}
