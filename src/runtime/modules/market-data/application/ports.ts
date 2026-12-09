import type { Candle, Market, Timeframe } from "../domain/candle.js";
import type {
  KrxDailyTradeRow,
  KrxIssueBaseInfoRow,
  KrxMarket,
} from "../domain/krx-universe-types.js";
import type {
  BenchmarkPoint,
  CryptoBenchmarkId,
  FredBenchmarkId,
  KrxBenchmarkId,
} from "../../../../shared/schemas/benchmark.js";

export type {
  KrxDailyTradeRow,
  KrxIssueBaseInfoRow,
  KrxMarket,
} from "../domain/krx-universe-types.js";

/** 스펙 §8 시장 데이터 Port */
export interface CandleQuery {
  /**
   * 데이터셋 축이 없다 — 봉은 종목에 종속되고 데이터셋은 참조만 갖는다
   * (설계 2026-07-31-symbol-as-first-class). 같은 종목을 여러 데이터셋이 참조해도
   * 물리 사본은 하나다.
   */
  readonly market: Market;
  readonly timeframe: Timeframe;
  readonly symbols: readonly string[];
  readonly fromTsMs?: number;
  readonly toTsMs?: number;
}

export interface ClosePricePoint {
  readonly symbol: string;
  readonly tsMs: number;
  readonly close: number;
}

export interface CandleRepository {
  getCandles(query: CandleQuery): AsyncIterable<Candle>;
  /**
   * 짧은 범위의 bulk 소비자가 봉마다 async-generator Promise를 만들지 않게 한다.
   * 장기간·대용량 호출자는 메모리 상한을 지키기 위해 getCandles를 사용한다.
   */
  getCandlesArray?(query: CandleQuery): Promise<readonly Candle[]>;
  /**
   * 유니버스 등락 순위처럼 종가만 쓰는 소비자를 위한 최소 projection이다.
   * OHLCV Candle 객체를 전부 만들지 않으면서도 저장된 봉의 유효성 규칙은 보존한다.
   */
  getClosePricesBySymbol?(
    query: CandleQuery,
  ): Promise<ReadonlyMap<string, readonly ClosePricePoint[]>>;
  /** 저장된 봉의 시작 시각 목록 (coverage 계산용) */
  getTimestamps(
    market: Market,
    timeframe: Timeframe,
    symbol: string,
  ): Promise<number[]>;
}

export interface KrxHistoricalUniverseSource {
  fetchIssueBaseInfo(
    market: KrxMarket,
    isoDate: string,
    options?: { readonly requireExisting?: boolean },
  ): Promise<readonly KrxIssueBaseInfoRow[]>;
  /** 두 시장 모두 공식 개장일로 확인된 경우에만 참이다. */
  isOfficialTradingDay?(isoDate: string): boolean;
  fetchDailyTrades(
    market: KrxMarket,
    isoDate: string,
    options?: { readonly requireExisting?: boolean },
  ): Promise<readonly KrxDailyTradeRow[]>;
  /** 해당 날짜의 대표지수 종가. 휴장일은 null이다. 테스트용 옛 소스는 생략할 수 있다. */
  fetchBenchmarkClose?(
    benchmarkId: KrxBenchmarkId,
    isoDate: string,
  ): Promise<number | null>;
  /**
   * 오늘(KST) 가장 많이 부른 엔드포인트의 호출 수. KRX 한도가 엔드포인트마다 따로 걸려 있어
   * 총합으로 재면 남은 여력을 실제보다 적게 본다.
   */
  todayMaxEndpointCallCount(): number;
}

export interface FredBenchmarkSource {
  fetchBenchmarkRange(
    benchmarkId: FredBenchmarkId,
    from: string,
    to: string,
  ): Promise<readonly BenchmarkPoint[]>;
}

export interface CryptoBenchmarkSource {
  fetchBenchmarkRange(
    benchmarkId: CryptoBenchmarkId,
    from: string,
    to: string,
  ): Promise<readonly BenchmarkPoint[]>;
}

/** 종목 참조 정보 (코드 → 이름). 이름 검색(이름 → 코드)은 소스가 제공하지 않는다. */
export interface StockInfo {
  readonly symbol: string;
  readonly name: string;
  readonly englishName: string | null;
  readonly market: string;
  readonly status: string; // ACTIVE | DELISTED | ...
  /**
   * 발행주식수. 소스가 주지 않으면 null — 0 으로 채우면 시가총액 0원인 종목이 되어
   * 정렬 맨 끝에 조용히 박힌다. "모른다" 와 "작다" 는 구분돼야 한다.
   */
  readonly sharesOutstanding: number | null;
}

/**
 * `getStockInfo` 배치 조회 결과. "모른다"(stocks 에 없음)와 "못 물어봤다"(failedSymbols)
 * 를 구분한다 — 청크 하나가 네트워크·레이트리밋으로 실패한 코드는 소스가 실제로
 * 모르는 게 아니므로, 호출부(SymbolInfoService)가 이 둘을 다르게 다뤄야 한다
 * (전자만 부정 캐시 대상이다).
 */
export interface StockInfoBatchResult {
  readonly stocks: readonly StockInfo[];
  /** 조회 자체가 실패해 결과를 알 수 없게 된 코드 — 다음 조회에서 재시도돼야 한다 */
  readonly failedSymbols: readonly string[];
}

export interface StockInfoSource {
  /** 코드 목록의 기본 정보 조회. 성공한 조회에서 모르는 심볼은 stocks 에서 빠진다. */
  getStockInfo(symbols: readonly string[]): Promise<StockInfoBatchResult>;
}

// 아래 에러들은 포트 계약의 일부다 — 어댑터(infrastructure)가 던지고 애플리케이션이
// 잡는다. broker 쪽에 정의하면 애플리케이션이 §7 방향을 어겨야만 잡을 수 있다.

export class StockInfoSourceNotConfiguredError extends Error {
  constructor() {
    super(
      "증권사 API 자격 증명이 설정되지 않았습니다. 종목 이름 조회에 필요합니다.",
    );
    this.name = "StockInfoSourceNotConfiguredError";
  }
}

export class KrxNotConfiguredError extends Error {
  constructor() {
    super(
      "KRX Open API 키와 API별 승인이 필요합니다. 키를 설정하고 필요한 API 사용 승인을 받으세요.",
    );
    this.name = "KrxNotConfiguredError";
  }
}

export class FredNotConfiguredError extends Error {
  constructor() {
    super("FRED API 키가 설정되지 않았습니다. FRED_API_KEY를 설정하세요.");
    this.name = "FredNotConfiguredError";
  }
}

export class FredContractError extends Error {
  constructor(message = "FRED 응답이 예상한 계약과 다릅니다.") {
    super(message);
    this.name = "FredContractError";
  }
}

export class UpbitBenchmarkContractError extends Error {
  constructor(message = "업비트 일봉 벤치마크 응답이 예상한 계약과 다릅니다.") {
    super(message);
    this.name = "UpbitBenchmarkContractError";
  }
}

export class KrxApprovalExpiredError extends Error {
  constructor(
    message = "KRX Open API 사용 승인이 만료되었습니다. API별 승인 상태를 확인하세요.",
  ) {
    super(message);
    this.name = "KrxApprovalExpiredError";
  }
}

export class KrxContractError extends Error {
  constructor(message = "KRX 응답이 예상한 계약과 다릅니다.") {
    super(message);
    this.name = "KrxContractError";
  }
}

export class KrxQuotaError extends Error {
  constructor(
    message = "KRX Open API 호출 한도를 초과했습니다. 잠시 후 다시 시도하세요.",
  ) {
    super(message);
    this.name = "KrxQuotaError";
  }
}
