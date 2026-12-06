import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  CRYPTO_TIMEFRAME_MS,
  type CryptoCandle,
  type CryptoTimeframe,
} from "../../../shared/crypto-short-term.js";
import { fetchUpbitMinuteCandles, UPBIT_CANDLE_FINALITY_DELAY_MS } from "./upbit-client.js";

interface StoredMonthFile {
  version: 1;
  market: string;
  timeframe: CryptoTimeframe;
  /** 이 월 파일에서 업비트 조회를 완료한 확정 범위 [coveredFromMs, coveredToMs]. */
  coveredFromMs: number;
  coveredToMs: number;
  candles: CryptoCandle[];
}

export type CryptoCandleFetcher = typeof fetchUpbitMinuteCandles;

function monthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function monthBounds(key: string): { startMs: number; endMs: number } {
  const [yearStr, monthStr] = key.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const startMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(year, month, 1, 0, 0, 0, 0);
  return { startMs, endMs };
}

function listMonthKeys(fromMs: number, toMs: number): string[] {
  const keys: string[] = [];
  const start = new Date(fromMs);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  while (Date.UTC(year, month, 1) < toMs) {
    keys.push(`${year}-${String(month + 1).padStart(2, "0")}`);
    month++;
    if (month === 12) {
      month = 0;
      year++;
    }
  }
  return keys;
}

/**
 * 업비트 단기 캔들을 $DATA_ROOT/crypto-candles 아래 월별 gzip JSON으로 보관한다.
 * 운영 SQLite(app.sqlite) 비대화를 막고 이미 확보한 과거 확정 구간은 재조회하지 않는다.
 */
export class CryptoCandleStore {
  private readonly rootDir: string;
  private readonly fetchCandles: CryptoCandleFetcher;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(options: {
    dataRoot: string;
    fetcher?: CryptoCandleFetcher;
    now?: () => number;
  }) {
    this.rootDir = path.join(options.dataRoot, "crypto-candles");
    this.fetchCandles = options.fetcher ?? fetchUpbitMinuteCandles;
    this.now = options.now ?? Date.now;
  }

  private filePath(market: string, timeframe: CryptoTimeframe, month: string): string {
    return path.join(this.rootDir, market, timeframe, `${month}.json.gz`);
  }

  private readMonth(market: string, timeframe: CryptoTimeframe, month: string): StoredMonthFile | null {
    const file = this.filePath(market, timeframe, month);
    if (!fs.existsSync(file)) return null;
    try {
      const raw = zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
      const parsed = JSON.parse(raw) as StoredMonthFile;
      if (
        parsed.version !== 1 ||
        parsed.market !== market ||
        parsed.timeframe !== timeframe ||
        !Array.isArray(parsed.candles)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private writeMonth(month: string, payload: StoredMonthFile): void {
    const file = this.filePath(payload.market, payload.timeframe, month);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
    try {
      fs.writeFileSync(tmp, compressed);
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  private async ensureMonth(
    market: string,
    timeframe: CryptoTimeframe,
    month: string,
    needFromMs: number,
    needToMs: number,
    signal?: AbortSignal,
  ): Promise<CryptoCandle[]> {
    const key = `${market}:${timeframe}:${month}`;
    // 같은 월 파일의 동시 수집·쓰기를 직렬화한다.
    const previous = this.inflight.get(key) ?? Promise.resolve();
    let result: CryptoCandle[] = [];
    const current = previous
      .catch(() => {})
      .then(async () => {
        const unitMs = CRYPTO_TIMEFRAME_MS[timeframe];
        const latestFinalEndMs =
          Math.floor((this.now() - UPBIT_CANDLE_FINALITY_DELAY_MS) / unitMs) * unitMs;
        const { startMs: monthStart, endMs: monthEnd } = monthBounds(month);
        const reqFrom = Math.max(monthStart, Math.floor(needFromMs / unitMs) * unitMs);
        const reqTo = Math.min(monthEnd, Math.ceil(needToMs / unitMs) * unitMs, latestFinalEndMs);

        const existing = this.readMonth(market, timeframe, month);
        if (reqTo < reqFrom + unitMs) {
          result = existing?.candles ?? [];
          return;
        }

        const missingRanges: Array<[number, number]> = [];
        if (!existing) {
          missingRanges.push([reqFrom, reqTo]);
        } else {
          if (reqFrom < existing.coveredFromMs) {
            missingRanges.push([reqFrom, Math.min(reqTo, existing.coveredFromMs)]);
          }
          if (reqTo > existing.coveredToMs) {
            missingRanges.push([Math.max(reqFrom, existing.coveredToMs), reqTo]);
          }
        }

        if (missingRanges.length === 0 && existing) {
          result = existing.candles;
          return;
        }

        const merged = new Map<number, CryptoCandle>();
        for (const bar of existing?.candles ?? []) {
          merged.set(bar.startMs, bar);
        }
        for (const [from, to] of missingRanges) {
          if (to < from + unitMs) continue;
          const fetched = await this.fetchCandles(market, timeframe, from, to, {
            signal,
            nowMs: this.now(),
          });
          for (const bar of fetched) {
            if (bar.startMs >= monthStart && bar.startMs < monthEnd) {
              merged.set(bar.startMs, bar);
            }
          }
        }

        const candles = [...merged.values()].sort((a, b) => a.startMs - b.startMs);
        const nextPayload: StoredMonthFile = {
          version: 1,
          market,
          timeframe,
          coveredFromMs: existing ? Math.min(existing.coveredFromMs, reqFrom) : reqFrom,
          coveredToMs: existing ? Math.max(existing.coveredToMs, reqTo) : reqTo,
          candles,
        };
        this.writeMonth(month, nextPayload);
        result = candles;
      });
    this.inflight.set(key, current);
    try {
      await current;
      return result;
    } finally {
      if (this.inflight.get(key) === current) {
        this.inflight.delete(key);
      }
    }
  }

  /**
   * [fromMs, toMs] 구간의 확정 캔들을 로컬 캐시와 업비트 API에서 조합해 반환한다.
   * 동일 종목·타임프레임의 과거 확정 월은 네트워크 없이 재사용한다.
   */
  async ensureRange(
    market: string,
    timeframe: CryptoTimeframe,
    fromMs: number,
    toMs: number,
    signal?: AbortSignal,
  ): Promise<{ candles: CryptoCandle[]; sha256: string }> {
    const months = listMonthKeys(fromMs, toMs);
    const collected: CryptoCandle[] = [];
    for (const month of months) {
      signal?.throwIfAborted();
      const monthCandles = await this.ensureMonth(market, timeframe, month, fromMs, toMs, signal);
      for (const bar of monthCandles) {
        if (bar.startMs >= fromMs && bar.endMs <= toMs) {
          collected.push(bar);
        }
      }
    }
    collected.sort((a, b) => a.startMs - b.startMs);
    const sha256 = createHash("sha256").update(JSON.stringify(collected)).digest("hex");
    return { candles: collected, sha256 };
  }

  /** 테스트·점검용 월 키 계산기. */
  static monthKey = monthKey;
}
