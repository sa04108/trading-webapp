import { ProviderRequestBlockedError } from "../../../../shared/provider-request-policy.js";
import type { DartPendingFilingStore } from "./dart-pending-filing-store.js";
import { createHash } from "node:crypto";
import type { ProviderRequestPolicy, ProviderRequestPermit, ProviderSourceState } from "../../../../shared/provider-request-policy.js";
import type { DartCorpCodeSnapshotStore } from "./dart-corp-code-cache.js";
import type { Clock } from "../../../../../runtime/shared/clock.js";
import type { Logger } from "../../../../shared/logger.js";
import type { ExternalApiUsage } from "../../../../shared/db/external-api-usage.js";
import { RestClient } from "../../../../shared/rest-client.js";
import { measureSync } from "../../../../../runtime/shared/diagnostics.js";
import { kstDateOf } from "../../../../../runtime/modules/market-data/domain/kst-date.js";
import {
  DartQuotaError,
  FactSourceNotConfiguredError,
  type FactIngestionGap,
  type FactIngestionResult,
  type FactSource,
  type FactSourceRequestHooks,
  type FetchFinancialsRequest,
  type PeriodicFiling,
} from "../../../../../runtime/modules/facts/application/ports.js";
import type { Fact } from "../../../../../runtime/modules/facts/domain/fact.js";
import {
  DART_MIN_INTERVAL_MS,
  filableReportCount,
} from "../../../../../runtime/modules/facts/domain/sync-plan.js";
import {
  createDartCorpCodeCache,
  type CorpCodeResolver,
} from "./dart-corp-code-cache.js";
import {
  hasIssuePriceAbovePar,
  isDashStyleRow,
  isExplicitNonHolderDecreaseRow,
  isZeroOrDashQuantity,
  parseAmount,
  parseFinancialRows,
  parseIssuanceRows,
  receiptDateToAsOfTsMs,
  issuedShareChange,
  normalizeDateKey,
  REPORT_CODE_TO_QUARTER,
  REPORT_ORDER,
  type DartFinancialRow,
  type DartIssuanceRow,
  type DartReportCode,
} from "./dart-report-parser.js";
import type {
  DartRawSnapshotKey,
  DartRawSnapshotStore,
} from "./dart-raw-snapshot-store.js";
import { DartRawSnapshotError, dartRawSnapshotKeyId } from "./dart-raw-snapshot-store.js";

// 서로 다른 preview scope도 같은 저장소의 동일 물리 요청은 한 번만 진행한다.
const rawStoreRequests = new WeakMap<DartRawSnapshotStore, Map<string, Promise<readonly unknown[]>>>();

export interface DartConfig {
  /** 예: https://opendart.fss.or.kr */
  readonly baseUrl: string;
  readonly apiKey: string;
}

interface DartEnvelope<T> {
  readonly status: string;
  readonly message: string;
  readonly list?: readonly T[];
}

interface DartShareRow {
  readonly rcept_no: string;
  /** 주식 종류 구분. '보통주' / '우선주' / '합계' */
  readonly se: string;
  /** 발행한 주식의 총수 */
  readonly istc_totqy: string;
  /** 해당 정기보고서 표의 기준일 */
  readonly stlm_dt: string;
  /** 누적 감자 수량 */
  readonly redc?: string;
  /** 누적 이익소각 수량 */
  readonly profit_incnr?: string;
  /** 누적 상환주식 상환 수량 */
  readonly rdmstk_repy?: string;
  /** 누적 기타 감소 수량 */
  readonly etc?: string;
}

/** 공시검색(list.json) 응답 한 건 — 이 어댑터가 소비하는 필드만 */
interface DartFilingRow {
  readonly stock_code?: string;
  readonly report_nm?: string;
  readonly rcept_no?: string;
  readonly rcept_dt?: string;
}

function readDartString(row: unknown, field: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value = (row as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

/** 행 순서와 중복을 제외한 API 접수번호 집합을 비교한다. 식별자가 없으면 재사용하지 않는다. */
function sameReceipts(left: readonly unknown[], right: readonly unknown[]): boolean {
  const receipts = (rows: readonly unknown[]): string | null => {
    const values = new Set<string>();
    for (const row of rows) {
      const receipt = readDartString(row, "rcept_no");
      if (receipt === null || !/^\d{14}$/.test(receipt)) return null;
      values.add(receipt);
    }
    return [...values].sort().join(",");
  };
  const previous = receipts(left);
  return previous !== null && previous === receipts(right);
}

function issuanceKey(row: DartIssuanceRow): string {
  return [
    readDartString(row, "isu_dcrs_de") ?? "",
    readDartString(row, "isu_dcrs_stle") ?? "",
    readDartString(row, "isu_dcrs_stock_knd") ?? "",
    readDartString(row, "isu_dcrs_qy") ?? "",
  ].join("|");
}

function parseOptionalShareComponent(row: unknown, field: string): number | null {
  const raw = readDartString(row, field);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "-") return 0;
  const parsed = parseAmount(trimmed);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

interface SharesAtPeriod {
  readonly dateKey: string;
  readonly shares: number;
  readonly asOfTsMs?: number | null;
  readonly backwardAmbiguous?: boolean;
  readonly reduction?: number | null;
  readonly profitCancellation?: number | null;
  readonly redemption?: number | null;
  readonly etcDecrease?: number | null;
}

/** 같은 기준일의 서로 다른 공시가 충돌하면 어느 한쪽도 근거로 쓰지 않는다. */
function reliableShareSnapshot(snapshot: SharesAtPeriod, snapshots: readonly SharesAtPeriod[]): boolean {
  return !snapshot.backwardAmbiguous && !snapshots.some((other) =>
    other.dateKey === snapshot.dateKey && (other.backwardAmbiguous || other.shares !== snapshot.shares),
  );
}

interface OrderedIssuedShareChange {
  readonly row: DartIssuanceRow;
  readonly order: number;
  readonly dateKey: string;
  readonly delta: number | null;
}

function isAmbiguousSplitRow(row: DartIssuanceRow): boolean {
  const rawStyle = readDartString(row, "isu_dcrs_stle");
  if (rawStyle === null) return false;
  const style = rawStyle.replace(/\s/g, "");
  return (
    style.includes("분할") && !style.includes("병합") && !style.includes("감자")
  );
}

/**
 * DART의 '주식분할'은 액면분할 증가뿐 아니라 회사분할 감소에도 쓰인다. 문자열만으로
 * 부호를 정하지 않고, 바로 전·후 분기 주식수와 그 사이 irdsSttus 전체 증감을 재생했을
 * 때 증가·감소 중 정확히 일치하는 방향을 확정한다. 어느 방향도 맞지 않으면 원문 수량
 * 모순으로 분리해 잘못된 fact를 만들지 않는다.
 */
interface AmbiguousSplitInference {
  readonly increasingRows: ReadonlySet<DartIssuanceRow>;
  readonly decreasingRows: ReadonlySet<DartIssuanceRow>;
  readonly contradictedRows: ReadonlySet<DartIssuanceRow>;
  readonly quantityOverrides: ReadonlyMap<DartIssuanceRow, number>;
}

interface NonHolderDashAndZeroInference {
  readonly skipRows: ReadonlySet<DartIssuanceRow>;
  readonly deltaOverrides: ReadonlyMap<DartIssuanceRow, number>;
}

/**
 * 분기 주식총수(stockTotqySttus)의 누적 감소 항목과 전후 총주식수로
 * 발행형태가 '-'인 이익소각·상환 행과 변동 수량이 '-'/'0'인 무변동 행(액면감액 무상감자 등)을
 * 정확 일치 기준으로 입증한다.
 */
function inferNonHolderDashAndZeroRows(
  rows: readonly DartIssuanceRow[],
  sharesByPeriod: readonly SharesAtPeriod[],
): NonHolderDashAndZeroInference {
  const skipRows = new Set<DartIssuanceRow>();
  const deltaOverrides = new Map<DartIssuanceRow, number>();
  const baseChanges = rows.flatMap((row, order): OrderedIssuedShareChange[] => {
    const change = issuedShareChange(row);
    return change === null ? [] : [{ row, order, ...change }];
  });
  if (baseChanges.length === 0 || sharesByPeriod.length < 2) {
    return { skipRows, deltaOverrides };
  }

  // (anchor, next] 분기 구간별로 행을 묶어 누적 항목과 총주식수 등식을 검증한다.
  const intervals = new Map<
    string,
    {
      readonly anchor: SharesAtPeriod;
      readonly next: SharesAtPeriod;
      readonly items: OrderedIssuedShareChange[];
    }
  >();
  for (const item of baseChanges) {
    let anchor: SharesAtPeriod | undefined;
    let next: SharesAtPeriod | undefined;
    for (const snapshot of sharesByPeriod) {
      if (snapshot.dateKey < item.dateKey) anchor = snapshot;
      else if (next === undefined) next = snapshot;
    }
    if (
      anchor === undefined ||
      next === undefined ||
      !reliableShareSnapshot(anchor, sharesByPeriod) ||
      !reliableShareSnapshot(next, sharesByPeriod)
    )
      continue;
    const key = `${anchor.dateKey}|${next.dateKey}`;
    const bucket = intervals.get(key) ?? { anchor, next, items: [] };
    bucket.items.push(item);
    intervals.set(key, bucket);
  }

  const positiveRowQty = (row: DartIssuanceRow): number | null => {
    const raw = readDartString(row, "isu_dcrs_qy");
    if (raw === null) return null;
    const parsed = parseAmount(raw);
    return parsed !== null && Number.isSafeInteger(parsed) && parsed > 0
      ? parsed
      : null;
  };

  for (const { anchor, next, items } of intervals.values()) {
    // 1) 감자·기타감소 변동이 없고 이익소각·상환주식 상환 누적분 증가가 '-' 행 합계와 정확히 일치할 때
    if (
      anchor.reduction != null &&
      next.reduction != null &&
      anchor.etcDecrease != null &&
      next.etcDecrease != null &&
      anchor.profitCancellation != null &&
      next.profitCancellation != null &&
      anchor.redemption != null &&
      next.redemption != null
    ) {
      const redcDelta = next.reduction - anchor.reduction;
      const etcDelta = next.etcDecrease - anchor.etcDecrease;
      const nonHolderDecDelta =
        next.profitCancellation -
        anchor.profitCancellation +
        (next.redemption - anchor.redemption);
      if (redcDelta === 0 && etcDelta === 0 && nonHolderDecDelta > 0) {
        let explicitDecSum = 0;
        let hasUnreadableExplicitDec = false;
        const dashWithQty: Array<{ row: DartIssuanceRow; qty: number }> = [];
        for (const item of items) {
          if (isExplicitNonHolderDecreaseRow(item.row)) {
            const qty = positiveRowQty(item.row);
            if (qty === null) hasUnreadableExplicitDec = true;
            else explicitDecSum += qty;
          } else if (isDashStyleRow(item.row)) {
            const qty = positiveRowQty(item.row);
            if (qty !== null) dashWithQty.push({ row: item.row, qty });
          }
        }
        const remainingNonHolderDec = nonHolderDecDelta - explicitDecSum;
        if (
          !hasUnreadableExplicitDec &&
          remainingNonHolderDec > 0 &&
          dashWithQty.length > 0
        ) {
          const allSum = dashWithQty.reduce((sum, entry) => sum + entry.qty, 0);
          const nonPriceAbovePar = dashWithQty.filter(
            (entry) => !hasIssuePriceAbovePar(entry.row),
          );
          const nonPriceAboveParSum = nonPriceAbovePar.reduce(
            (sum, entry) => sum + entry.qty,
            0,
          );
          const matched =
            allSum === remainingNonHolderDec
              ? dashWithQty
              : nonPriceAbovePar.length > 0 &&
                  nonPriceAboveParSum === remainingNonHolderDec
                ? nonPriceAbovePar
                : [];
          for (const entry of matched) {
            skipRows.add(entry.row);
            deltaOverrides.set(entry.row, -entry.qty);
          }
        }
      }
    }

    // 2) 발행가액 > 액면가인 '-' 행이 구간 내 유일한 미확정 증감이면 전후 총주식수로 부호를 확정한다.
    const unresolvedPriceAbovePar: Array<{ row: DartIssuanceRow; qty: number }> = [];
    let otherUnknownCount = 0;
    let knownDeltaSum = 0;
    for (const item of items) {
      const effectiveDelta = deltaOverrides.has(item.row)
        ? deltaOverrides.get(item.row)!
        : item.delta;
      if (effectiveDelta !== null) {
        knownDeltaSum += effectiveDelta;
      } else if (isDashStyleRow(item.row) && hasIssuePriceAbovePar(item.row)) {
        const qty = positiveRowQty(item.row);
        if (qty !== null) unresolvedPriceAbovePar.push({ row: item.row, qty });
        else otherUnknownCount += 1;
      } else {
        otherUnknownCount += 1;
      }
    }
    if (unresolvedPriceAbovePar.length === 1 && otherUnknownCount === 0) {
      const only = unresolvedPriceAbovePar[0]!;
      if (anchor.shares + knownDeltaSum + only.qty === next.shares) {
        deltaOverrides.set(only.row, only.qty);
      } else if (anchor.shares + knownDeltaSum - only.qty === next.shares) {
        deltaOverrides.set(only.row, -only.qty);
      }
    }

    // 3) 변동 수량이 '-' 또는 '0'인 행은 나머지 알려진 변동만으로 전후 총주식수가 정확히 일치할 때 무변동으로 입증한다.
    const zeroRows: DartIssuanceRow[] = [];
    let allNonZeroKnown = true;
    let nonZeroDeltaSum = 0;
    for (const item of items) {
      const rawQty = readDartString(item.row, "isu_dcrs_qy");
      if (isZeroOrDashQuantity(rawQty)) {
        zeroRows.push(item.row);
        continue;
      }
      const effectiveDelta = deltaOverrides.has(item.row)
        ? deltaOverrides.get(item.row)!
        : item.delta;
      if (effectiveDelta === null) {
        allNonZeroKnown = false;
        break;
      }
      nonZeroDeltaSum += effectiveDelta;
    }
    if (
      zeroRows.length > 0 &&
      allNonZeroKnown &&
      anchor.shares + nonZeroDeltaSum === next.shares
    ) {
      for (const row of zeroRows) {
        skipRows.add(row);
        deltaOverrides.set(row, 0);
      }
    }
  }

  return { skipRows, deltaOverrides };
}

function inferAmbiguousSplitRows(
  rows: readonly DartIssuanceRow[],
  sharesByPeriod: readonly SharesAtPeriod[],
  deltaOverrides: ReadonlyMap<DartIssuanceRow, number> = new Map(),
): AmbiguousSplitInference {
  const changes = rows
    .flatMap((row, order): OrderedIssuedShareChange[] => {
      const change = issuedShareChange(row, undefined, deltaOverrides.get(row));
      return change === null ? [] : [{ row, order, ...change }];
    })
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || a.order - b.order);
  const increasingRows = new Set<DartIssuanceRow>();
  const decreasingRows = new Set<DartIssuanceRow>();
  const contradictedRows = new Set<DartIssuanceRow>();
  const quantityOverrides = new Map<DartIssuanceRow, number>();

  for (const target of changes) {
    if (
      !isAmbiguousSplitRow(target.row) ||
      target.delta === null ||
      target.delta <= 0
    )
      continue;
    let anchor: SharesAtPeriod | undefined;
    let next: SharesAtPeriod | undefined;
    for (const snapshot of sharesByPeriod) {
      if (snapshot.dateKey < target.dateKey) anchor = snapshot;
      else if (next === undefined) next = snapshot;
    }
    if (anchor === undefined || next === undefined) continue;
    if (!reliableShareSnapshot(anchor, sharesByPeriod) || !reliableShareSnapshot(next, sharesByPeriod)) {
      contradictedRows.add(target.row);
      continue;
    }
    const interval = changes.filter(
      (change) =>
        change.dateKey > anchor.dateKey && change.dateKey <= next.dateKey,
    );
    if (interval.some((change) => change.delta === null)) continue;
    const defaultAfter =
      anchor.shares +
      interval.reduce((sum, change) => sum + (change.delta ?? 0), 0);
    const decreaseAfter = defaultAfter - 2 * target.delta;
    if (defaultAfter === next.shares) {
      increasingRows.add(target.row);
      continue;
    }
    if (decreaseAfter === next.shares) {
      decreasingRows.add(target.row);
      continue;
    }
    // 일부 상장사는 '주식분할'의 변동 수량 칸에 순증가분 대신 분할 후 총 발행주식수를 기재한다.
    // 분할 직전 주식수의 정확 정수배(2배 이상)이고 이후 변동 합산이 분기 주식수와 정확히 일치할 때만 복구한다.
    let beforeDeltaSum = 0;
    let afterDeltaSum = 0;
    let seenTarget = false;
    for (const change of interval) {
      if (change.row === target.row) {
        seenTarget = true;
        continue;
      }
      if (!seenTarget) beforeDeltaSum += change.delta!;
      else afterDeltaSum += change.delta!;
    }
    const beforeShares = anchor.shares + beforeDeltaSum;
    if (
      seenTarget &&
      beforeShares > 0 &&
      target.delta > beforeShares &&
      target.delta % beforeShares === 0 &&
      target.delta + afterDeltaSum === next.shares
    ) {
      increasingRows.add(target.row);
      quantityOverrides.set(target.row, target.delta - beforeShares);
      continue;
    }
    contradictedRows.add(target.row);
  }
  return { increasingRows, decreasingRows, contradictedRows, quantityOverrides };
}

function splitEventIdentity(row: DartIssuanceRow): string | null {
  if (!isAmbiguousSplitRow(row)) return null;
  const rawDate = readDartString(row, "isu_dcrs_de");
  const dateKey = rawDate === null ? null : normalizeDateKey(rawDate);
  if (dateKey === null) return null;
  const stockKind =
    readDartString(row, "isu_dcrs_stock_knd")?.replace(/\s/g, "") ?? "";
  return `${dateKey}|${stockKind}`;
}

/**
 * 최신 누적표의 분할 수량이 전후 주식수와 모순되면 같은 사건의 과거 공시 중 독립적인
 * 주식수 snapshot으로 정확히 입증되는 행만 복구한다. 최신이라는 이유만으로 단위가
 * 깨진 행을 쓰지 않되, 과거 값이 단순히 더 그럴듯하다는 추측만으로 정정공시를 되돌리지
 * 않도록 일치 조건은 정확값으로 제한한다.
 */
function repairContradictedSplitRows(
  latestRows: readonly DartIssuanceRow[],
  earlierSnapshots: readonly (readonly DartIssuanceRow[])[],
  sharesByPeriod: readonly SharesAtPeriod[],
): readonly DartIssuanceRow[] {
  const repaired = [...latestRows];

  for (let index = 0; index < repaired.length; index += 1) {
    const target = repaired[index]!;
    const identity = splitEventIdentity(target);
    if (identity === null) continue;
    const currentNonHolder = inferNonHolderDashAndZeroRows(
      repaired,
      sharesByPeriod,
    );
    if (
      !inferAmbiguousSplitRows(
        repaired,
        sharesByPeriod,
        currentNonHolder.deltaOverrides,
      ).contradictedRows.has(target)
    )
      continue;

    let replacement: DartIssuanceRow | undefined;
    for (
      let snapshotIndex = earlierSnapshots.length - 1;
      snapshotIndex >= 0;
      snapshotIndex -= 1
    ) {
      const candidates = earlierSnapshots[snapshotIndex]!.filter(
        (row) => splitEventIdentity(row) === identity,
      );
      for (const candidate of candidates) {
        const patched = repaired.map((row, rowIndex) =>
          rowIndex === index ? candidate : row,
        );
        const patchedNonHolder = inferNonHolderDashAndZeroRows(
          patched,
          sharesByPeriod,
        );
        const inference = inferAmbiguousSplitRows(
          patched,
          sharesByPeriod,
          patchedNonHolder.deltaOverrides,
        );
        if (
          inference.increasingRows.has(candidate) ||
          inference.decreasingRows.has(candidate)
        ) {
          replacement = candidate;
          break;
        }
      }
      if (replacement !== undefined) break;
    }
    if (replacement !== undefined) repaired[index] = replacement;
  }

  return repaired;
}

/** 공시검색 봉투 — 목록 API 만 페이지 정보를 함께 준다 */
interface DartListEnvelope {
  readonly status: string;
  readonly message: string;
  readonly page_no?: number;
  readonly total_page?: number;
  readonly list?: readonly DartFilingRow[];
}

/** '분기보고서 (2026.03)' / '[기재정정]사업보고서 (2025.12)' 의 사업연도 */
const REPORT_NAME_YEAR_PATTERN = /\((\d{4})\.\d{2}\)/;

/**
 * 페이지네이션 상한. 90일 구간의 정기공시는 성수기(사업보고서 시즌)에도 1만 건
 * 안팎이라 100페이지면 넉넉하다. 넘치면 조용히 자르지 않고 던진다 — 잘린 목록으로
 * 재수집 대상을 정하면 빠진 종목이 소리 없이 낡는다.
 */
const FILING_LIST_MAX_PAGES = 200;

/** 조회 결과 없음 — 에러가 아니다 (신규 상장·미제출 분기) */
const NO_DATA_STATUS = "013";
const OK_STATUS = "000";
const DAILY_QUOTA_STATUS = "020";
const DART_QUOTA_SCOPE = "daily";

/**
 * DART OpenAPI 어댑터.
 *
 * 인증은 `crtfc_key` 쿼리 파라미터다 — 공용 REST 클라이언트를 `tokenProvider` 없이
 * 쓴다 (Authorization 헤더를 붙이지 않는다). rate limit·backoff·재시도는 클라이언트가
 * 담당한다.
 *
 * 엔드포인트 경로·응답 필드 이름은 **API 키 발급 후 실제 응답으로 검증해 조정한다**
 * (toss-stock-info-source.ts 와 같은 관례). 필드 이름이 틀리면 파싱이 gap 으로
 * 남으므로 수집 리포트에 드러난다 — 조용히 0 이 되지 않는다.
 */
export function createDartFactSource(
  config: DartConfig | null,
  logger: Logger,
  options: {
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    corpCodeResolver?: CorpCodeResolver;
    /** 미래 보고서 생략 판정(filableReportCount)의 기준 시각. 기본은 실제 시각 */
    clock?: Clock;
    /** 앱 SQLite에 실제 HTTP attempt와 한도 확인을 남기는 영속 원장 */
    usage?: ExternalApiUsage;
    /** protocol 변경 때 외부 호출 없이 파서를 다시 돌리기 위한 원문 snapshot */
    rawSnapshots?: DartRawSnapshotStore;
    corpCodeSnapshots?: DartCorpCodeSnapshotStore;
    requestPolicy?: ProviderRequestPolicy;
    pendingFilings?: DartPendingFilingStore;
  } = {},
): FactSource {
  // 설정이 없어도 raw snapshot이 완전하면 로컬 재처리가 가능해야 한다. 실제 cache miss나
  // 최신 공시 조회에 도달한 시점에만 FactSourceNotConfiguredError를 던진다.
  const dartConfig = config;
  const clock: Clock = options.clock ?? { now: () => Date.now() };
  // 기간이 끝나지 않은 보고서는 존재할 수 없어 조회가 항상 013 이다 — 호출을 생략한다.
  // 화면 추정치도 같은 filableReportCount를 쓰되, 실행 quota는 이 추정에 의존하지 않고
  // 아래의 실제 HTTP attempt hook에서 직접 센다.
  const filableReports = (year: number): readonly DartReportCode[] =>
    REPORT_ORDER.filter(
      (code) =>
        REPORT_CODE_TO_QUARTER[code] <=
        filableReportCount(year, kstDateOf(clock.now())),
    );

  const client =
    dartConfig === null
      ? null
      : new RestClient({
          baseUrl: dartConfig.baseUrl,
          logger,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.sleep ? { sleep: options.sleep } : {}),
          // 목적은 일일 한도 절약이 아니라 초당 폭주 방지다. 이 값을 화면 추정치와 공유하기
          // 위해 domain/sync-plan.ts 에서 가져온다 — 두 곳에 숫자를 두면 한쪽만 고쳐진다.
          groupMinIntervalMs: { default: DART_MIN_INTERVAL_MS },
        });

  function reportQuotaExceeded(message?: string): never {
    const error = new DartQuotaError(message);
    options.usage?.reportQuotaExceeded("DART", DART_QUOTA_SCOPE, error.message);
    throw error;
  }

  function beforePhysicalRequest(beforeRequest?: () => void): void {
    // 공급자가 이미 오늘 한도 소진을 확인해 준 뒤에는 재시도 자체를 보내지 않는다.
    if (options.usage?.quotaExceeded("DART", DART_QUOTA_SCOPE)) {
      throw new DartQuotaError();
    }
    // 준비 orchestrator의 로컬 예산 판정이 먼저다. 거절된 요청은 물리 호출 수가 아니다.
    beforeRequest?.();
    options.usage?.recordCall("DART", DART_QUOTA_SCOPE);
  }

  async function liveCall<T>(
    path: string,
    params: Record<string, string>,
    hooks: FactSourceRequestHooks & { onTransientFailure?(): void } = {},
  ): Promise<DartEnvelope<T>> {
    if (dartConfig === null || client === null)
      throw new FactSourceNotConfiguredError();
    const query = new URLSearchParams({
      crtfc_key: dartConfig.apiKey,
      ...params,
    });
    let envelope: DartEnvelope<T>;
    try {
      envelope = await client.request<DartEnvelope<T>>(
        "default",
        `${path}?${query.toString()}`,
        {},
        { beforeAttempt: () => beforePhysicalRequest(hooks.beforeRequest), onTransientFailure: hooks.onTransientFailure },
      );
    } catch (error) {
      if (error instanceof DartQuotaError) throw error;
      if (
        error instanceof Error &&
        error.message.startsWith("REST 요청 실패: 429")
      ) {
        reportQuotaExceeded();
      }
      throw error;
    }
    if (envelope.status === NO_DATA_STATUS) return envelope;
    if (envelope.status === DAILY_QUOTA_STATUS) {
      reportQuotaExceeded(
        `DART 일일 호출 한도를 초과했습니다: ${envelope.message}`,
      );
    }
    if (envelope.status !== OK_STATUS) {
      // 인증 실패·한도 초과를 빈 결과로 흡수하면 "수집했는데 0건" 으로 오해된다
      throw new Error(`DART 응답 오류 ${envelope.status}: ${envelope.message}`);
    }
    return envelope;
  }

  function rowsFromSnapshot<T>(payload: unknown): readonly T[] | null {
    if (typeof payload !== "object" || payload === null) return null;
    const envelope = payload as Partial<DartEnvelope<T>>;
    if (envelope.status === NO_DATA_STATUS) return [];
    if (envelope.status !== OK_STATUS) return null;
    return Array.isArray(envelope.list) ? envelope.list : null;
  }

  function snapshotCacheKey(key: DartRawSnapshotKey): string {
    return dartRawSnapshotKeyId(key);
  }

  function countRawSnapshotMisses(
    request: FetchFinancialsRequest,
    includeFinancials: boolean,
  ): number {
    const fsDiv = request.consolidated ? "CFS" : "OFS";
    const keys: DartRawSnapshotKey[] = [];
    for (const symbol of new Set(request.symbols)) {
      for (const year of new Set(request.years)) {
        for (const reportCode of filableReports(year)) {
          if (includeFinancials)
            keys.push({
              symbol,
              endpoint: "FINANCIAL_STATEMENT",
              businessYear: year,
              reportCode,
              fsDiv,
            });
          keys.push({
            symbol,
            endpoint: "ISSUANCE_STATUS",
            businessYear: year,
            reportCode,
            fsDiv: "NONE",
          });
        }
      }
      for (const year of new Set(request.shareYears)) {
        for (const reportCode of filableReports(year)) {
          keys.push({
            symbol,
            endpoint: "SHARE_STATUS",
            businessYear: year,
            reportCode,
            fsDiv: "NONE",
          });
        }
      }
    }
    try {
      return options.rawSnapshots?.countMissing(
        keys, (payload) => rowsFromSnapshot(payload) !== null,
      ) ?? keys.length;
    } catch (error) {
      // 손상은 자동 HTTP 비용이 아니다. 실행 경계에서 구체적 복구 계획을 만들고 차단한다.
      if (error instanceof ProviderRequestBlockedError) return 0;
      throw error;
    }
  }

  interface RequestRowsEntry {
    readonly key: DartRawSnapshotKey;
    readonly policy: "PREFER_CACHE" | "REFRESH";
    readonly rows: Promise<readonly unknown[]>;
    readonly token: object;
  }

  // 한 실행의 재무·자본변동 및 인접 연도는 같은 응답을 공유한다.
  // 영속 원문 교체 여부는 아래의 공시·손상 근거와 요청 정책으로만 판단한다.
  const requestRows = new WeakMap<object, Map<string, RequestRowsEntry>>();

  class CorpCodeMissingError extends Error {}
  class DartSymbolPayloadError extends Error {}

  function rawRows<T>(
    request: FetchFinancialsRequest,
    key: DartRawSnapshotKey,
    path: string,
    resolveCorpCode: () => Promise<string | null>,
    params: (corpCode: string) => Record<string, string>,
    hooks: FactSourceRequestHooks,
  ): Promise<readonly T[]> {
    const scope = request.rawSnapshotScope ?? request;
    const policy = "PREFER_CACHE" as const;
    const requestCache =
      requestRows.get(scope) ?? new Map<string, RequestRowsEntry>();
    requestRows.set(scope, requestCache);
    // 현재 work-unit과 직전 연도 앵커만 보관한다. 오래된 원문은 영속 저장소에서
    // 다시 읽을 수 있으므로 종목의 전체 수집 기간만큼 메모리에 쌓지 않는다.
    const symbols = new Set(request.symbols);
    const years = new Set([...request.years, ...request.shareYears]);
    for (const [id, entry] of requestCache) {
      if (!symbols.has(entry.key.symbol) || !years.has(entry.key.businessYear))
        requestCache.delete(id);
    }
    const cacheKey = snapshotCacheKey(key);
    const pending = requestCache.get(cacheKey);
    if (
      pending !== undefined &&
      (policy === "PREFER_CACHE" || pending.policy === "REFRESH")
    )
      return pending.rows as Promise<readonly T[]>;

    const load = async (): Promise<readonly T[]> => {
      const mappedCorp = corpCodes.lookup?.(key.symbol) ?? null;
      const discoveredCorp = options.pendingFilings?.getExpectedCorpCode?.(key.symbol) ?? null;
      if (mappedCorp !== null && discoveredCorp !== null && mappedCorp !== discoveredCorp)
        throw new ProviderRequestBlockedError("IDENTITY_CHANGED", cacheKey, `${mappedCorp} -> ${discoveredCorp}`);
      const expectedCorp = discoveredCorp ?? mappedCorp;
      const filing = options.pendingFilings?.get(key);
      if (filing?.status === "UNRESOLVED")
        throw new ProviderRequestBlockedError("UNRESOLVED_FILING", cacheKey, filing.receiptNo);
      let cachedRows: readonly T[] | null = null;
      let state: ProviderSourceState = {
        kind: options.pendingFilings?.isCollected?.(key) === true ? "REQUIREMENT" : "MISSING",
        evidence: `원문 부재: ${cacheKey}`,
      };
      try {
        const snapshot = measureSync("dart.raw_snapshot_get", () => options.rawSnapshots?.get(key));
        if (snapshot !== null && snapshot !== undefined) {
          cachedRows = rowsFromSnapshot<T>(snapshot.payload);
          if (cachedRows !== null) {
            for (const row of cachedRows) {
              if (typeof row !== "object" || row === null) continue;
              const identity = row as Record<string, unknown>;
              if (expectedCorp !== null && identity.corp_code !== undefined && identity.corp_code !== expectedCorp)
                throw new ProviderRequestBlockedError("IDENTITY_MISMATCH", cacheKey, `${String(identity.corp_code)} != ${expectedCorp}`);
              if ((identity.bsns_year !== undefined && String(identity.bsns_year) !== String(key.businessYear)) ||
                  (identity.reprt_code !== undefined && identity.reprt_code !== key.reportCode))
                throw new DartRawSnapshotError("IDENTITY_MISMATCH", cacheKey, createHash("sha256").update(JSON.stringify(snapshot.payload)).digest("hex"));
            }
            if (filing == null) return cachedRows;
            state = { kind: cachedRows.length === 0 ? "PUBLICATION" : "REPLACEMENT", evidence: `공시 ${filing.receiptNo}: ${createHash("sha256").update(JSON.stringify(snapshot.payload)).digest("hex")}` };
          } else {
            throw new DartRawSnapshotError("PARSER_INCOMPATIBLE", cacheKey, createHash("sha256").update(JSON.stringify(snapshot.payload)).digest("hex"));
          }


        }
      } catch (error) {
        if (!(error instanceof DartRawSnapshotError) || options.requestPolicy === undefined) throw error;
        cachedRows = null;
        state = { kind: error.reason === "PARSER_INCOMPATIBLE" ? "REQUIREMENT" : "CORRUPT", evidence: `${error.reason}: ${cacheKey}: ${error.evidence}` };
      }

      if (state.kind !== "MISSING" && state.kind !== "PUBLICATION" && options.requestPolicy === undefined)
        throw new ProviderRequestBlockedError(state.kind, cacheKey, state.evidence);
      const permit = options.requestPolicy?.authorize({
        provider: "DART", namespace: dartConfig?.baseUrl ?? "opendart",
        endpoint: path, parameters: {
          symbol: key.symbol, businessYear: String(key.businessYear),
          reportCode: key.reportCode, fsDiv: key.fsDiv,
        },
      }, state);
      const corpCode = await resolveCorpCode();
      if (corpCode === null) throw new CorpCodeMissingError();
      const parameters = params(corpCode);
      const envelope = await liveCall<T>(path, parameters, {
        beforeRequest: () => { hooks.beforeRequest?.(); permit?.beforeAttempt(); },
        onTransientFailure: () => permit?.deferRetry(),
      });
      const liveRows = rowsFromSnapshot<T>(envelope);
      if (liveRows === null) {
        throw new DartSymbolPayloadError(
          "DART 응답의 list 필드가 배열 형식이 아닙니다",
        );
      }
      for (const row of liveRows) {
        if (typeof row === "object" && row !== null && "corp_code" in row && row.corp_code !== corpCode)
          throw new ProviderRequestBlockedError("IDENTITY_MISMATCH", cacheKey, `${String(row.corp_code)} != ${corpCode}`);
        if (typeof row === "object" && row !== null &&
            (("bsns_year" in row && String(row.bsns_year) !== String(key.businessYear)) ||
             ("reprt_code" in row && row.reprt_code !== key.reportCode)))
          throw new ProviderRequestBlockedError("IDENTITY_MISMATCH", cacheKey, "요청 연도·보고서와 다른 DART 응답");
      }
      // 목록은 재조회 계기일 뿐이다. 본문 접수번호가 같으면 저장 원문을 유지하고,
      // 달라지면 번호의 대소와 무관하게 API 응답으로 교체한다. 013은 빈 결과다.
      const unchanged = cachedRows !== null && sameReceipts(cachedRows, liveRows);
      if (!unchanged) measureSync(
        "dart.raw_snapshot_put",
        () => options.rawSnapshots?.put(key, envelope, clock.now()),
        { itemCount: liveRows.length },
      );
      if (filing != null) options.pendingFilings?.markChecked(key, filing);
      permit?.complete();
      return unchanged ? cachedRows! : liveRows;
    };
    const token = {};
    const store = options.rawSnapshots;
    const inflight = store === undefined ? undefined : rawStoreRequests.get(store) ?? new Map<string, Promise<readonly unknown[]>>();
    if (store !== undefined && inflight !== undefined) rawStoreRequests.set(store, inflight);
    const sharedKey = `${dartConfig?.baseUrl ?? "opendart"}:${cacheKey}`;
    let shared = inflight?.get(sharedKey);
    if (shared === undefined) {
      const started = load();
      shared = started.finally(() => {
        if (inflight !== undefined && inflight.get(sharedKey) === shared) inflight.delete(sharedKey);
      });
      inflight?.set(sharedKey, shared);
    }
    const rows = shared.catch((error: unknown) => {
      // PREFER_CACHE가 진행 중인 동안 REFRESH가 같은 키를 교체할 수 있다. 먼저 시작한
      // promise의 실패가 뒤의 유효한 entry까지 지우지 않도록 identity를 확인한다.
      if (requestCache.get(cacheKey)?.token === token)
        requestCache.delete(cacheKey);
      throw error;
    });
    const entry = { key, policy, rows, token };
    requestCache.set(cacheKey, entry);
    return rows as Promise<readonly T[]>;
  }

  // 종목코드 → DART corp_code. 주입되지 않으면 corpCode.xml 을 1회 내려받아 캐시한다.
  let corpCodePermit: ProviderRequestPermit | undefined;
  const corpCodes: CorpCodeResolver =
    options.corpCodeResolver ??
    createDartCorpCodeCache(async () => {
      if (dartConfig === null) throw new FactSourceNotConfiguredError();
      const query = new URLSearchParams({ crtfc_key: dartConfig.apiKey });
      let response: Response;
      try {
        response = await (options.fetchImpl ?? fetch)(
          `${dartConfig.baseUrl}/api/corpCode.xml?${query.toString()}`,
        );
      } catch (error) {
        corpCodePermit?.deferRetry();
        throw error;
      }
      if (response.status === 429) reportQuotaExceeded();
      if (!response.ok) {
        if (response.status >= 500) corpCodePermit?.deferRetry();
        throw new Error(
          `DART 종목 코드 목록을 내려받지 못했습니다 (HTTP ${response.status})`,
        );
      }
      let body: Buffer;
      try {
        body = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        corpCodePermit?.deferRetry();
        throw error;
      }
      // corpCode.xml은 정상일 때 ZIP이지만 오류일 때 HTTP 200 XML 봉투를 돌려줄 수 있다.
      // ZIP 파서 오류로 바뀌기 전에 020을 명시적인 quota 오류로 보존한다.
      const errorEnvelope = body.subarray(0, 512).toString("utf8");
      if (/<status>\s*020\s*<\/status>/.test(errorEnvelope))
        reportQuotaExceeded();
      return body;
    }, options.corpCodeSnapshots, () => clock.now(), {
      allowRecovery: options.requestPolicy !== undefined,
      beforeDownload: (missingSymbol, recovery) => {
        if (dartConfig === null) throw new FactSourceNotConfiguredError();
        corpCodePermit = options.requestPolicy?.authorize({
        provider: "DART", namespace: dartConfig.baseUrl,
        endpoint: "/api/corpCode.xml", parameters: missingSymbol === undefined ? {} : {symbol:missingSymbol},
      }, recovery ? { kind: "CORRUPT", evidence: `${recovery.reason}: ${recovery.evidence}` }
        : { kind: "MISSING", evidence: missingSymbol === undefined ? "고유번호 원문 부재"
          : `신규 종목 ${missingSymbol}: ${createHash("sha256").update(options.corpCodeSnapshots?.get()?.xml ?? "").digest("hex")}` });
      },
      afterPersist: () => { corpCodePermit?.complete(); },
    });

  function lazyCorpCode(
    symbol: string,
    hooks: FactSourceRequestHooks,
  ): () => Promise<string | null> {
    let pending: Promise<string | null> | undefined;
    return () => {
      if (dartConfig === null && options.corpCodeResolver === undefined) {
        return Promise.reject(new FactSourceNotConfiguredError());
      }
      pending ??= corpCodes.resolve(symbol, () =>
        beforePhysicalRequest(() => { hooks.beforeRequest?.(); corpCodePermit?.beforeAttempt(); }),
      );
      return pending;
    };
  }

  function fetchShareRows(
    request: FetchFinancialsRequest,
    symbol: string,
    year: number,
    reportCode: DartReportCode,
    resolveCorpCode: () => Promise<string | null>,
    hooks: FactSourceRequestHooks,
  ): Promise<readonly DartShareRow[]> {
    return rawRows<DartShareRow>(
      request,
      {
        symbol,
        endpoint: "SHARE_STATUS",
        businessYear: year,
        reportCode,
        fsDiv: "NONE",
      },
      "/api/stockTotqySttus.json",
      resolveCorpCode,
      (corpCode) => ({
        corp_code: corpCode,
        bsns_year: String(year),
        reprt_code: reportCode,
      }),
      hooks,
    );
  }

  /** 보통주 표기만 인정하고 종류주식과 합계는 제외한다. */
  function commonShareRows(rows: readonly DartShareRow[]): DartShareRow[] {
    return rows.filter((row) => {
      const label = readDartString(row, "se")?.replace(/\s/g, "");
      return label === "보통주" || label === "보통주식";
    });
  }

  /** istc_totqy 가 문자열이 아니면 parseAmount 가 아니라 여기서 먼저 null 로 떨어뜨린다
   *  — 그래야 "발행주식수를 읽을 수 없습니다" gap 으로 이어지지 bare TypeError 로
   *  전체 수집이 죽지 않는다. */
  function readShareAmount(row: DartShareRow): number | null {
    const amount = readDartString(row, "istc_totqy");
    return amount === null ? null : parseAmount(amount);
  }

  function shareDate(row: DartShareRow): string | null {
    return normalizeDateKey(readDartString(row, "stlm_dt") ?? "");
  }

  function conflictingCommonRows(rows: readonly DartShareRow[]): boolean {
    if (rows.length < 2) return false;
    const first = rows[0]!;
    const shares = readShareAmount(first);
    const date = shareDate(first);
    return shares === null || date === null ||
      rows.some(row => readShareAmount(row) !== shares || shareDate(row) !== date);
  }

  async function fetchFinancials(
    request: FetchFinancialsRequest,
    hooks: FactSourceRequestHooks = {},
  ): Promise<FactIngestionResult> {
    const facts: Fact[] = [];
    const gaps: FactIngestionGap[] = [];
    const fsDiv = request.consolidated ? "CFS" : "OFS";

    for (const symbol of request.symbols) {
      const factStart = facts.length;
      const gapStart = gaps.length;
      const resolveCorpCode = lazyCorpCode(symbol, hooks);
      try {
        for (const year of request.years) {
          const rowsByReport = new Map<
            DartReportCode,
            readonly DartFinancialRow[]
          >();

          for (const reportCode of filableReports(year)) {
            const rows = await rawRows<DartFinancialRow>(
              request,
              {
                symbol,
                endpoint: "FINANCIAL_STATEMENT",
                businessYear: year,
                reportCode,
                fsDiv,
              },
              "/api/fnlttSinglAcntAll.json",
              resolveCorpCode,
              (corpCode) => ({
                corp_code: corpCode,
                bsns_year: String(year),
                reprt_code: reportCode,
                fs_div: fsDiv,
              }),
              hooks,
            );
            // 손익·재무상태표만 쓴다 — 현금흐름표·자본변동표는 이 전략들이 보지 않는다.
            // 파서가 소비하지 않는 통계(sj_div)를 애초에 걸러 넘겨야 '매핑되지 않은
            // 계정' gap 이 CF·SCE 행 수백 개로 부풀지 않는다.
            //
            // bsns_year 도 요청한 year 로 걸러 넘긴다: 파서는 버킷의 기준 연도를 배열의
            // 첫 행(rows[0].bsns_year)에서 가져온다 — 만약 API 가 다른 사업연도의 행을
            // 섞어 반환하고 하필 그 행이 배열 맨 앞에 오면, 기준 연도 자체가 틀어져
            // 실제로는 맞는 나머지 행 전부가 gap 이 된다(다수결이 뒤집힌다). 요청 자체가
            // bsns_year=year 로 스코프되어 있으므로 여기서 한 번 더 걸러도 손해가 없고,
            // 첫 행이 항상 올바른 연도를 가리키도록 보장한다.
            const relevant = rows.filter((row) => {
              const statement = readDartString(row, "sj_div");
              return (
                (statement === "BS" ||
                  statement === "IS" ||
                  statement === "CIS") &&
                readDartString(row, "bsns_year") === String(year)
              );
            });
            if (relevant.length > 0) {
              rowsByReport.set(reportCode, relevant);
            } else if (rows.length > 0) {
              // 행은 왔는데 필터를 통과한 게 하나도 없다 — sj_div/bsns_year 필드 이름이나
              // 값이 기대와 다르면 이렇게 된다. 조용히 넘기면 이 보고서 전체가 이유 없이
              // 사라진 것처럼 보이므로(파서 호출 자체가 스킵되어 gap 도 안 남는다) 여기서
              // 명시적으로 gap 을 남긴다 — 파일 헤더가 약속하는 "조용히 0 이 되지 않는다"
              // 를 이 필터 통과 시점에도 지킨다.
              gaps.push({
                symbol,
                periodKey: `${year}Q${REPORT_CODE_TO_QUARTER[reportCode]}`,
                // 값(행 수)은 반드시 괄호 안이나 콜론 뒤에 둔다 — CLI 의 gap 묶기는
                // 첫 ':' 또는 '(' 앞까지를 버킷 라벨로 쓰므로, 앞부분에 값이 섞이면
                // 같은 실패 유형이 값마다 다른 버킷으로 쪼개져 리포트가 커진다.
                reason: `응답 행이 모두 필터에서 제외됐습니다 (sj_div/bsns_year 필드 확인, ${rows.length}행)`,
                severity: "BLOCKING",
              });
            }
          }

          if (rowsByReport.size > 0) {
            const parsed = measureSync(
              "dart.parse_financial_rows",
              () => parseFinancialRows(symbol, rowsByReport),
              { itemCount: [...rowsByReport.values()].reduce((count, rows) => count + rows.length, 0) },
            );
            facts.push(...parsed.facts);
            gaps.push(...parsed.gaps);
          }
        }

        // 발행주식수 — 정기보고서별로 조회하고 그 보고서의 분기에 붙인다. DART
        // stockTotqySttus 는 사업보고서뿐 아니라 분기·반기보고서에도 '주식의 총수
        // 현황' 섹션을 담고 있어 네 보고서 모두 조회 대상이다.
        //
        // shareYears 는 years 의 각 연도마다 직전 1년을 더한 집합이라 원소 수가 다르다 —
        // 재무 루프 안에 두면 연도가 어긋나므로 별도 루프로 돈다.
        for (const year of request.shareYears) {
          for (const reportCode of filableReports(year)) {
            const shareRows = await fetchShareRows(
              request,
              symbol,
              year,
              reportCode,
              resolveCorpCode,
              hooks,
            );
            // 보통주만 쓴다 — 시가총액은 봉 종가(보통주 가격) × 보통주 수다.
            // '합계' 행을 쓰면 우선주가 섞여 시가총액이 과대계상된다.
            const commonRows = commonShareRows(shareRows);
            const common = commonRows[0];
            const periodKey = `${year}Q${REPORT_CODE_TO_QUARTER[reportCode]}`;
            if (common) {
              const receipts = commonRows.map(row => receiptDateToAsOfTsMs(readDartString(row, "rcept_no") ?? ""));
              const allMissing = commonRows.every(row => {
                const amount = readDartString(row, "istc_totqy");
                return amount !== null && ["", "-"].includes(amount.trim());
              });
              if ((!allMissing && conflictingCommonRows(commonRows)) || (commonRows.length > 1 && receipts.some(receipt => receipt === null))) {
                gaps.push({ symbol, periodKey, field: "SHARES_OUTSTANDING", kind: "INVALID", reason: "보통주 발행주식수 행이 서로 일치하지 않습니다", severity: "BLOCKING" });
                continue;
              }
              const value = readShareAmount(common);
              const rawAmount = readDartString(common, "istc_totqy");
              const asOf = receipts.every(receipt => receipt !== null) ? Math.max(...receipts as number[]) : null;
              if (value === null || value <= 0 || asOf === null) {
                gaps.push({
                  symbol,
                  periodKey,
                  field: "SHARES_OUTSTANDING",
                  ...(asOf === null ? {} : { asOfTsMs: asOf }),
                  kind: asOf !== null && rawAmount !== null && ["", "-"].includes(rawAmount.trim())
                    ? "MISSING" : "INVALID",
                  reason: `발행주식수를 읽을 수 없습니다: ${readDartString(common, "istc_totqy") ?? "(없음)"}`,
                  severity: "BLOCKING",
                });
              } else {
                facts.push({
                  scope: "SYMBOL",
                  key: symbol,
                  field: "SHARES_OUTSTANDING",
                  periodKey,
                  asOfTsMs: asOf,
                  value,
                  unit: "SHARES",
                });
              }
            } else if (shareRows.length > 0) {
              // 응답에 행은 있는데 '보통주' 로 매칭되는 행이 없다 — se 표기가 예상과 다를 수
              // 있으므로 조용히 넘기지 않고 gap 으로 남긴다 (그렇지 않으면 시가총액이 조용히
              // 계산 불가 상태가 되어도 수집 리포트에는 드러나지 않는다)
              const malformed = shareRows.find((row) => readDartString(row, "se") === null);
              const asOf = malformed === undefined ? null : receiptDateToAsOfTsMs(
                readDartString(malformed, "rcept_no") ?? "",
              );
              gaps.push({
                symbol,
                periodKey,
                field: "SHARES_OUTSTANDING",
                ...(asOf === null ? {} : { asOfTsMs: asOf }),
                kind: malformed === undefined ? "MISSING" : "INVALID",
                reason: `'보통주' 행을 찾을 수 없습니다 (se 값: ${shareRows.map((row) => readDartString(row, "se") ?? "(없음)").join(", ")})`,
                severity: "BLOCKING",
              });
            }
          }
        }
      } catch (error) {
        if (!(
          error instanceof CorpCodeMissingError ||
          error instanceof DartSymbolPayloadError
        )) {
          throw error;
        }
        // cache가 일부만 있고 나머지 원천 요청에 필요한 corp_code가 없으면 부분 결과를
        // 승인하지 않는다. 이 종목에서 만든 팩트·gap을 되돌리고 원인 하나만 남긴다.
        facts.splice(factStart);
        gaps.splice(gapStart);
        gaps.push({
          symbol,
          periodKey: "-",
          reason:
            error instanceof CorpCodeMissingError
              ? "DART corp_code 매핑에 없는 종목코드입니다"
              : error.message,
          severity: "BLOCKING",
          kind: "INVALID",
        });
      }
    }

    return { facts, gaps };
  }

  async function fetchCorporateActions(
    request: FetchFinancialsRequest,
    hooks: FactSourceRequestHooks = {},
  ): Promise<FactIngestionResult> {
    const facts: Fact[] = [];
    const gaps: FactIngestionGap[] = [];

    for (const symbol of request.symbols) {
      const factStart = facts.length;
      const gapStart = gaps.length;
      const resolveCorpCode = lazyCorpCode(symbol, hooks);
      try {
        // 같은 (field, periodKey) 자본변동을 접는다 — 아래 루프 주석 참고. 심볼 루프
        // 안에서 매번 새로 만든다 — 바깥에 두고 매 심볼 끝에 clear() 하는 방식은, 나중에
        // 누군가 clear() 호출 앞에 continue 를 추가하면 이전 심볼의 항목이 다음 심볼로
        // 새어나가는데(이 맵의 키에는 symbol 이 들어있지 않다) 그 실수를 컴파일러도
        // 테스트도 아닌 리뷰에만 의존해 잡아야 한다 — 스코프 자체를 좁혀 구조적으로
        // 불가능하게 만든다.
        const actionByKey = new Map<string, Fact>();

        /** 'YYYY-MM-DD' → 그 시점의 발행주식수. DART 표가 명시한 기준일을 쓴다. */
        const sharesByPeriod: SharesAtPeriod[] = [];
        let unresolvedShareSnapshot = false;
        const filedReports = new Set<string>();

        // 앵커 때문에 shareYears 를 돈다 — 대상 연도만 읽으면 그 연도 연초 이벤트의
        // 직전 발행주식수가 없어 비율이 gap 이 되고, 불연속 구간의 앵커가 빠지면 구멍
        // 건너편의 낡은 공시가 분모로 잡혀 gap 도 없이 틀린다 (domain/sync-plan.ts 참고)
        for (const year of request.shareYears) {
          for (const reportCode of filableReports(year)) {
            const shareRows = await fetchShareRows(
              request,
              symbol,
              year,
              reportCode,
              resolveCorpCode,
              hooks,
            );
            if (shareRows.length > 0) filedReports.add(`${year}:${reportCode}`);
            const commonRows = commonShareRows(shareRows);
            const usable = commonRows.find(row => (readShareAmount(row) ?? 0) > 0);
            if (!usable) continue;
            const dates = new Set(commonRows.map(shareDate));
            // 수량은 있으나 기준일을 모르는 중복 행은 다른 앵커와의 선후를 알 수 없다.
            if (dates.delete(null) && commonRows.length > 1) unresolvedShareSnapshot = true;
            if (dates.size > 1) {
              for (const dateKey of dates) {
                if (dateKey !== null) sharesByPeriod.push({ dateKey, shares: 0, backwardAmbiguous: true });
              }
              continue;
            }
            const shares = readShareAmount(usable);
            const dateKey = shareDate(usable);
            if (shares === null || dateKey === null) continue;
            const receipts = commonRows.map(row => receiptDateToAsOfTsMs(readDartString(row, "rcept_no") ?? ""));
            const backwardAmbiguous = conflictingCommonRows(commonRows) || receipts.some(receipt => receipt === null);
            sharesByPeriod.push({
              dateKey,
              shares,
              backwardAmbiguous,
              asOfTsMs: backwardAmbiguous ? null : Math.max(...receipts as number[]),
              reduction: commonRows.length === 1 ? parseOptionalShareComponent(usable, "redc") : null,
              profitCancellation: commonRows.length === 1 ? parseOptionalShareComponent(usable, "profit_incnr") : null,
              redemption: commonRows.length === 1 ? parseOptionalShareComponent(usable, "rdmstk_repy") : null,
              etcDecrease: commonRows.length === 1 ? parseOptionalShareComponent(usable, "etc") : null,
            });
          }
        }
        sharesByPeriod.sort((a, b) => (a.dateKey < b.dateKey ? -1 : 1));
        if (unresolvedShareSnapshot) {
          for (let i = 0; i < sharesByPeriod.length; i++) sharesByPeriod[i] = { ...sharesByPeriod[i]!, backwardAmbiguous: true };
        }

        // irdsSttus는 누적 스냅샷이다. 최신 제출 보고서가 이전 행을 정정·삭제할 수 있으므로
        // 행을 합치지 않고 전체 집합을 교체한다. 그대로 남은 이벤트만 최초 접수번호를 쓴다.
        const firstReceiptByKey = new Map<string, string>();
        const issuanceSnapshots: (readonly DartIssuanceRow[])[] = [];
        let latestIssuanceRows: readonly DartIssuanceRow[] = [];
        for (const year of [...new Set(request.years)].sort((a, b) => a - b)) {
          for (const reportCode of filableReports(year)) {
            const rows = await rawRows<DartIssuanceRow>(
              request,
              {
                symbol,
                endpoint: "ISSUANCE_STATUS",
                businessYear: year,
                reportCode,
                fsDiv: "NONE",
              },
              "/api/irdsSttus.json",
              resolveCorpCode,
              (corpCode) => ({
                corp_code: corpCode,
                bsns_year: String(year),
                reprt_code: reportCode,
              }),
              hooks,
            );
            for (const row of rows) {
              const key = issuanceKey(row);
              const receiptNo = readDartString(row, "rcept_no");
              const firstReceipt = firstReceiptByKey.get(key);
              if (
                receiptNo !== null &&
                (firstReceipt === undefined || receiptNo < firstReceipt)
              ) {
                firstReceiptByKey.set(key, receiptNo);
              }
            }
            // 013(아직 미제출)은 빈 배열이지만, 같은 보고서의 주식총수가 있으면 실제로
            // 제출된 빈 자본변동 스냅샷이므로 이전 집합을 비운다.
            if (rows.length > 0 || filedReports.has(`${year}:${reportCode}`)) {
              latestIssuanceRows = rows;
              issuanceSnapshots.push(rows);
            }
          }
        }
        const issuanceRows = repairContradictedSplitRows(
          latestIssuanceRows,
          issuanceSnapshots.slice(0, -1),
          sharesByPeriod,
        ).map((row) => ({
          ...row,
          rcept_no:
            firstReceiptByKey.get(issuanceKey(row)) ??
            readDartString(row, "rcept_no") ??
            "",
        }));
        const nonHolderInference = inferNonHolderDashAndZeroRows(
          issuanceRows,
          sharesByPeriod,
        );
        const splitInference = inferAmbiguousSplitRows(
          issuanceRows,
          sharesByPeriod,
          nonHolderInference.deltaOverrides,
        );
        const decreasingSplitRows = splitInference.decreasingRows;
        const contradictedSplitRows = splitInference.contradictedRows;
        const splitQuantityOverrides = splitInference.quantityOverrides;
        // DART 응답의 같은 날짜 행 순서가 사건 순서다. 유상증자 다음 무상증자처럼
        // 날짜만으로는 분모를 복원할 수 없는 경우에도 target 행 앞까지만 정확히 재생한다.
        const issuedShareChanges = issuanceRows
          .flatMap((row, order): OrderedIssuedShareChange[] => {
            if (contradictedSplitRows.has(row)) {
              const rawDate = readDartString(row, "isu_dcrs_de");
              const dateKey =
                rawDate === null ? null : normalizeDateKey(rawDate);
              return dateKey === null
                ? []
                : [{ row, order, dateKey, delta: null }];
            }
            const splitQty = splitQuantityOverrides.get(row);
            const deltaOverride =
              splitQty !== undefined
                ? splitQty
                : nonHolderInference.deltaOverrides.get(row);
            const change = issuedShareChange(
              row,
              decreasingSplitRows.has(row) ? "DECREASE" : undefined,
              deltaOverride,
            );
            return change === null ? [] : [{ row, order, ...change }];
          })
          .sort(
            (a, b) => a.dateKey.localeCompare(b.dateKey) || a.order - b.order,
          );
        const rowOrder = new Map(
          issuanceRows.map((row, order) => [row, order]),
        );

        const backwardEvidence = new Map<string, number>();
        const sharesBefore = (
          dateKey: string,
          targetRow: DartIssuanceRow,
        ): number | null => {
          if (unresolvedShareSnapshot) return null;
          let anchor: SharesAtPeriod | null = null;
          for (const entry of sharesByPeriod) {
            if (entry.dateKey >= dateKey) break;
            anchor = entry;
          }
          const targetOrder = rowOrder.get(targetRow);
          if (targetOrder === undefined) return null;
          if (anchor === null) {
            // 사건 이전 기준이 없을 때만 이후 분기와 그 사이의 모든 증감을 역산한다.
            const unknownDate = issuanceRows.some(row => {
              const kind = readDartString(row, "isu_dcrs_stock_knd");
              if (kind !== null && !kind.replace(/\s/g, "").includes("보통")) return false;
              const rawDate = readDartString(row, "isu_dcrs_de");
              const style = readDartString(row, "isu_dcrs_stle");
              if (rawDate?.trim() === "-" && style?.trim() === "-") return false;
              return rawDate === null || normalizeDateKey(rawDate) === null;
            });
            if (unknownDate) return null;
            const next = sharesByPeriod.find(entry => entry.dateKey >= dateKey);
            if (next === undefined || next.dateKey === dateKey || !reliableShareSnapshot(next, sharesByPeriod) || next.asOfTsMs == null ||
                !Number.isSafeInteger(next.shares) || next.shares <= 0) return null;
            const sameDate = sharesByPeriod.filter(entry => entry.dateKey === next.dateKey);
            if (sameDate.some(entry => entry.backwardAmbiguous || entry.shares !== next.shares || entry.asOfTsMs == null)) return null;
            let evidence = Math.max(...sameDate.map(entry => entry.asOfTsMs!));
            let shares = next.shares;
            const changes = issuedShareChanges.filter(change =>
              change.dateKey <= next.dateKey &&
              (change.dateKey > dateKey || (change.dateKey === dateKey && change.order >= targetOrder)));
            if (!changes.some(change => change.row === targetRow) ||
                changes.some(change => change.dateKey === next.dateKey)) return null;
            for (const change of changes.reverse()) {
              if (change.delta === null || !Number.isSafeInteger(change.delta) ||
                  (isAmbiguousSplitRow(change.row) && !splitInference.increasingRows.has(change.row) &&
                   !decreasingSplitRows.has(change.row))) return null;
              const sourceRow = latestIssuanceRows[change.order];
              const receipt = receiptDateToAsOfTsMs(readDartString(sourceRow ?? change.row, "rcept_no") ?? "");
              if (receipt === null) return null;
              evidence = Math.max(evidence, receipt);
              shares -= change.delta;
              if (!Number.isSafeInteger(shares) || shares <= 0) return null;
            }
            backwardEvidence.set(dateKey, Math.max(backwardEvidence.get(dateKey) ?? 0, evidence));
            return shares;
          }
          if (!reliableShareSnapshot(anchor, sharesByPeriod)) return null;
          let shares = anchor.shares;
          for (const change of issuedShareChanges) {
            if (change.dateKey <= anchor.dateKey) continue;
            if (
              change.dateKey > dateKey ||
              (change.dateKey === dateKey && change.order >= targetOrder)
            )
              break;
            if (change.delta === null) return null;
            shares += change.delta;
            if (shares <= 0) return null;
          }
          return shares;
        };

        if (issuanceRows.length > 0) {
          for (const row of contradictedSplitRows) {
            const rawQty = readDartString(row, "isu_dcrs_qy");
            const parsedQty = rawQty === null ? null : parseAmount(rawQty);
            const gapQuantity =
              parsedQty !== null && Number.isSafeInteger(parsedQty) && parsedQty > 0
                ? parsedQty
                : undefined;
            gaps.push({
              symbol,
              periodKey: (() => {
                const rawDate = readDartString(row, "isu_dcrs_de") ?? "-";
                return normalizeDateKey(rawDate) ?? rawDate;
              })(),
              reason: `분기 발행주식수와 일치하지 않는 주식분할 변동 수량입니다: ${rawQty ?? "(없음)"}`,
              severity: "BLOCKING",
              ...(gapQuantity !== undefined ? { quantity: gapQuantity } : {}),
            });
          }
          const parsed = measureSync("dart.parse_issuance_rows", () => parseIssuanceRows(
            symbol,
            issuanceRows.filter((row) => !contradictedSplitRows.has(row)),
            sharesBefore,
            {
              directionForRow: (row) =>
                nonHolderInference.skipRows.has(row)
                  ? "SKIP"
                  : decreasingSplitRows.has(row)
                    ? "DECREASE"
                    : undefined,
              quantityOverrideForRow: (row) => splitQuantityOverrides.get(row),
            },
          ), { itemCount: issuanceRows.length });
          for (const parsedFact of parsed.facts) {
            const fact = { ...parsedFact, asOfTsMs: Math.max(parsedFact.asOfTsMs, backwardEvidence.get(parsedFact.periodKey) ?? 0) };
            // irdsSttus 는 자본변동 이력을 연도별로 누적 제공한다 — 같은 분할이 해마다
            // 다른 rcept_no 로 반복되고, asOfTsMs 가 다르면 저장소 dedupe 를 통과한다.
            // 그대로 두면 adjusted-price 가 비율을 곱해 2:1 분할이 2년치에서 factor 4 가
            // 된다. 같은 (field, periodKey) 는 가장 이른 공시만 남긴다.
            const key = `${fact.field} ${fact.periodKey}`;
            const existing = actionByKey.get(key);
            if (!existing) {
              actionByKey.set(key, fact);
              continue;
            }
            if (
              existing.value !== fact.value ||
              (existing.corporateActionBeforeShares ?? null) !==
                (fact.corporateActionBeforeShares ?? null) ||
              (existing.corporateActionAfterShares ?? null) !==
                (fact.corporateActionAfterShares ?? null)
            ) {
              gaps.push({
                symbol,
                periodKey: fact.periodKey,
                reason: `같은 기준일의 자본변동 수치가 공시마다 다릅니다 (${existing.value} vs ${fact.value})`,
                severity: "BLOCKING",
              });
              continue;
            }
            if (fact.asOfTsMs < existing.asOfTsMs) actionByKey.set(key, fact);
          }
          gaps.push(...parsed.gaps);
        }

        facts.push(...actionByKey.values());
      } catch (error) {
        if (!(
          error instanceof CorpCodeMissingError ||
          error instanceof DartSymbolPayloadError
        )) {
          throw error;
        }
        facts.splice(factStart);
        gaps.splice(gapStart);
        gaps.push({
          symbol,
          periodKey: "-",
          reason:
            error instanceof CorpCodeMissingError
              ? "DART corp_code 매핑에 없는 종목코드입니다"
              : error.message,
          severity: "BLOCKING",
        });
      }
    }

    return { facts, gaps };
  }

  async function listRecentPeriodicFilings(
    fromDate: string,
    toDate: string,
    hooks: FactSourceRequestHooks = {},
  ): Promise<readonly PeriodicFiling[]> {
    if (dartConfig === null || client === null)
      throw new FactSourceNotConfiguredError();
    const filings: PeriodicFiling[] = [];
    for (let pageNo = 1; pageNo <= FILING_LIST_MAX_PAGES; pageNo += 1) {
      const envelope: DartListEnvelope = await liveCall<DartFilingRow>(
        "/api/list.json",
        {
          bgn_de: fromDate.replaceAll("-", ""),
          end_de: toDate.replaceAll("-", ""),
          pblntf_ty: "A", // 정기공시와 정정공시를 같은 한도 원장으로 조회한다.
          page_no: String(pageNo),
          page_count: "100",
        },
        hooks,
      );
      if (envelope.status === NO_DATA_STATUS) return filings;
      if (!Array.isArray(envelope.list)) {
        throw new Error(
          "DART 정기공시 목록의 list 필드가 배열 형식이 아닙니다.",
        );
      }
      for (const row of envelope.list) {
        // 종목코드 없는 비상장 제출자 — 이 시스템의 종목과 만날 수 없다
        const stockCode = readDartString(row, "stock_code")?.trim() ?? "";
        if (!/^\d{6}$/.test(stockCode)) continue;
        const rawDate = readDartString(row, "rcept_dt") ?? "";
        const receiptDate = /^\d{8}$/.test(rawDate)
          ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
          : null;
        const receiptNo = readDartString(row, "rcept_no")?.trim() ?? "";
        const validReceiptNo = /^\d{14}$/.test(receiptNo) ? receiptNo : null;
        const yearMatch = REPORT_NAME_YEAR_PATTERN.exec(
          readDartString(row, "report_nm") ?? "",
        );
        if (
          receiptDate === null ||
          validReceiptNo === null ||
          yearMatch === null
        ) {
          logger.warn(
            {
              module: "facts",
              event: "dart.periodic-filing-incomplete",
              stockCode,
              hasReceiptNo: validReceiptNo !== null,
              hasReceiptDate: receiptDate !== null,
              hasBusinessYear: yearMatch !== null,
            },
            "DART 정기공시 목록의 불완전한 종목 행을 보수적 재수집 대상으로 남긴다",
          );
        }
        filings.push({
          receiptNo: validReceiptNo,
          stockCode,
          businessYear: yearMatch ? Number(yearMatch[1]) : null,
          receiptDate,
        });
      }
      if (pageNo >= (envelope.total_page ?? 1)) return filings;
    }
    throw new Error(
      `DART 정기공시 목록이 ${FILING_LIST_MAX_PAGES}페이지를 넘습니다 — 조회 구간을 줄이세요.`,
    );
  }

  return {
    fetchFinancials,
    fetchCorporateActions,
    listRecentPeriodicFilings,
    countRawSnapshotMisses,
    getRawSnapshotWatermarks: (symbols) =>
      options.rawSnapshots?.getOldestFetchedAtMs(symbols) ?? new Map(),
  };
}
