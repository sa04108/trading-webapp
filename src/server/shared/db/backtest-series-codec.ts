import { gunzipSync, gzipSync } from "node:zlib";

export type BacktestSeriesTuple = readonly [tsMs: number, value: number];

/**
 * 시계열 튜플 배열을 빠른 gzip(level 1) BLOB으로 인코딩한다.
 * 빈 시계열도 유효한 gzip BLOB으로 저장해 읽기 경로를 단순화한다.
 */
export function encodeBacktestSeriesBlob(
  points: readonly BacktestSeriesTuple[],
): Buffer {
  return gzipSync(Buffer.from(JSON.stringify(points), "utf8"), { level: 1 });
}

/**
 * gzip 압축 BLOB과 마이그레이션으로 생성된 비압축 JSON BLOB/문자열을 모두 디코딩한다.
 */
export function decodeBacktestSeriesBlob(
  raw: Buffer | Uint8Array | string | null | undefined,
): Array<[number, number]> {
  if (raw == null) return [];
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (buf.length === 0) return [];
    const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    text = (isGzip ? gunzipSync(buf) : buf).toString("utf8");
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) return [];
  return parsed as Array<[number, number]>;
}
