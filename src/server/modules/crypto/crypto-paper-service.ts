import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  cryptoBacktestRequestSchema,
  cryptoRequestMarkets,
  cryptoRequestTargetLabel,
  cryptoStoredMarketKey,
  CRYPTO_TIMEFRAME_MS,
  type CryptoBacktestRequest,
  type CryptoCandle,
  type CryptoPaperAccountDetail,
  type CryptoPaperAccountSummary,
  type CryptoPaperEvent,
  type CryptoPaperHolding,
  type CryptoPaperStatus,
  type CryptoStrategyId,
  type CryptoTimeframe,
  type CryptoTrade,
} from "../../../shared/crypto.js";
import { getCryptoStrategy } from "../../../shared/crypto-strategies.js";
import {
  initialCryptoSessionState,
  type CryptoSessionState,
} from "../../../runtime/modules/crypto/domain/session-engine.js";
import {
  cryptoStrategyVersions,
  type CryptoStrategyRuntimeVersion,
} from "../../../runtime/modules/crypto/domain/strategy-versions.js";
import type { Logger } from "../../shared/logger.js";
import type { CryptoCandleStore } from "./crypto-candle-store.js";
import { fetchUpbitQuotes, UPBIT_CANDLE_FINALITY_DELAY_MS } from "./upbit-client.js";

/** 시계 오차 허용치(5초). 주식 모의투자 브로커와 동일한 기준을 적용한다. */
const FUTURE_QUOTE_TOLERANCE_MS = 5_000;
const TICK_INTERVAL_MS = 15_000;
const VALUATION_INTERVAL_MS = 60_000;

const httpError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

interface AccountRow {
  id: string;
  owner_id: string;
  title: string;
  source_run_id: string | null;
  strategy_id: CryptoStrategyId;
  strategy_version: string;
  market: string;
  timeframe: CryptoTimeframe;
  request_json: string;
  initial_cash: number;
  cash: number;
  holding_json: string | null;
  checkpoint_json: string;
  realized_pnl: number;
  active: number;
  active_from_ms: number | null;
  revision: number;
  last_bar_ms: number | null;
  valued_at_ms: number | null;
  warning: string | null;
  error: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface FillRow {
  id: string;
  signal_at_ms: number;
  filled_at_ms: number;
  market: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  fee: number;
  reason: CryptoTrade["reason"];
  pnl: number | null;
}

interface EventRow {
  id: number;
  severity: "INFO" | "WARNING" | "ERROR";
  message: string;
  created_at_ms: number;
}

export interface CryptoPaperServiceOptions {
  db: Database.Database;
  candleStore: CryptoCandleStore;
  logger?: Logger;
  now?: () => number;
  quotes?: typeof fetchUpbitQuotes;
  strategies?: readonly CryptoStrategyRuntimeVersion[];
  onAudit?: (actor: string, action: string, detail: Record<string, unknown>) => void;
  onErrorNotify?: (title: string, body: string, accountId: string) => void;
}

function accountStatus(row: Pick<AccountRow, "active" | "error">): CryptoPaperStatus {
  if (row.error) return "ERROR";
  return row.active ? "ACTIVE" : "INACTIVE";
}

/** 단일 객체(기존 SINGLE)와 배열(PORTFOLIO) 양쪽의 holding_json을 일관된 배열로 파싱한다. */
function parseHoldings(holdingJson: string | null): CryptoPaperHolding[] {
  if (!holdingJson) return [];
  const parsed = JSON.parse(holdingJson) as CryptoPaperHolding | CryptoPaperHolding[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function serializeHoldings(state: CryptoSessionState, mode: CryptoBacktestRequest["mode"]): string | null {
  if (mode === "PORTFOLIO") {
    const list = Object.values(state.holdings ?? {});
    return list.length > 0 ? JSON.stringify(list) : null;
  }
  return state.holding ? JSON.stringify(state.holding) : null;
}

/**
 * 코인 모의투자 다중 계좌 프리셋 서비스.
 * 백테스트와 동일한 확정 캔들 세션 엔진(advanceCryptoSession)을 공유하며,
 * 같은 (market, timeframe)을 구독하는 여러 계좌가 캔들 수집을 1회로 공유한다.
 */
export class CryptoPaperService {
  private readonly db: Database.Database;
  private readonly candleStore: CryptoCandleStore;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly quotes: typeof fetchUpbitQuotes;
  private readonly versions: readonly CryptoStrategyRuntimeVersion[];
  private readonly onAudit?: (actor: string, action: string, detail: Record<string, unknown>) => void;
  private readonly onErrorNotify?: (title: string, body: string, accountId: string) => void;

  private timer?: NodeJS.Timeout;
  private pending: Promise<void> | null = null;
  private readonly abort = new AbortController();
  private lastValuationAt = 0;

  constructor(options: CryptoPaperServiceOptions) {
    this.db = options.db;
    this.candleStore = options.candleStore;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.quotes = options.quotes ?? fetchUpbitQuotes;
    this.versions = options.strategies ?? cryptoStrategyVersions;
    this.onAudit = options.onAudit;
    this.onErrorNotify = options.onErrorNotify;
  }

  private latestFor(strategyId: CryptoStrategyId): CryptoStrategyRuntimeVersion {
    const matches = this.versions.filter((v) => v.strategyId === strategyId);
    const latest = matches.at(-1);
    if (!latest) throw new Error(`등록된 코인 전략 버전이 없습니다: ${strategyId}`);
    return latest;
  }

  private findVersion(version: string): CryptoStrategyRuntimeVersion | undefined {
    return this.versions.find((v) => v.version === version);
  }

  private versionUpdateBlocker(
    currentVersion: string,
    request: CryptoBacktestRequest,
    target = this.latestFor(request.strategyId),
  ): string | null {
    if (currentVersion === target.version) return null;
    if (!target.compatibleFrom.includes(currentVersion)) {
      return "대상 전략 버전이 현재 계좌 상태를 변환 없이 이어받을 수 없습니다.";
    }
    if (!target.acceptsRequest(request)) {
      return "현재 계좌 파라미터가 대상 전략 버전과 호환되지 않습니다.";
    }
    return null;
  }

  private toSummary(row: AccountRow): CryptoPaperAccountSummary {
    const holdings = parseHoldings(row.holding_json);
    const equity = row.cash + holdings.reduce((sum, h) => sum + h.quantity * h.lastPrice, 0);
    const totalReturnPct = row.initial_cash > 0 ? ((equity - row.initial_cash) / row.initial_cash) * 100 : 0;
    return {
      id: row.id,
      title: row.title,
      status: accountStatus(row),
      active: !!row.active,
      market: row.market,
      timeframe: row.timeframe,
      strategyId: row.strategy_id,
      strategyVersion: row.strategy_version,
      initialCash: row.initial_cash,
      equity,
      totalReturnPct,
      error: row.error,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  private toDetail(row: AccountRow): CryptoPaperAccountDetail {
    const summary = this.toSummary(row);
    const request = JSON.parse(row.request_json) as CryptoBacktestRequest;
    const holdings = parseHoldings(row.holding_json);
    const holding = holdings[0] ?? null;
    const unrealizedPnl = holdings.reduce((sum, h) => sum + (h.quantity * h.lastPrice - h.cost), 0);
    const latest = this.latestFor(row.strategy_id);
    const fills = this.db
      .prepare(
        `SELECT id, signal_at_ms, filled_at_ms, market, side, quantity, price, fee, reason, pnl
         FROM crypto_paper_fills WHERE account_id=? ORDER BY filled_at_ms DESC, id DESC LIMIT 100`,
      )
      .all(row.id) as FillRow[];
    const events = this.db
      .prepare(
        `SELECT id, severity, message, created_at_ms
         FROM crypto_paper_events WHERE account_id=? ORDER BY created_at_ms DESC, id DESC LIMIT 50`,
      )
      .all(row.id) as EventRow[];

    const state = JSON.parse(row.checkpoint_json) as CryptoSessionState;
    const hasFills = !!this.db
      .prepare("SELECT 1 FROM crypto_paper_fills WHERE account_id=? LIMIT 1")
      .get(row.id);
    const hasPending = state.pending !== null || Object.keys(state.pendings ?? {}).length > 0;
    const hasHolding = holdings.length > 0 || state.holding !== null || Object.keys(state.holdings ?? {}).length > 0;

    return {
      ...summary,
      sourceRunId: row.source_run_id,
      latestStrategyVersion: latest.version,
      versionUpdateBlocker: this.versionUpdateBlocker(row.strategy_version, request, latest),
      canEditInitialCash: !row.active && !hasFills && !hasHolding && !hasPending,
      canChangeTarget: !row.active && !hasHolding && !hasPending,
      revision: row.revision,
      request,
      cash: row.cash,
      realizedPnl: row.realized_pnl,
      unrealizedPnl,
      holding,
      holdings,
      trades: fills.map((f) => ({
        id: f.id,
        signalAtMs: f.signal_at_ms,
        filledAtMs: f.filled_at_ms,
        market: f.market,
        side: f.side,
        quantity: f.quantity,
        price: f.price,
        fee: f.fee,
        reason: f.reason,
        pnl: f.pnl,
      })),
      events: events.map((e) => ({
        id: e.id,
        severity: e.severity,
        message: e.message,
        createdAtMs: e.created_at_ms,
      })),
      lastBarMs: row.last_bar_ms,
      valuedAtMs: row.valued_at_ms,
      warning: row.warning,
    };
  }

  private recordEvent(accountId: string, severity: CryptoPaperEvent["severity"], message: string): void {
    this.db
      .prepare(
        `INSERT INTO crypto_paper_events(account_id, severity, message, created_at_ms)
         VALUES(?, ?, ?, ?)`,
      )
      .run(accountId, severity, message.slice(0, 1000), this.now());
  }

  /** 활성·꺼짐·문제 순(동일 상태는 생성순)으로 사용자의 코인 모의계좌 목록을 반환한다. */
  list(ownerId: string): CryptoPaperAccountSummary[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM crypto_paper_accounts WHERE owner_id=?
         ORDER BY CASE WHEN error IS NOT NULL THEN 2 WHEN active=1 THEN 0 ELSE 1 END, created_at_ms ASC`,
      )
      .all(ownerId) as AccountRow[];
    return rows.map((row) => this.toSummary(row));
  }

  get(ownerId: string, accountId: string): CryptoPaperAccountDetail | null {
    const row = this.db
      .prepare("SELECT * FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
      .get(ownerId, accountId) as AccountRow | undefined;
    return row ? this.toDetail(row) : null;
  }

  /** 직접 입력한 전략·마켓·파라미터·체결 설정으로 새 독립 코인 모의계좌(OFF)를 생성한다. */
  createDirect(
    ownerId: string,
    input: {
      request: CryptoBacktestRequest;
      title?: string;
      initialCash?: number;
      sourceRunId?: string | null;
    },
    actor = ownerId,
  ): CryptoPaperAccountDetail {
    const request = cryptoBacktestRequestSchema.parse(input.request);
    const detail = this.db
      .transaction(() => {
        const latest = this.latestFor(request.strategyId);
        const initialCash = input.initialCash ?? request.initialCash;
        const normalizedRequest: CryptoBacktestRequest = { ...request, initialCash };
        const strategyDef = getCryptoStrategy(normalizedRequest.strategyId);
        const title =
          input.title && input.title.trim().length > 0
            ? input.title.trim()
            : `${strategyDef.name} · ${normalizedRequest.market} (${normalizedRequest.timeframe})`;
        const id = randomUUID();
        const now = this.now();
        const initialState = initialCryptoSessionState(normalizedRequest, initialCash);

        this.db
          .prepare(
            `INSERT INTO crypto_paper_accounts(
              id, owner_id, title, source_run_id, strategy_id, strategy_version,
              market, timeframe, request_json, initial_cash, cash, holding_json,
              checkpoint_json, realized_pnl, active, active_from_ms, revision,
              last_bar_ms, valued_at_ms, warning, error, created_at_ms, updated_at_ms
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, NULL, 1, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            id,
            ownerId,
            title,
            input.sourceRunId ?? null,
            normalizedRequest.strategyId,
            latest.version,
            cryptoStoredMarketKey(normalizedRequest),
            normalizedRequest.timeframe,
            JSON.stringify(normalizedRequest),
            initialCash,
            initialCash,
            JSON.stringify(initialState),
            now,
            now,
          );
        this.recordEvent(
          id,
          "INFO",
          `모의계좌 생성 · ${title} · 초기 자금 ${initialCash.toLocaleString("ko-KR")}원`,
        );
        return this.get(ownerId, id)!;
      })
      .immediate();
    this.onAudit?.(actor, "crypto.paper.created", {
      accountId: detail.id,
      market: detail.market,
      timeframe: detail.timeframe,
      strategyId: detail.strategyId,
    });
    return detail;
  }

  /** OFF 상태 코인 모의계좌의 설정(파라미터·체결조건, 보유 없을 시 전략·종목·주기, 첫 체결 전 초기자금)을 수정한다. */
  update(
    ownerId: string,
    accountId: string,
    input: {
      expectedRevision: number;
      request: CryptoBacktestRequest;
      title?: string;
      initialCash?: number;
    },
    actor = ownerId,
  ): CryptoPaperAccountDetail {
    const parsedRequest = cryptoBacktestRequestSchema.parse(input.request);
    const detail = this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT * FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
          .get(ownerId, accountId) as AccountRow | undefined;
        if (!row) throw httpError(404, "코인 모의계좌를 찾을 수 없습니다.");
        if (row.revision !== input.expectedRevision) {
          throw httpError(409, "계좌 상태가 변경되었습니다. 새로고침 후 다시 시도하세요.");
        }
        if (row.active) {
          throw httpError(409, "자동매매를 끈 상태에서만 설정을 수정할 수 있습니다.");
        }
        const state = JSON.parse(row.checkpoint_json) as CryptoSessionState;
        if (state.pending !== null || Object.keys(state.pendings ?? {}).length > 0) {
          throw httpError(409, "대기 중인 주문이 있어 설정을 수정할 수 없습니다.");
        }
        const hasHolding =
          row.holding_json !== null ||
          state.holding !== null ||
          Object.keys(state.holdings ?? {}).length > 0;
        const hasFills = !!this.db
          .prepare("SELECT 1 FROM crypto_paper_fills WHERE account_id=? LIMIT 1")
          .get(accountId);
        const prevRequest = JSON.parse(row.request_json) as CryptoBacktestRequest;
        const strategyChanged = row.strategy_id !== parsedRequest.strategyId;
        const marketChanged =
          prevRequest.mode !== parsedRequest.mode ||
          JSON.stringify(cryptoRequestMarkets(prevRequest)) !== JSON.stringify(cryptoRequestMarkets(parsedRequest));
        const targetChanged = strategyChanged || marketChanged || row.timeframe !== parsedRequest.timeframe;
        if (targetChanged && hasHolding) {
          throw httpError(409, "보유 포지션이 없을 때만 전략·종목·봉 주기를 변경할 수 있습니다.");
        }

        const requestedCash = input.initialCash ?? row.initial_cash;
        const cashChanged = requestedCash !== row.initial_cash;
        if (cashChanged && (hasFills || hasHolding)) {
          throw httpError(409, "초기 모의자금은 자동매매 OFF 상태에서 첫 체결 전까지만 변경할 수 있습니다.");
        }

        const nextInitialCash = cashChanged ? requestedCash : row.initial_cash;
        const nextCash = cashChanged ? requestedCash : row.cash;
        const nextRequest: CryptoBacktestRequest = { ...parsedRequest, initialCash: nextInitialCash };
        const nextVersion = strategyChanged
          ? this.latestFor(nextRequest.strategyId).version
          : row.strategy_version;
        const nextSourceRunId = targetChanged ? null : row.source_run_id;
        const strategyDef = getCryptoStrategy(nextRequest.strategyId);
        const nextTitle =
          input.title !== undefined
            ? input.title.trim() || `${strategyDef.name} · ${cryptoRequestTargetLabel(nextRequest)} (${nextRequest.timeframe})`
            : row.title;

        // 체결 이력이 있으면 원장(cash, realizedPnl, totalFees, nextTradeSeq 등)과 보유 포지션을 보존하고,
        // 캔들·신호 재생 상태만 초기화해 재활성화 시 워밍업 캔들을 새로 수집하도록 한다.
        const nextState: CryptoSessionState = {
          ...state,
          cash: cashChanged ? requestedCash : state.cash,
          dayStartEquity: cashChanged ? requestedCash : state.dayStartEquity,
          peakEquity: cashChanged ? requestedCash : state.peakEquity,
          lastBarMs: null,
          recentCandles: [],
          signalCheckpoint: undefined,
          processedBars: 0,
          pending: null,
          pendings: {},
          lastBarMsByMarket: {},
          recentCandlesByMarket: {},
          signalCheckpointsByMarket: {},
          ...(marketChanged ? { lastExitAtMs: null, lastExitAtMsByMarket: {}, utcDay: "", dailyLossLocked: false } : {}),
        };

        const now = this.now();
        this.db
          .prepare(
            `UPDATE crypto_paper_accounts
             SET title=?, source_run_id=?, strategy_id=?, strategy_version=?,
                 market=?, timeframe=?, request_json=?, initial_cash=?, cash=?,
                 checkpoint_json=?, last_bar_ms=NULL, valued_at_ms=?,
                 warning=NULL, error=NULL, revision=revision+1, updated_at_ms=?
             WHERE id=? AND revision=?`,
          )
          .run(
            nextTitle,
            nextSourceRunId,
            nextRequest.strategyId,
            nextVersion,
            cryptoStoredMarketKey(nextRequest),
            nextRequest.timeframe,
            JSON.stringify(nextRequest),
            nextInitialCash,
            nextCash,
            JSON.stringify(nextState),
            hasHolding ? row.valued_at_ms : null,
            now,
            accountId,
            input.expectedRevision,
          );
        this.recordEvent(
          accountId,
          "INFO",
          `모의투자 설정 변경 · ${strategyDef.name} · ${cryptoRequestTargetLabel(nextRequest)} (${nextRequest.timeframe})`,
        );
        return this.get(ownerId, accountId)!;
      })
      .immediate();

    this.onAudit?.(actor, "crypto.paper.updated", {
      accountId: detail.id,
      market: detail.market,
      timeframe: detail.timeframe,
      strategyId: detail.strategyId,
    });
    return detail;
  }

  /** 완료된 코인 백테스트 설정으로 새 독립 모의계좌(OFF)를 생성한다. */
  createFromRun(
    ownerId: string,
    input: { sourceRunId: string; title?: string; initialCash?: number },
    actor = ownerId,
  ): CryptoPaperAccountDetail {
    const detail = this.db
      .transaction(() => {
        const run = this.db
          .prepare(
            "SELECT status, request_json, strategy_version FROM crypto_runs WHERE owner_id=? AND id=?",
          )
          .get(ownerId, input.sourceRunId) as
          | { status: string; request_json: string; strategy_version: string }
          | undefined;
        if (!run) throw httpError(404, "원본 코인 백테스트를 찾을 수 없습니다.");
        if (run.status !== "COMPLETED") {
          throw httpError(409, "완료된 코인 백테스트에서만 모의계좌를 생성할 수 있습니다.");
        }
        const strategy = this.findVersion(run.strategy_version);
        if (!strategy) {
          throw httpError(409, "원본 전략 버전을 실행할 수 없습니다. 최신 버전으로 다시 백테스트하세요.");
        }
        const request = cryptoBacktestRequestSchema.parse(JSON.parse(run.request_json));
        const initialCash = input.initialCash ?? request.initialCash;
        const strategyDef = getCryptoStrategy(request.strategyId);
        const title =
          input.title && input.title.trim().length > 0
            ? input.title.trim()
            : `${strategyDef.name} · ${cryptoRequestTargetLabel(request)} (${request.timeframe})`;
        const id = randomUUID();
        const now = this.now();
        const initialState = initialCryptoSessionState(request, initialCash);

        this.db
          .prepare(
            `INSERT INTO crypto_paper_accounts(
              id, owner_id, title, source_run_id, strategy_id, strategy_version,
              market, timeframe, request_json, initial_cash, cash, holding_json,
              checkpoint_json, realized_pnl, active, active_from_ms, revision,
              last_bar_ms, valued_at_ms, warning, error, created_at_ms, updated_at_ms
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, NULL, 1, NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            id,
            ownerId,
            title,
            input.sourceRunId,
            request.strategyId,
            run.strategy_version,
            cryptoStoredMarketKey(request),
            request.timeframe,
            JSON.stringify(request),
            initialCash,
            initialCash,
            JSON.stringify(initialState),
            now,
            now,
          );
        this.recordEvent(
          id,
          "INFO",
          `모의계좌 생성 · ${title} · 초기 자금 ${initialCash.toLocaleString("ko-KR")}원`,
        );
        return this.get(ownerId, id)!;
      })
      .immediate();
    this.onAudit?.(actor, "crypto.paper.created", {
      accountId: detail.id,
      market: detail.market,
      timeframe: detail.timeframe,
      strategyId: detail.strategyId,
    });
    return detail;
  }

  setActive(
    ownerId: string,
    accountId: string,
    active: boolean,
    expectedRevision: number,
    actor = ownerId,
  ): CryptoPaperAccountDetail {
    const detail = this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT * FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
          .get(ownerId, accountId) as AccountRow | undefined;
        if (!row) throw httpError(404, "코인 모의계좌를 찾을 수 없습니다.");
        if (row.revision !== expectedRevision) {
          throw httpError(409, "계좌 상태가 변경되었습니다. 새로고침 후 다시 시도하세요.");
        }
        if (Boolean(row.active) === active) return this.toDetail(row);

        const request = JSON.parse(row.request_json) as CryptoBacktestRequest;
        const state = JSON.parse(row.checkpoint_json) as CryptoSessionState;
        const latest = this.latestFor(row.strategy_id);
        const now = this.now();

        let nextVersion = row.strategy_version;
        if (active) {
          if (
            row.strategy_version !== latest.version &&
            !this.versionUpdateBlocker(row.strategy_version, request, latest)
          ) {
            nextVersion = latest.version;
          }
          if (!this.findVersion(nextVersion)) {
            throw httpError(409, "이 계좌에 고정된 전략 버전을 실행할 수 없습니다.");
          }
        } else {
          // OFF 시 대기 중인 예약 주문을 취소하고 보유 자산과 현금은 유지한다.
          state.pending = null;
          state.pendings = {};
        }

        this.db
          .prepare(
            `UPDATE crypto_paper_accounts
             SET active=?, active_from_ms=?, strategy_version=?, checkpoint_json=?,
                 revision=revision+1, error=NULL, warning=NULL, updated_at_ms=?
             WHERE id=? AND revision=?`,
          )
          .run(
            active ? 1 : 0,
            active ? now : null,
            nextVersion,
            JSON.stringify(state),
            now,
            accountId,
            expectedRevision,
          );
        this.recordEvent(
          accountId,
          "INFO",
          active ? "자동매매 ON · 다음 확정 캔들부터 매매 신호를 처리합니다." : "자동매매 OFF · 보유 자산과 현금을 유지합니다.",
        );
        return this.get(ownerId, accountId)!;
      })
      .immediate();

    this.onAudit?.(actor, active ? "crypto.paper.activated" : "crypto.paper.deactivated", {
      accountId,
    });
    return detail;
  }

  rename(
    ownerId: string,
    accountId: string,
    title: string,
    expectedRevision: number,
  ): CryptoPaperAccountDetail {
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT revision FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
          .get(ownerId, accountId) as { revision: number } | undefined;
        if (!row) throw httpError(404, "코인 모의계좌를 찾을 수 없습니다.");
        if (row.revision !== expectedRevision) {
          throw httpError(409, "계좌 상태가 변경되었습니다. 새로고침 후 다시 시도하세요.");
        }
        this.db
          .prepare(
            `UPDATE crypto_paper_accounts SET title=?, revision=revision+1, updated_at_ms=?
             WHERE id=? AND revision=?`,
          )
          .run(title.trim(), this.now(), accountId, expectedRevision);
        return this.get(ownerId, accountId)!;
      })
      .immediate();
  }

  updateVersion(
    ownerId: string,
    accountId: string,
    expectedRevision: number,
    targetVersion: string,
    actor = ownerId,
  ): CryptoPaperAccountDetail {
    const detail = this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT * FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
          .get(ownerId, accountId) as AccountRow | undefined;
        if (!row) throw httpError(404, "코인 모의계좌를 찾을 수 없습니다.");
        if (row.active) throw httpError(409, "자동매매를 OFF한 뒤 전략 버전을 변경하세요.");
        const latest = this.latestFor(row.strategy_id);
        if (row.revision !== expectedRevision || targetVersion !== latest.version) {
          throw httpError(409, "계좌 설정 또는 최신 전략 버전이 변경되었습니다. 다시 확인하세요.");
        }
        const request = JSON.parse(row.request_json) as CryptoBacktestRequest;
        const blocker = this.versionUpdateBlocker(row.strategy_version, request, latest);
        if (blocker) throw httpError(409, blocker);
        if (row.strategy_version === targetVersion) return this.toDetail(row);

        this.db
          .prepare(
            `UPDATE crypto_paper_accounts SET strategy_version=?, revision=revision+1, updated_at_ms=?
             WHERE id=? AND revision=?`,
          )
          .run(targetVersion, this.now(), accountId, expectedRevision);
        this.recordEvent(accountId, "INFO", `전략 버전 업데이트: ${row.strategy_version} → ${targetVersion}`);
        return this.get(ownerId, accountId)!;
      })
      .immediate();
    this.onAudit?.(actor, "crypto.paper.version-updated", { accountId, targetVersion });
    return detail;
  }

  remove(ownerId: string, accountId: string, actor = ownerId): void {
    this.db
      .transaction(() => {
        const row = this.db
          .prepare("SELECT active FROM crypto_paper_accounts WHERE owner_id=? AND id=?")
          .get(ownerId, accountId) as { active: number } | undefined;
        if (!row) throw httpError(404, "코인 모의계좌를 찾을 수 없습니다.");
        if (row.active) throw httpError(409, "자동매매를 OFF한 뒤 계좌를 삭제하세요.");
        this.db.prepare("DELETE FROM crypto_paper_accounts WHERE owner_id=? AND id=?").run(ownerId, accountId);
      })
      .immediate();
    this.onAudit?.(actor, "crypto.paper.deleted", { accountId });
  }

  start(): void {
    if (this.timer || this.abort.signal.aborted) return;
    const poll = () => {
      void this.tick().catch((error) => {
        this.logger?.error({ module: "crypto-paper", err: error }, "코인 모의투자 스케줄러 오류");
      });
    };
    this.timer = setInterval(poll, TICK_INTERVAL_MS);
    this.timer.unref();
    poll();
  }

  tick(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    this.pending ??= this.process().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async process(): Promise<void> {
    const now = this.now();
    const activeRows = this.db
      .prepare("SELECT * FROM crypto_paper_accounts WHERE active=1 ORDER BY created_at_ms ASC")
      .all() as AccountRow[];

    // 동일 timeframe의 활성 계좌들이 필요한 마켓별 캔들을 1회씩만 수집해 공유한다.
    const byTimeframe = new Map<CryptoTimeframe, AccountRow[]>();
    for (const row of activeRows) {
      const list = byTimeframe.get(row.timeframe) ?? [];
      list.push(row);
      byTimeframe.set(row.timeframe, list);
    }

    for (const [timeframe, rows] of byTimeframe) {
      if (this.abort.signal.aborted) return;
      const unitMs = CRYPTO_TIMEFRAME_MS[timeframe];
      const latestFinalEndMs =
        Math.floor((now - UPBIT_CANDLE_FINALITY_DELAY_MS) / unitMs) * unitMs;

      const marketEarliest = new Map<string, number>();
      let maxBtcRegimeDays = 0;
      let regimeEarliestMs = Number.POSITIVE_INFINITY;
      let btcRsFromMs = Number.POSITIVE_INFINITY;
      const dueRows: AccountRow[] = [];

      for (const row of rows) {
        if (row.last_bar_ms !== null && row.last_bar_ms >= latestFinalEndMs) continue;
        const request = cryptoBacktestRequestSchema.parse(JSON.parse(row.request_json));
        const strategy = this.findVersion(row.strategy_version);
        const warmup = strategy ? strategy.warmupBars(request) : 120;
        const neededFrom =
          row.last_bar_ms !== null
            ? row.last_bar_ms
            : (row.active_from_ms ?? now) - warmup * unitMs;
        if (latestFinalEndMs < neededFrom + unitMs) continue;
        dueRows.push(row);
        for (const market of cryptoRequestMarkets(request)) {
          marketEarliest.set(market, Math.min(marketEarliest.get(market) ?? Infinity, neededFrom));
        }
        if (request.parameters.btcRegimeEmaDays > 0) {
          maxBtcRegimeDays = Math.max(maxBtcRegimeDays, request.parameters.btcRegimeEmaDays);
          regimeEarliestMs = Math.min(regimeEarliestMs, neededFrom);
        }
        if (request.strategyId === "crypto-btc-rs-breakout") {
          const state = JSON.parse(row.checkpoint_json) as CryptoSessionState;
          const replayStarts = [
            state.recentCandles[0]?.startMs,
            ...Object.values(state.recentCandlesByMarket ?? {}).map((list) => list[0]?.startMs),
          ].filter((v): v is number => typeof v === "number");
          btcRsFromMs = Math.min(btcRsFromMs, neededFrom, ...replayStarts);
        }
      }
      if (dueRows.length === 0) continue;

      const candlesByMarket = new Map<string, CryptoCandle[]>();
      const failedMarkets = new Map<string, string>();
      for (const [market, earliestFromMs] of marketEarliest) {
        if (this.abort.signal.aborted) return;
        try {
          const loaded = await this.candleStore.ensureRange(
            market,
            timeframe,
            earliestFromMs,
            latestFinalEndMs,
            this.abort.signal,
          );
          candlesByMarket.set(market, loaded.candles);
        } catch (error) {
          if (this.abort.signal.aborted) return;
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
          failedMarkets.set(market, message);
          this.logger?.warn(
            { module: "crypto-paper", market, timeframe, err: error },
            "코인 모의투자 캔들 조회 실패",
          );
        }
      }

      let btcDailyCandles: CryptoCandle[] | undefined;
      let btcCandles: CryptoCandle[] | undefined;
      let btcError: string | null = null;
      try {
        if (Number.isFinite(btcRsFromMs)) {
          const btc = await this.candleStore.ensureRange(
            "KRW-BTC",
            timeframe,
            btcRsFromMs,
            latestFinalEndMs,
            this.abort.signal,
          );
          btcCandles = btc.candles;
        }
        if (maxBtcRegimeDays > 0 && Number.isFinite(regimeEarliestMs)) {
          const dayMs = 86_400_000;
          const daily = await this.candleStore.ensureDailyRange(
            "KRW-BTC",
            regimeEarliestMs - (maxBtcRegimeDays + 10) * dayMs,
            latestFinalEndMs,
            this.abort.signal,
          );
          btcDailyCandles = daily.candles;
        }
      } catch (error) {
        if (this.abort.signal.aborted) return;
        btcError = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      }

      for (const row of dueRows) {
        if (this.abort.signal.aborted) return;
        const request = cryptoBacktestRequestSchema.parse(JSON.parse(row.request_json));
        const markets = cryptoRequestMarkets(request);
        const failed = markets.find((m) => failedMarkets.has(m));
        if (failed) {
          this.recordAccountError(row, failedMarkets.get(failed)!);
          continue;
        }
        if (btcError && (request.parameters.btcRegimeEmaDays > 0 || request.strategyId === "crypto-btc-rs-breakout")) {
          this.recordAccountError(row, btcError);
          continue;
        }
        const sharedCandles = markets.flatMap((m) => candlesByMarket.get(m) ?? []);
        this.processAccount(row, sharedCandles, latestFinalEndMs, btcDailyCandles, btcCandles);
      }
    }

    if (!this.abort.signal.aborted && now - this.lastValuationAt >= VALUATION_INTERVAL_MS) {
      this.lastValuationAt = now;
      await this.markHoldings();
    }
  }

  private processAccount(
    row: AccountRow,
    sharedCandles: readonly CryptoCandle[],
    throughMs: number,
    btcDailyCandles?: readonly CryptoCandle[],
    btcCandles?: readonly CryptoCandle[],
  ): void {
    try {
      const request = cryptoBacktestRequestSchema.parse(JSON.parse(row.request_json));
      const latest = this.latestFor(row.strategy_id);
      let version = row.strategy_version;
      let strategy = this.findVersion(version);
      if (version !== latest.version && !this.versionUpdateBlocker(version, request, latest)) {
        version = latest.version;
        strategy = latest;
      }
      if (!strategy) throw new Error("이 계좌에 고정된 전략 버전을 실행할 수 없습니다.");

      const state = JSON.parse(row.checkpoint_json) as CryptoSessionState;
      const newCandles = sharedCandles.filter((bar) => {
        if (bar.endMs > throughMs) return false;
        const prev = request.mode === "PORTFOLIO"
          ? state.lastBarMsByMarket?.[bar.market]
          : state.lastBarMs ?? undefined;
        return prev === undefined || bar.endMs > prev;
      });
      if (newCandles.length === 0) return;

      const output = strategy.advanceSession(request, state, newCandles, {
        throughMs,
        signalAfterMs: row.active_from_ms ?? this.now(),
        recordEquityCurve: false,
        btcDailyCandles: request.parameters.btcRegimeEmaDays > 0 ? btcDailyCandles : undefined,
        btcCandles: request.strategyId === "crypto-btc-rs-breakout" ? btcCandles : undefined,
      });

      const observed = this.now();
      const warning = output.warnings.length > 0 ? output.warnings.at(-1)!.slice(0, 500) : null;
      const serializedHoldings = serializeHoldings(output.state, request.mode);

      this.db
        .transaction(() => {
          const updated = this.db
            .prepare(
              `UPDATE crypto_paper_accounts
               SET strategy_version=?, cash=?, holding_json=?, checkpoint_json=?, realized_pnl=?,
                   last_bar_ms=?, valued_at_ms=?, warning=?, error=NULL, updated_at_ms=?
               WHERE id=? AND revision=? AND active=1`,
            )
            .run(
              version,
              output.state.cash,
              serializedHoldings,
              JSON.stringify(output.state),
              output.state.realizedPnl,
              output.state.lastBarMs,
              serializedHoldings ? (output.state.lastBarMs ?? observed) : null,
              warning,
              observed,
              row.id,
              row.revision,
            );
          if (updated.changes === 0) return;

          const insertFill = this.db.prepare(
            `INSERT OR IGNORE INTO crypto_paper_fills(
              id, account_id, signal_at_ms, filled_at_ms, market, side, quantity, price, fee, reason, pnl, created_at_ms
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const trade of output.trades) {
            insertFill.run(
              `${row.id}:${trade.id}`,
              row.id,
              trade.signalAtMs,
              trade.filledAtMs,
              trade.market,
              trade.side,
              trade.quantity,
              trade.price,
              trade.fee,
              trade.reason,
              trade.pnl,
              observed,
            );
            this.recordEvent(
              row.id,
              "INFO",
              `${trade.side === "BUY" ? "매수" : "매도"} 체결 · ${trade.market} ${trade.quantity}개 @ ${trade.price.toLocaleString("ko-KR")}원 (${trade.reason})`,
            );
          }
          for (const warn of output.warnings) {
            this.recordEvent(row.id, "WARNING", warn);
          }
        })
        .immediate();
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      this.logger?.warn({ module: "crypto-paper", accountId: row.id, err: error }, "코인 모의계좌 틱 처리 실패");
      this.recordAccountError(row, message);
    }
  }

  private recordAccountError(row: AccountRow, message: string): void {
    const previousError = row.error;
    const updated = this.db
      .prepare(
        `UPDATE crypto_paper_accounts SET error=?, updated_at_ms=?
         WHERE id=? AND revision=? AND active=1`,
      )
      .run(message, this.now(), row.id, row.revision);
    if (updated.changes > 0 && previousError !== message) {
      this.recordEvent(row.id, "ERROR", message);
      this.onErrorNotify?.(`코인 모의투자 오류 · ${row.title}`, message, row.id);
    }
  }

  /** 보유 포지션의 현재가를 60초마다 갱신한다. 404 마켓은 개별 격리되고 시계 오차 +5초를 허용한다. */
  private async markHoldings(): Promise<void> {
    const rows = this.db
      .prepare("SELECT id, holding_json, revision, valued_at_ms FROM crypto_paper_accounts WHERE holding_json IS NOT NULL")
      .all() as { id: string; holding_json: string; revision: number; valued_at_ms: number | null }[];
    if (rows.length === 0) return;

    const positions = rows.map((row) => {
      const raw = JSON.parse(row.holding_json) as CryptoPaperHolding | CryptoPaperHolding[];
      return {
        ...row,
        isArray: Array.isArray(raw),
        holdings: Array.isArray(raw) ? raw : [raw],
      };
    });
    const markets = [...new Set(positions.flatMap((p) => p.holdings.map((h) => h.market)))];
    if (markets.length === 0) return;
    let quotes: Map<string, { price: number; atMs: number }>;
    try {
      quotes = await this.quotes(markets, this.abort.signal);
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.logger?.warn({ module: "crypto-paper", err: error }, "코인 보유 시세 평가 갱신 실패");
      }
      return;
    }
    if (this.abort.signal.aborted) return;

    const now = this.now();
    const update = this.db.prepare(
      `UPDATE crypto_paper_accounts SET holding_json=?, valued_at_ms=?
       WHERE id=? AND revision=? AND holding_json=? AND (valued_at_ms IS NULL OR valued_at_ms<?)`,
    );
    for (const pos of positions) {
      let latestAtMs = 0;
      const nextHoldings = pos.holdings.map((h) => {
        const quote = quotes.get(h.market);
        if (quote && quote.atMs <= now + FUTURE_QUOTE_TOLERANCE_MS) {
          latestAtMs = Math.max(latestAtMs, quote.atMs);
          return { ...h, lastPrice: quote.price };
        }
        return h;
      });
      if (latestAtMs > 0) {
        const nextJson = pos.isArray ? JSON.stringify(nextHoldings) : JSON.stringify(nextHoldings[0]!);
        update.run(
          nextJson,
          latestAtMs,
          pos.id,
          pos.revision,
          pos.holding_json,
          latestAtMs,
        );
      }
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
    await this.pending?.catch((error) => {
      if (!this.abort.signal.aborted) throw error;
    });
  }
}
