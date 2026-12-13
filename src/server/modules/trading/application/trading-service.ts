import { buyCashWithCommission, sizeDailyBuyAtOpen } from "../../../../runtime/modules/backtest/domain/execution.js";
import { TradingToggleHistory } from "./trading-toggle-history.js";
import type { TradingToggle } from "../../../../shared/schemas/trading.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../../../runtime/shared/db/database.js";
import { DailyPositionSlots, priorVolumeCapacity } from "../../../../runtime/modules/strategy/domain/daily-decision.js";
import type { AnyTradingStrategy } from "../../../../runtime/modules/strategy/domain/strategy.js";
import { paperFillPrice, paperTradingCostProfile } from "./paper-trading-cost.js";
import { getCostProfile, getKrxExecutionRules, getSlippageProfile, sellTaxAmount } from "../../../../runtime/modules/backtest/domain/cost-profiles.js";
import type { OrderIntent } from "../../../../runtime/modules/backtest/domain/types.js";
import { backtestJobs } from "../../../../runtime/shared/db/operations-schema.js";
import { backtestRuns } from "../../../shared/db/backtest-result-schema.js";
import { paperTradingAccount, tradingControl, tradingDeployments, tradingEvents, tradingOrders } from "../../../shared/db/trading-schema.js";
import { backtestRequestSchema } from "../../../../shared/schemas/backtest-request.js";
import { paperTradingAccountId, PAPER_TRADING_INITIAL_CASH_KRW, paperInitialCashSchema, tradingSetupSchema, type TradingArtifact, type TradingDeployment, type TradingEvent, type TradingEventCounts, type TradingEventsPage, type TradingEventSeverity, type TradingOrder, type TradingQuote, type TradingSetup, type TradingSnapshot, type TradingSource } from "../../../../shared/schemas/trading.js";
import { kstDateOf } from "../../../../runtime/modules/market-data/domain/kst-date.js";
import { BrokerHoldingsChangedError, BrokerRequestError, type BrokerHolding, type BrokerOrder, type TradingBroker } from "./broker-port.js";
import { isFreshQuoteTimestamp, QUOTE_MAX_FUTURE_MS, resolveFreshQuotes, summarizeUnreadyQuotes } from "./quote-freshness.js";
import { TradingDataRequired, type TradingDataNeed } from "./trading-data.js";
import type { IntradayTradingSetup } from "../../../../shared/schemas/trading.js";
import { advanceIntradaySession, cancelIntradayPending } from "../../../../runtime/modules/intraday/domain/session-engine.js";
import { readRuntimeVersions } from "../../../../runtime/shared/runtime-versions.js";
import { getIntradayStrategy, INTRADAY_STRATEGIES, intradayRunRequestSchema } from "../../../../shared/schemas/intraday-strategies.js";
import { isLegacyIntradayStrategyId, MINUTE_MS, type IntradayRequest } from "../../../../shared/schemas/intraday.js";
import { backfillMinuteCheckpoint, LEGACY_INTRADAY_PAPER_BLOCK_MESSAGE, minuteSetup, nextMinuteWindow, readMinuteCheckpoint, recordMinuteBalance, recordMinuteOrders, settleMinuteWindow, startMinuteCheckpoint, upgradeMinuteCheckpoint, type IntradayPaperData } from "./intraday-paper-session.js";

export interface StrategyArtifactStore {
  list(): TradingArtifact[];
  load(strategyId: string, artifactHash: string): Promise<AnyTradingStrategy>;
  bundlePath(artifactHash: string): string;
}

export interface ManagedPosition { quantity: number; cost: number; enteredAtMs: number }
export type ManagedPortfolio = Record<string, ManagedPosition>;
const TRADING_SNAPSHOT_EVENT_LIMIT = 10;
const TRADING_EVENTS_DEFAULT_LIMIT = 20;
const TRADING_EVENTS_MAX_LIMIT = 100;
interface EntryHold { symbol: string; bars: number; requiredBars: number }
function entryHoldSummary(holds: readonly EntryHold[] = [], actionGaps: readonly string[] = []): string {
  const shown = holds.slice(0, 5).map(hold => `${hold.symbol} ${hold.bars}/${hold.requiredBars}봉`);
  const history = holds.length ? ` · 이력 부족 매수 보류 ${holds.length}종목 (${shown.join(", ")}${holds.length > shown.length ? " 외" : ""})` : "";
  return history + (actionGaps.length ? ` · 자본변동 결손 매수 보류 ${actionGaps.length}종목 (${actionGaps.slice(0, 5).join(", ")}${actionGaps.length > 5 ? " 외" : ""})` : "");
}
export interface TradingDecisionEngine {
  /** 장 시작 후 한정된 실행 창만 허용한다. 휴장·미확인 달력에서는 주문하지 않는다. */
  canTrade(now: number): boolean;
  evaluate(input: {
    deployment: TradingDeployment;
    portfolio: ManagedPortfolio;
    cashKrw: number;
    checkpoint: string | null;
    warmupOnly: boolean;
    throughBarMs?: number;
    previousArtifact?: { hash: string; checkpoint: string };
  }): Promise<{ checkpoint: string; barTsMs: number; orders: readonly OrderIntent[]; entryHolds?: readonly EntryHold[]; actionGapHolds?: readonly string[]; priorVolumes?: Record<string, number>; venues?: Record<string, "KOSPI" | "KOSDAQ"> }>;
  close(): Promise<void>;
}

type DeploymentRow = typeof tradingDeployments.$inferSelect;
type OrderRow = typeof tradingOrders.$inferSelect;
interface AccountSnapshot { holdings: BrokerHolding[]; cashBuyingPower: number }
const PENDING = ["CREATED", "SENDING", "UNKNOWN", "OPEN", "PARTIAL", "CANCEL_REQUESTED"];
const LEASE_MS = 120_000;
const SYNC_MAX_AGE_MS = 30_000;

export class TradingError extends Error {
  constructor(message: string, readonly code = "TRADING_CONFLICT", readonly statusCode = 409) { super(message); }
}

export class TradingService {
  private readonly token = randomUUID();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  private preparing: Promise<void> | null = null;
  private activation: Promise<TradingSnapshot> | null = null;
  private preparation: { deploymentId: string; revision: number; state: NonNullable<TradingSnapshot["dataPreparation"]> } | null = null;
  private brokerOperation: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private acquired = false;
  private retryMinuteAt = 0;
  private leaseExtensionRevision: number | null = null;
  private versionRetry: { target: string; revision: number; after: number } | null = null;
  private quoteWait: {
    deploymentId: string;
    revision: number;
    date: string;
    result: Awaited<ReturnType<TradingDecisionEngine["evaluate"]>>;
    sourceCheckpoint: string | null;
    sourceCash: number;
    sourcePortfolio: string;
    summary: string;
  } | null = null;
  private terminalSyncAt = 0;
  private readonly cancelRetry = new Map<string, { after: number; attempts: number }>();
  private readonly toggleHistory: TradingToggleHistory;
  private readonly toggleRequests = new Map<string, Promise<TradingSnapshot>>();
  private readonly db;
  constructor(private readonly deps: {
    database: DatabaseHandle;
    accountSlot?: number;
    broker: TradingBroker;
    artifacts: StrategyArtifactStore;
    engine: TradingDecisionEngine;
    intraday?: IntradayPaperData;
    prepareData?: (need: TradingDataNeed, onProgress: (message: string) => void, shouldStop: () => boolean) => Promise<string | void>;
    enabled?: boolean;
    now?: () => number;
    notify?: (message: string, presetId?: string) => void;
  }) {
    this.db = deps.database.db;
    this.toggleHistory = new TradingToggleHistory(deps.database, this.slot, () => this.now());
    this.db.insert(tradingControl).values({singleton:this.slot}).onConflictDoNothing().run();
    if (this.isPaper) { this.initializePaper(); this.hydratePaperSource(); }
    else if (this.control().mode === "PAPER") throw new TradingError("모의투자 저장소를 실매매 실행기로 열 수 없습니다.");
  }
  private get slot() { return this.deps.accountSlot ?? 1; }
  private get paperAccountId() { return paperTradingAccountId(this.slot); }
  private get isPaper() { return this.deps.broker.mode === "PAPER"; }
  private hydratePaperSource() {
    this.deps.database.sqlite.transaction(() => {
      const row=this.current(); if(!row||row.mode!=="PAPER")return;
      if (minuteSetup(row)) return;
      const setup=tradingSetupSchema.parse(JSON.parse(row.setupJson));
      if(!setup.sourceJobId||(setup.paperCommissionProfileId!==undefined&&setup.paperSlippageProfileId!==undefined))return;
      const job=this.db.select().from(backtestJobs).where(eq(backtestJobs.id,setup.sourceJobId)).get();
      let request:ReturnType<typeof backtestRequestSchema.safeParse>|null=null;
      try{if(job?.status==="COMPLETED")request=backtestRequestSchema.safeParse(JSON.parse(job.requestJson));}catch{ /* 손상된 원본은 기본 설정을 유지하고 사용자에게 알린다. */ }
      const execution=request?.success?request.data.execution:null;
      const profiles=tradingSetupSchema.safeParse({...setup,paperCommissionProfileId:setup.paperCommissionProfileId??execution?.commissionProfileId,paperSlippageProfileId:setup.paperSlippageProfileId??execution?.slippageProfileId});
      if(execution&&profiles.success&&profiles.data.paperCommissionProfileId&&profiles.data.paperSlippageProfileId){
        this.db.update(tradingDeployments).set({setupJson:JSON.stringify(profiles.data)}).where(eq(tradingDeployments.id,row.id)).run();
        return;
      }
      const message="원본 백테스트의 체결 비용을 확인할 수 없어 기존 모의투자 기본 비용을 사용합니다.";
      const prior=this.db.select().from(tradingEvents).where(and(eq(tradingEvents.deploymentId,row.id),eq(tradingEvents.message,message))).get();
      if(!prior)this.event(message,"system","WARNING",row.id);
    }).immediate();
  }
  private initializePaper() {
    this.deps.database.sqlite.transaction(() => {
      if (this.control().mode === "PAPER") return;
      const previous = this.current();
      const now = this.now();
      // 실계좌의 잔고·주문·손익은 이력으로 보관하고 설정만 새 모의 전략으로 복사한다.
      if (previous) {
        this.db.update(tradingDeployments).set({slot:null,status:"INACTIVE",updatedAtMs:now,activity:"모의투자 전환 · 실매매 이력 보관"}).where(eq(tradingDeployments.id,previous.id)).run();
        const setup = tradingSetupSchema.parse(JSON.parse(previous.setupJson));
        const id = randomUUID();
        this.db.insert(tradingDeployments).values({id,slot:this.slot,accountSlot:this.slot,mode:"PAPER",setupJson:previous.setupJson,name:previous.name,version:previous.version,status:"INACTIVE",createdAtMs:now,updatedAtMs:now,returnBase:setup.budgetKrw,activity:"모의투자 · 자동매매 OFF"}).run();
        this.event("기존 설정을 모의투자로 복사 · 실계좌 포지션과 주문은 이력으로 분리 보관", "system", "INFO", id);
      }
      this.db.update(tradingControl).set({mode:"PAPER",revision:sql`${tradingControl.revision}+1`,accountId:this.paperAccountId,accountsJson:"[]",snapshotJson:null,syncedAtMs:null,error:null,executorToken:null,executorExpiresAtMs:null}).where(eq(tradingControl.singleton,this.slot)).run();
    }).immediate();
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private control() { return this.db.select().from(tradingControl).where(eq(tradingControl.singleton,this.slot)).get()!; }
  private current() { return this.db.select().from(tradingDeployments).where(eq(tradingDeployments.slot,this.slot)).get() ?? null; }
  private portfolio(row: DeploymentRow): ManagedPortfolio { return JSON.parse(row.portfolioJson) as ManagedPortfolio; }
  private strategyCash(row: DeploymentRow): number {
    return this.deployment(row).budgetKrw + row.realizedPnl - Object.values(this.portfolio(row)).reduce((sum, position) => sum + position.cost, 0);
  }
  private event(message: string, actor="system", severity: "INFO"|"WARNING"|"ERROR"="INFO", id=this.current()?.id ?? null) {
    this.db.insert(tradingEvents).values({accountSlot:this.slot,deploymentId:id,actor,severity,message,createdAtMs:this.now()}).run();
  }
  private change(expectedRevision: number, fn: () => void) {
    this.deps.database.sqlite.transaction(() => {
      if (this.control().revision !== expectedRevision) throw new TradingError("다른 화면에서 매매 상태가 변경되었습니다. 새로고침 후 다시 확인하세요.","STALE_REVISION");
      fn();
      this.db.update(tradingControl).set({revision:expectedRevision+1}).where(eq(tradingControl.singleton,this.slot)).run();
    }).immediate();
  }
  private requireInactive(): DeploymentRow {
    const row=this.current();
    if (!row) throw new TradingError("등록된 매매 전략이 없습니다.");
    if (row.status!=="INACTIVE" || this.pending(row.id).length) throw new TradingError("미체결·체결 확인을 마친 비활성 상태에서만 변경할 수 있습니다.");
    return row;
  }
  private pending(id?: string): OrderRow[] {
    return this.db.select().from(tradingOrders).where(and(inArray(tradingOrders.status,PENDING),id?eq(tradingOrders.deploymentId,id):undefined,this.isPaper?eq(tradingOrders.accountId,this.paperAccountId):undefined)).all();
  }
  private deployment(row: DeploymentRow): TradingDeployment {
    if (minuteSetup(row)) throw new TradingError("분봉 모의투자의 종목·전략·체결 설정은 원본 백테스트에 고정됩니다.");
    const setup=tradingSetupSchema.parse(JSON.parse(row.setupJson));
    const latest=this.deps.artifacts.list().find(a=>a.strategyId===setup.strategyId&&a.latest);
    return {...setup,id:row.id,name:row.name,version:row.version,status:row.status,createdAtMs:row.createdAtMs,updatedAtMs:row.updatedAtMs,activatedAtMs:row.activatedAtMs,lastDecisionAtMs:row.lastDecisionAtMs,lastError:row.lastError,activity:row.activity,latestArtifactHash:latest?.artifactHash??null,latestVersion:latest?.version??null};
  }
  artifacts(): TradingArtifact[] { return this.deps.artifacts.list(); }
  private paperCapital(): TradingSnapshot["paperCapital"] {
    if(!this.isPaper)return null;
    const account=this.db.select().from(paperTradingAccount).where(eq(paperTradingAccount.singleton,this.slot)).get();
    const filled=this.deps.database.sqlite.prepare("SELECT 1 FROM paper_trading_orders WHERE account_slot = ? AND json_extract(payload_json, '$.order.filledQuantity') > 0 LIMIT 1").get(this.slot);
    const row=this.current(), status=row?.status;
    return {initialCashKrw:account?.initialCash??PAPER_TRADING_INITIAL_CASH_KRW,canEdit:(!status||status==="INACTIVE")&&!filled&&!this.pending().length&&Object.keys(JSON.parse(account?.holdingsJson??"{}")).length===0};
  }
  private setInitialCash(value:number|undefined,actor:string) {
    if(value===undefined)return;
    const amount=paperInitialCashSchema.parse(value);
    const capital=this.paperCapital();
    if(!capital)throw new TradingError("초기 모의자금은 모의투자에서만 설정할 수 있습니다.");
    if(amount===capital.initialCashKrw)return;
    if(!capital.canEdit)throw new TradingError("초기 모의자금은 자동매매 OFF 상태에서 첫 체결 전까지만 변경할 수 있습니다.");
    // 전략 설정과 같은 트랜잭션에서 저장해 실패한 설정이 잔고만 바꾸지 않게 한다.
    this.db.insert(paperTradingAccount).values({singleton:this.slot,initialCash:amount,cash:amount}).onConflictDoUpdate({target:paperTradingAccount.singleton,set:{initialCash:amount,cash:amount}}).run();
    this.db.update(tradingControl).set({snapshotJson:JSON.stringify({holdings:[],cashBuyingPower:amount}),syncedAtMs:this.now(),error:null}).where(eq(tradingControl.singleton,this.slot)).run();
    this.event(`초기 모의자금 변경: ${amount.toLocaleString("ko-KR")}원`,actor);
  }
  prepareData(expectedRevision: number, actor: string, initialNeed?: TradingDataNeed): TradingSnapshot {
    const before = this.requireInactive();
    if (minuteSetup(before)) throw new TradingError("분봉 데이터는 확정 봉을 처리할 때 자동으로 준비합니다.");
    if (this.control().revision !== expectedRevision) throw new TradingError("매매 설정이 변경되었습니다.", "STALE_REVISION");
    if (!this.deps.prepareData) throw new TradingError("매매 데이터 수집기를 사용할 수 없습니다.");
    if (this.stopping) throw new TradingError("서버 종료 중에는 데이터 준비를 시작할 수 없습니다.");
    if (this.activation) throw new TradingError("자동 매매 활성화가 진행 중입니다.");
    if (this.preparing) {
      if (this.preparation?.deploymentId === before.id && this.preparation.revision === expectedRevision) return this.snapshot();
      throw new TradingError("이전 설정의 데이터 준비를 정리하고 있습니다. 잠시 후 다시 시도하세요.");
    }
    if (!this.acquire()) throw new TradingError("다른 실행기에서 매매 데이터를 처리하고 있습니다. 잠시 후 다시 시도하세요.");
    this.change(expectedRevision, () => {
      this.requireInactive();
      this.db.update(tradingDeployments).set({ lastError: null, activity: "매매 데이터 확인 중", updatedAtMs: this.now() }).where(eq(tradingDeployments.id, before.id)).run();
      this.event("매매 데이터 확인·복구 시작 · 자동매매 OFF 유지", actor);
    });
    const revision = expectedRevision + 1;
    const preparation = { deploymentId: before.id, revision, state: { status: "RUNNING" as const, message: "매매 데이터 확인 중" } };
    this.preparation = preparation;
    const current = () => {
      const row = this.current(), control = this.control();
      return row?.id === before.id && row.status === "INACTIVE" && control.revision === revision && control.executorToken === this.token && (control.executorExpiresAtMs ?? 0) > this.now();
    };
    const shouldStop = () => this.stopping || !current();
    const progress = (message: string, status: NonNullable<TradingSnapshot["dataPreparation"]>["status"] = "RUNNING") => {
      // 설정 변경·다른 실행기의 임대 획득과 같은 쓰기 경계에서 확인한다.
      this.deps.database.sqlite.transaction(() => {
        if (!current()) return;
        this.preparation = { ...preparation, state: { status, message } };
        this.db.update(tradingDeployments).set({ activity: message, lastError: status === "FAILED" ? message : null }).where(eq(tradingDeployments.id, before.id)).run();
        if (status === "RUNNING") {
          // 사용자가 데이터 준비 중 ON을 선택했다면 작업 목록에도 같은 진행 상태를 이어서 표시한다.
          const activeToggle = this.toggleHistory.active();
          if (this.activation && activeToggle?.deploymentId === before.id && activeToggle.action === "activate") {
            this.toggleHistory.update(activeToggle.id, "RUNNING", message);
          }
        } else {
          this.event(message, "system", status === "FAILED" ? "ERROR" : "INFO", before.id);
        }
      }).immediate();
    };
    // HTTP 응답 뒤 수집·검증을 이어간다. 워밍업 주문과 체크포인트는 저장하지 않는다.
    this.preparing = Promise.resolve().then(async () => {
      const attempted = new Map<string, string | void>();
      let need = initialNeed;
      let cause = "";
      for (let stage = 0; stage < 20; stage++) {
        if (shouldStop()) throw new Error("서버 종료 또는 매매 설정 변경으로 데이터 준비를 중단했습니다.");
        if (need) {
          const key = JSON.stringify(need);
          if (attempted.has(key)) {
            const details = [cause, attempted.get(key)].filter(Boolean).join(" · ");
            throw new Error(`수집·재검증 후에도 해결되지 않았습니다. ${details}`);
          }
          const diagnostics = await this.deps.prepareData!(need, (message) => progress(message), shouldStop);
          attempted.set(key, diagnostics);
        }
        if (shouldStop()) throw new Error("서버 종료 또는 매매 설정 변경으로 데이터 준비를 중단했습니다.");
        progress("매매 데이터 수집 후 전략 입력 검증 중");
        try {
          const ready = await this.deps.engine.evaluate({ deployment: this.deployment(before), portfolio: this.portfolio(before), cashKrw: this.strategyCash(before), checkpoint: before.checkpoint, warmupOnly: true });
          if (shouldStop()) throw new Error("서버 종료 또는 매매 설정 변경으로 데이터 준비를 중단했습니다.");
          if (this.activation) {
            progress("매매 데이터 준비 완료 · 자동매매 활성화를 진행하고 있습니다.");
            return;
          }
          progress("매매 데이터 준비 완료 · 자동매매를 켜면 다시 확인 후 시작합니다." + entryHoldSummary(ready.entryHolds, ready.actionGapHolds), "READY");
          return;
        } catch (error) {
          if (!(error instanceof TradingDataRequired)) throw error;
          need = error.need;
          cause = error.message;
          progress(cause);
        }
      }
      throw new Error("매매 데이터 준비 단계가 한도를 초과했습니다. 남은 결손을 확인한 뒤 다시 시도하세요.");
    }).catch((error: unknown) => {
      if (!current()) return;
      const message = `매매 데이터 준비 실패: ${error instanceof Error ? error.message : "수집 오류"}`;
      progress(message, "FAILED");
    }).finally(() => {
      this.preparing = null;
      if (!this.activation && this.preparation?.deploymentId === before.id && this.preparation.revision === revision && this.preparation.state.status === "RUNNING") {
        this.preparation = { ...preparation, state: { status: "FAILED", message: "실행기 또는 매매 상태가 변경되어 준비를 중단했습니다. 다시 확인·복구해 주세요." } };
      }
    });
    return this.snapshot();
  }
  snapshot(): TradingSnapshot {
    const control=this.control(); const row=this.current();
    const minute = minuteSetup(row);
    const account=control.snapshotJson?JSON.parse(control.snapshotJson) as AccountSnapshot:null;
    const portfolio=row?this.portfolio(row):{};
    const positions=(account?.holdings??[]).map(h=>({...h,returnPercent:h.quantity*h.averagePrice>0?h.unrealizedPnl/(h.quantity*h.averagePrice)*100:null,deploymentId:portfolio[h.symbol]?.quantity===h.quantity?row!.id:null}));
    const marketValue=positions.reduce((n,p)=>n+p.marketValue,0);
    const unrealizedPnl=positions.reduce((n,p)=>n+p.unrealizedPnl,0);
    const cost=marketValue-unrealizedPnl;
    let performance:TradingSnapshot["performance"]=null;
    if(row&&account&&row.activatedAtMs!==null) {
      let ownPnl=0; let complete=true;
      for(const [symbol,p] of Object.entries(portfolio)) {
        const h=positions.find(h=>h.symbol===symbol);
        if(!h||h.quantity!==p.quantity){complete=false;break;}
        ownPnl+=h.marketValue-p.cost;
      }
      if(complete)performance={realizedPnl:row.realizedPnl,unrealizedPnl:ownPnl,totalPnl:row.realizedPnl+ownPnl,returnPercent:row.returnBase&&row.returnBase>0?(row.realizedPnl+ownPnl)/row.returnBase*100:null};
    }
    const blockers:string[]=[];
    if(this.deps.enabled===false)blockers.push("서버 설정에서 자동매매가 비활성화되어 있습니다.");
    if(!this.isPaper) {
      if(!this.deps.broker.configured)blockers.push("서버의 토스증권 API 자격 증명이 설정되지 않았습니다.");
      if(!control.accountId)blockers.push("토스 계좌를 연결하고 운용 계좌를 선택하세요.");
      if(control.accountId&&!account)blockers.push("계좌 잔고를 먼저 동기화하세요.");
    }
    if(control.error)blockers.push(control.error);
    if (minute && row) {
      const blocker = this.minuteBlocker();
      if (blocker) blockers.push(blocker);
    } else if (row) {
      const setup = tradingSetupSchema.parse(JSON.parse(row.setupJson));
      if (!this.artifacts().some(a => a.strategyId === setup.strategyId && (a.latest || a.artifactHash === setup.artifactHash)))
        blockers.push("등록된 전략의 실행 파일을 찾을 수 없습니다.");
    }
    if(this.pending().some(o=>o.status==="UNKNOWN"||o.status==="SENDING"))blockers.push("접수 여부가 불명확한 주문이 있습니다. 증권사 주문 내역 확인이 필요합니다.");
    return {
      toggleJob: row ? this.toggleHistory.latest(row.id) : null,
      revision:control.revision,dataPreparation:this.preparation?.deploymentId===row?.id&&this.preparation?.revision===control.revision?this.preparation.state:null,paperCapital:this.paperCapital(),
      deployment:row && minute ? { ...minute, timeframe: minute.request.timeframe, strategyId: minute.request.strategyId,
        id: row.id, name: row.name, version: row.version, status: row.status, activity: row.activity, createdAtMs: row.createdAtMs,
        updatedAtMs: row.updatedAtMs, activatedAtMs: row.activatedAtMs, lastDecisionAtMs: row.lastDecisionAtMs, lastError: row.lastError } : row ? this.deployment(row) : null,
      broker:{provider:this.isPaper?"PAPER":"TOSS",configured:this.deps.broker.configured,accounts:JSON.parse(control.accountsJson),selectedAccountId:control.accountId,lastSyncAtMs:control.syncedAtMs,error:control.error},
      account:account?{cashBuyingPower:account.cashBuyingPower,marketValue,unrealizedPnl,unrealizedReturnPercent:cost>0?unrealizedPnl/cost*100:null}:null,
      performance,positions,
      orders:this.db.select().from(tradingOrders).where(this.isPaper?eq(tradingOrders.accountId,this.paperAccountId):undefined).orderBy(desc(tradingOrders.createdAtMs)).limit(100).all().map(o=>({...JSON.parse(o.payloadJson),status:o.status}) as TradingOrder),
      events:this.db.select().from(tradingEvents).where(this.eventScopeCondition()).orderBy(desc(tradingEvents.id)).limit(TRADING_SNAPSHOT_EVENT_LIMIT).all().map(e=>({id:e.id,message:e.message,severity:e.severity as TradingEventSeverity,createdAtMs:e.createdAtMs})),
      eventCounts:this.eventCounts(),blockers,
    };
  }
  /** 현재 계좌 슬롯(모의투자면 PAPER 배포)에 속하는 이벤트 필터 조건 */
  private eventScopeCondition() {
    return and(
      eq(tradingEvents.accountSlot, this.slot),
      this.isPaper
        ? inArray(
            tradingEvents.deploymentId,
            this.db.select({ id: tradingDeployments.id }).from(tradingDeployments).where(eq(tradingDeployments.mode, "PAPER")),
          )
        : undefined,
    );
  }
  /** 심각도별 전체 이벤트 건수를 집계한다. */
  private eventCounts(): TradingEventCounts {
    const rows = this.db
      .select({ severity: tradingEvents.severity, count: sql<number>`count(*)` })
      .from(tradingEvents)
      .where(this.eventScopeCondition())
      .groupBy(tradingEvents.severity)
      .all();
    let info = 0;
    let warning = 0;
    let error = 0;
    for (const row of rows) {
      if (row.severity === "INFO") info = Number(row.count);
      else if (row.severity === "WARNING") warning = Number(row.count);
      else if (row.severity === "ERROR") error = Number(row.count);
    }
    return { total: info + warning + error, info, warning, error };
  }
  /** 커서(id DESC) 기반으로 이벤트를 페이지 단위 조회한다. */
  events(options?: { cursor?: number; limit?: number; severities?: readonly TradingEventSeverity[] }): TradingEventsPage {
    const limit = Math.min(Math.max(1, options?.limit ?? TRADING_EVENTS_DEFAULT_LIMIT), TRADING_EVENTS_MAX_LIMIT);
    const severities = options?.severities?.length ? [...new Set(options.severities)] : undefined;
    const rows = this.db
      .select()
      .from(tradingEvents)
      .where(and(
        this.eventScopeCondition(),
        options?.cursor !== undefined ? lt(tradingEvents.id, options.cursor) : undefined,
        severities ? inArray(tradingEvents.severity, severities) : undefined,
      ))
      .orderBy(desc(tradingEvents.id))
      .limit(limit + 1)
      .all();
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const events: TradingEvent[] = pageRows.map(e => ({
      id: e.id,
      message: e.message,
      severity: e.severity as TradingEventSeverity,
      createdAtMs: e.createdAtMs,
    }));
    const nextCursor = hasMore && events.length > 0 ? events[events.length - 1]!.id : null;
    return { events, nextCursor, hasMore, counts: this.eventCounts() };
  }
  async source(jobId:string):Promise<TradingSource> {
    const run=this.db.select().from(backtestRuns).where(eq(backtestRuns.jobId,jobId)).get();
    const job=this.db.select().from(backtestJobs).where(eq(backtestJobs.id,jobId)).get();
    if(!run||!job||job.status!=="COMPLETED")throw new TradingError("완료된 백테스트 결과를 찾을 수 없습니다.","NOT_FOUND",404);
    const request=backtestRequestSchema.parse(JSON.parse(job.requestJson));
    const artifact=this.artifacts().find(a=>a.strategyId===run.strategyId&&a.version===run.strategyVersion&&a.executionVersion===job.runnerVersion);
    if(!artifact)return {setup:null,strategyName:run.strategyId,strategyVersion:run.strategyVersion,error:"이 백테스트를 실행한 버전의 실행 파일이 보관되어 있지 않습니다. 최신 버전으로 임의 대체하지 않습니다. 사용 가능한 버전으로 백테스트한 뒤 가져오세요."};
    if(this.isPaper&&(!["kr-equity-default","zero-cost"].includes(request.execution.commissionProfileId)||!["fixed-5bps","zero-slippage"].includes(request.execution.slippageProfileId)||!getCostProfile(request.execution.commissionProfileId)||!getSlippageProfile(request.execution.slippageProfileId)))return {setup:null,strategyName:artifact.name,strategyVersion:artifact.version,error:"백테스트의 수수료 또는 슬리피지 설정을 모의투자에서 지원하지 않습니다."};
    return {strategyName:artifact.name,strategyVersion:artifact.version,error:null,setup:tradingSetupSchema.parse({...(this.isPaper?{paperCommissionProfileId:request.execution.commissionProfileId,paperSlippageProfileId:request.execution.slippageProfileId}:{}),strategyId:run.strategyId,artifactHash:artifact.artifactHash,parameters:JSON.parse(run.parameterJson),universeRule:request.universeRule,timeframe:"1d",budgetKrw:request.capital.initialCash,maxPositions:request.risk.maxPositions,maxPositionPercent:request.risk.maxPositionWeightPercent??100,dailyLossLimitPercent:3,maxOrderKrw:this.isPaper?99_000_000:Math.min(request.capital.initialCash,99_000_000),maxSlippageBps:50,randomSeed:request.randomSeed,sourceJobId:jobId})};
  }
  private async validate(input:TradingSetup) {
    const setup=tradingSetupSchema.parse(input);
    const artifact=this.artifacts().find(a=>a.strategyId===setup.strategyId&&a.artifactHash===setup.artifactHash);
    if(!artifact)throw new TradingError("선택한 전략 버전의 실행 파일이 없습니다.");
    const strategy=await this.deps.artifacts.load(setup.strategyId,setup.artifactHash);
    const parsed=strategy.parameterSchema.safeParse(setup.parameters);
    if(!parsed.success)throw new TradingError(parsed.error.issues.map(i=>i.message).join("; "),"INVALID_PARAMETERS",422);
    setup.parameters=parsed.data as Record<string,unknown>;
    const topN=setup.parameters.topN;
    if(typeof topN==="number"&&(topN>setup.maxPositions||topN>setup.universeRule.stages.at(-1)!.limit))throw new TradingError("보유 종목 수는 동시 보유 상한과 최종 유니버스 크기 이하여야 합니다.","INVALID_PARAMETERS",422);
    if(setup.maxOrderKrw>=100_000_000)throw new TradingError("건당 1억원 미만 주문만 지원합니다.","INVALID_PARAMETERS",422);
    if(strategy.requiredRebalanceGapBars&&setup.universeRule.rebalanceInterval.unit==="DAY"&&setup.universeRule.rebalanceInterval.value<strategy.requiredRebalanceGapBars+1)throw new TradingError("이 전략은 매도·매수 단계 사이에 거래일이 필요합니다. 더 긴 리밸런스 주기를 선택하세요.","INVALID_PARAMETERS",422);
    return {setup,artifact};
  }
  async validateRegistration(input: TradingSetup) {
    const {setup,artifact}=await this.validate(input);
    if(this.isPaper&&setup.sourceJobId){
      const source=await this.source(setup.sourceJobId);
      if(!source.setup||(setup.paperCommissionProfileId!==undefined&&source.setup.paperCommissionProfileId!==setup.paperCommissionProfileId)||(setup.paperSlippageProfileId!==undefined&&source.setup.paperSlippageProfileId!==setup.paperSlippageProfileId))throw new TradingError(source.error??"백테스트 체결 비용 설정이 원본과 다릅니다.","UNSUPPORTED_EXECUTION",422);
      setup.paperCommissionProfileId=source.setup.paperCommissionProfileId;
      setup.paperSlippageProfileId=source.setup.paperSlippageProfileId;
    }
    return {setup,artifact};
  }
  async register(input:TradingSetup,expectedRevision:number,actor:string,initialCashKrw?:number) {
    return this.registerValidated(await this.validateRegistration(input),expectedRevision,actor,initialCashKrw);
  }
  registerValidated({setup,artifact}: {setup:TradingSetup | IntradayTradingSetup;artifact:Pick<TradingArtifact, "name" | "version">},expectedRevision:number,actor:string,initialCashKrw?:number,id: string = randomUUID()) {
    this.change(expectedRevision,()=>{
      if(this.current())throw new TradingError("이 계좌에는 이미 전략이 등록되어 있습니다.");
      if(this.pending().length)throw new TradingError("확인이 끝나지 않은 주문이 있어 새 전략을 등록할 수 없습니다.");
      const now=this.now();
      if ("kind" in setup && !this.isPaper) throw new TradingError("분봉 전략은 모의계좌에서만 실행할 수 있습니다.");
      this.db.insert(tradingDeployments).values({id,slot:this.slot,accountSlot:this.slot,mode:this.isPaper?"PAPER":"LIVE",setupJson:JSON.stringify(setup),name:artifact.name,version:artifact.version,status:"INACTIVE",createdAtMs:now,updatedAtMs:now,activity:"비활성 · 활성화 전 주문하지 않습니다.",returnBase:"kind" in setup?setup.request.initialCash:setup.budgetKrw}).run();
      this.setInitialCash(initialCashKrw,actor);
      this.event(`전략 등록: ${artifact.name} v${artifact.version}`,actor,"INFO",id);
    });return this.snapshot();
  }
  rename(deploymentId: string, expectedRevision: number, expectedTitle: string, title: string, actor: string) {
    this.deps.database.sqlite.transaction(() => {
      const row = this.current();
      if (!this.isPaper || !row || row.id !== deploymentId || this.control().revision !== expectedRevision) {
        throw new TradingError("모의투자 상태가 변경되었습니다.", "STALE_REVISION");
      }
      const setup = minuteSetup(row) ?? tradingSetupSchema.parse(JSON.parse(row.setupJson));
      if ((setup.title ?? "") !== expectedTitle) throw new TradingError("다른 화면에서 이름을 변경했습니다.", "STALE_REVISION");
      setup.title = title || undefined;
      this.db.update(tradingDeployments).set({ setupJson: JSON.stringify(setup), updatedAtMs: this.now() }).where(eq(tradingDeployments.id, row.id)).run();
      // 활성 계좌의 표시 이름 변경은 진행 중인 주문이나 체크포인트를 무효화하지 않는다.
      if (row.status === "INACTIVE") this.db.update(tradingControl).set({ revision: expectedRevision + 1 }).where(eq(tradingControl.singleton, this.slot)).run();
      this.event("모의투자 이름 변경", actor);
    }).immediate();
    return this.snapshot();
  }
  async update(input:TradingSetup,expectedRevision:number,actor:string,initialCashKrw?:number) {
    const current=this.current();
    const previousSetup=current?this.deployment(current):null;
    const strategyChanging=previousSetup!==null&&previousSetup.strategyId!==input.strategyId;
    const inherited=this.isPaper&&previousSetup&&!strategyChanging&&input.sourceJobId===previousSetup.sourceJobId?{...input,paperCommissionProfileId:input.paperCommissionProfileId??previousSetup.paperCommissionProfileId,paperSlippageProfileId:input.paperSlippageProfileId??previousSetup.paperSlippageProfileId}:input;
    const {setup,artifact}=await this.validate(inherited);
    this.change(expectedRevision,()=>{
      const row=this.requireInactive();const previous=this.deployment(row);
      const isStrategyChange=previous.strategyId!==setup.strategyId;
      if (!isStrategyChange) {
        if(previous.sourceJobId!==setup.sourceJobId||previous.paperCommissionProfileId!==setup.paperCommissionProfileId||previous.paperSlippageProfileId!==setup.paperSlippageProfileId)throw new TradingError("백테스트 체결 비용 설정은 변경할 수 없습니다.");
        if(previous.artifactHash!==setup.artifactHash)throw new TradingError("전략 버전 변경은 별도 기능을 사용하세요.");
      } else {
        // 보유 포지션이 없을 때만 OFF 상태에서 전략 교체를 허용한다.
        const paperAccount=this.isPaper?this.db.select().from(paperTradingAccount).where(eq(paperTradingAccount.singleton,this.slot)).get():null;
        const holdingsCount=paperAccount?Object.keys(JSON.parse(paperAccount.holdingsJson??"{}")).length:0;
        const managedCount=Object.keys(this.portfolio(row)).length;
        if(holdingsCount>0||managedCount>0)throw new TradingError("보유 종목이 없을 때만 전략을 변경할 수 있습니다.","POSITION_OPEN",409);
      }
      this.setInitialCash(initialCashKrw,actor);
      const nextSetup: TradingSetup = isStrategyChange ? { ...setup, sourceJobId: null } : setup;
      this.db.update(tradingDeployments).set({setupJson:JSON.stringify(nextSetup),name:artifact.name,version:artifact.version,checkpoint:null,lastDecisionAtMs:null,lastError:null,updatedAtMs:this.now(),returnBase:row.activatedAtMs===null?nextSetup.budgetKrw:previous.budgetKrw===nextSetup.budgetKrw?row.returnBase:null,activity:"설정 변경 · 비활성 유지"}).where(eq(tradingDeployments.id,row.id)).run();
      this.event(isStrategyChange?`사용자가 모의투자 전략 변경: ${artifact.name} v${artifact.version}`:"사용자가 매매 파라미터·운용 설정 변경",actor);
    });return this.snapshot();
  }
  /** OFF 상태 분봉 모의투자의 파라미터·체결조건(보유 없을 시 전략·종목·주기, 첫 체결 전 초기자금)을 수정한다. */
  async updateIntraday(input:{expectedRevision:number;request:IntradayRequest;title?:string;initialCashKrw?:number},actor:string) {
    const parsed=intradayRunRequestSchema.safeParse(input.request);
    if(!parsed.success)throw new TradingError(parsed.error.issues[0]?.message??"현재 분봉 엔진에서 지원하지 않는 설정입니다.","UNSUPPORTED_EXECUTION",422);
    const validatedRequest=parsed.data;
    const artifact=getIntradayStrategy(validatedRequest.strategyId);
    const executionVersion=readRuntimeVersions().executionVersion;
    this.change(input.expectedRevision,()=>{
      const row=this.requireInactive();
      const previous=minuteSetup(row);
      if(!previous)throw new TradingError("분봉 모의투자 계좌에서만 분봉 설정을 수정할 수 있습니다.");
      const checkpoint=row.checkpoint?readMinuteCheckpoint(row):null;
      if(checkpoint?.state.pending)throw new TradingError("진행 중인 주문이 있어 설정을 변경할 수 없습니다.","PENDING_ORDER",409);
      const account=this.db.select().from(paperTradingAccount).where(eq(paperTradingAccount.singleton,this.slot)).get();
      const holdingsCount=Object.keys(JSON.parse(account?.holdingsJson??"{}")).length;
      const hasPosition=holdingsCount>0||(checkpoint?.state.quantity??0)>0;
      const targetChanged=previous.request.strategyId!==validatedRequest.strategyId
        ||previous.request.symbol!==validatedRequest.symbol
        ||previous.request.timeframe!==validatedRequest.timeframe;
      if(targetChanged&&hasPosition)throw new TradingError("보유 종목이 없을 때만 전략·종목·봉 주기를 변경할 수 있습니다.","POSITION_OPEN",409);
      const requestedCash=input.initialCashKrw??Math.round(validatedRequest.initialCash);
      this.setInitialCash(requestedCash,actor);
      const effectiveCash=this.paperCapital()!.initialCashKrw;
      const nextRequest: IntradayRequest={...validatedRequest,initialCash:effectiveCash};
      const nextSetup: IntradayTradingSetup={
        kind:"intraday",
        sourceRunId:targetChanged?null:previous.sourceRunId,
        executionVersion,
        request:nextRequest,
        title:input.title!==undefined?(input.title.trim()||undefined):previous.title,
      };
      // 기존 체결·주문 이력이 있으면 원장(cash, nextSignalId, 누적 손익·비용)을 보존해 decision_key 충돌을 막는다.
      const hasOrders=!!this.deps.database.sqlite.prepare("SELECT 1 FROM trading_orders WHERE deployment_id = ? LIMIT 1").get(row.id)
        ||!!this.deps.database.sqlite.prepare("SELECT 1 FROM paper_trading_orders WHERE account_slot = ? LIMIT 1").get(this.slot);
      let nextCheckpoint: string | null=row.checkpoint;
      if(checkpoint) {
        if(!hasOrders&&(targetChanged||effectiveCash!==previous.request.initialCash)) {
          nextCheckpoint=null;
        } else {
          nextCheckpoint=JSON.stringify({
            ...checkpoint,
            gapDate:undefined,
            missingBars:undefined,
            state:{
              ...checkpoint.state,
              dayBars:[],
              signalCheckpoint:undefined,
              day:"",
              finalizedDay:"",
              lastBarMs:null,
              throughMs:null,
              previousVolume:0,
              dailyEntries:0,
              lastExitAt:null,
              stopped:false,
              pending:null,
            },
          });
        }
      }
      this.db.update(tradingDeployments).set({
        setupJson:JSON.stringify(nextSetup),
        name:artifact.name,
        version:artifact.version,
        checkpoint:nextCheckpoint,
        lastDecisionAtMs:hasOrders?row.lastDecisionAtMs:null,
        lastError:null,
        updatedAtMs:this.now(),
        returnBase:row.activatedAtMs===null?effectiveCash:row.returnBase,
        activity:"설정 변경 · 비활성 유지",
      }).where(eq(tradingDeployments.id,row.id)).run();
      this.event("사용자가 분봉 모의투자 설정 변경",actor);
    });return this.snapshot();
  }
  async version(hash:string,parameters:Record<string,unknown>,expectedRevision:number,actor:string) {
    const before=this.current();if(!before)throw new TradingError("등록된 전략이 없습니다.");
    if (minuteSetup(before)) throw new TradingError("분봉 전략은 활성화 시점과 매매 중에 최신 버전으로 자동 갱신됩니다.");
    const input={...tradingSetupSchema.parse(JSON.parse(before.setupJson)),artifactHash:hash,parameters};
    const {setup,artifact}=await this.validate(input);
    this.change(expectedRevision,()=>{
      const row=this.requireInactive();if(row.id!==before.id)throw new TradingError("전략이 변경되었습니다.");
      this.db.update(tradingDeployments).set({setupJson:JSON.stringify(setup),version:artifact.version,checkpoint:null,lastDecisionAtMs:null,lastError:null,updatedAtMs:this.now(),activity:"버전 변경 · 비활성 유지"}).where(eq(tradingDeployments.id,row.id)).run();
      this.event(`전략 버전 변경: v${row.version} → v${artifact.version} · 실행 코드 ${hash.slice(0,12)}`,actor);
    });return this.snapshot();
  }
  remove(expectedRevision:number,actor:string) {
    this.change(expectedRevision,()=>{
      const row=this.requireInactive();
      const pending = this.toggleHistory.active();
      if (pending?.deploymentId === row.id) this.toggleHistory.update(pending.id, "CANCELLED", "전략을 제거하여 자동 매매 전환을 중단했습니다.");
      this.db.update(tradingDeployments).set({slot:null,updatedAtMs:this.now(),activity:"제거됨 · 보유 포지션 수동 관리"}).where(eq(tradingDeployments.id,row.id)).run();
      this.event("등록 전략 제거 · 포지션 청산 없이 이력 보관",actor,"WARNING",row.id);
    });return this.snapshot();
  }
  async selectAccount(accountId:string,expectedRevision:number,actor:string) {
    if(this.isPaper)throw new TradingError("모의투자는 계좌 연결을 사용하지 않습니다.");
    this.change(expectedRevision,()=>{
      if(this.current())throw new TradingError("운용 계좌 변경 전 등록 전략을 제거하세요.");
      if(this.pending().length)throw new TradingError("기존 주문 확인이 끝나지 않았습니다.");
      const accounts=JSON.parse(this.control().accountsJson) as {id:string}[];
      if(!accounts.some(a=>a.id===accountId))throw new TradingError("조회된 토스 계좌만 선택할 수 있습니다.");
      this.db.update(tradingControl).set({accountId,snapshotJson:null,syncedAtMs:null,error:null}).where(eq(tradingControl.singleton,this.slot)).run();
      this.event("운용 토스 계좌 변경",actor);
    });await this.refresh();return this.snapshot();
  }
  async refresh():Promise<TradingSnapshot> {
    if (minuteSetup(this.current())) return this.snapshot();
    if(!this.deps.broker.configured)throw new TradingError("토스증권 API 자격 증명이 설정되지 않았습니다.","BROKER_NOT_CONFIGURED",503);
    if(!this.refreshing)this.refreshing=this.withPaperLedger(()=>this.sync()).finally(()=>{this.refreshing=null;});
    await this.refreshing;return this.snapshot();
  }
  private withPaperLedger<T>(operation:()=>Promise<T>):Promise<T> {
    if(!this.isPaper)return operation();
    // 체결과 잔고 대조 사이에 다른 조회가 끼어들어 정상 수량을 불일치로 판단하지 않는다.
    const running=this.brokerOperation.then(operation);
    this.brokerOperation=running.catch(()=>{});
    return running;
  }
  async quote(symbol:string):Promise<TradingQuote> {
    try {
      const quote=(await this.deps.broker.quotes([symbol])).find(q=>q.symbol===symbol);
      if(quote&&Number.isFinite(quote.price)&&quote.price>0&&quote.timestampMs!==null&&Number.isFinite(quote.timestampMs)&&quote.timestampMs<=this.now()+QUOTE_MAX_FUTURE_MS){
        return { symbol: quote.symbol, price: quote.price, timestampMs: quote.timestampMs };
      }
      if(this.deps.broker.orderbook){
        const resolved = await resolveFreshQuotes(this.deps.broker, [symbol], () => this.now());
        const fallback = resolved.quotes.get(symbol);
        if (fallback) return { symbol: fallback.symbol, price: fallback.price, timestampMs: fallback.timestampMs };
      }
      throw new Error("유효한 시세를 받지 못했습니다.");
    } catch {
      throw new TradingError("현재 시세를 조회할 수 없습니다. 시세 제공 상태를 확인하세요.","QUOTE_UNAVAILABLE",503);
    }
  }
  private async sync() {
    const { accountId: selected, executorToken } = this.control();
    try {
      const accounts=await this.deps.broker.accounts();
      this.db.update(tradingControl).set({accountsJson:JSON.stringify(accounts)}).where(eq(tradingControl.singleton,this.slot)).run();
      if(!selected){this.db.update(tradingControl).set({error:null}).where(eq(tradingControl.singleton,this.slot)).run();return;}
      if(!accounts.some(a=>a.id===selected))throw new TradingError("선택한 토스 계좌에 접근할 수 없습니다.");
      if(this.isPaper){await this.syncPaper(selected);return;}
      // 누적 체결을 먼저 반영한 뒤 잔고를 읽어 부분 체결을 수동 매매로 오인하지 않는다.
      await this.reconcileOrders(selected);
      const observedAt=this.now();
      const holdings=await this.deps.broker.holdings(selected);
      const cashBuyingPower=await this.deps.broker.buyingPower(selected);
      if(this.control().accountId!==selected)return;
      this.db.update(tradingControl).set({snapshotJson:JSON.stringify({holdings,cashBuyingPower}),syncedAtMs:observedAt,error:null}).where(eq(tradingControl.singleton,this.slot)).run();
      const row=this.current();
      if(row){for(const [symbol,p] of Object.entries(this.portfolio(row))){if((holdings.find(h=>h.symbol===symbol)?.quantity??0)!==p.quantity)throw new TradingError(`보유 수량 불일치: ${symbol}. 외부 주문·자본변동과 미확인 체결을 확인하세요.`);}}
    }catch(error){
      if(this.stopping)throw error;
      const message=error instanceof Error?error.message:"토스 계좌 동기화 실패";
      this.deps.database.sqlite.transaction(() => {
        // 이전 실행기의 지연된 응답으로 인계가 끝난 모의계좌를 중지하지 않는다.
        const owner = this.control().executorToken;
        if (this.isPaper && (owner !== executorToken || (owner !== null && owner !== this.token))) return;
        this.db.update(tradingControl).set({ error: message }).where(eq(tradingControl.singleton, this.slot)).run();
        if (this.current()?.status === "ACTIVE") this.fail(message);
      }).immediate();
      throw new TradingError(message,"BROKER_SYNC_FAILED",503);
    }
  }
  private async syncPaper(accountId:string) {
    for(let attempt=0;attempt<3;attempt++) {
      let observed:BrokerHolding[];
      try { observed=await this.deps.broker.holdings(accountId); }
      catch(error) {
        if(error instanceof BrokerHoldingsChangedError) continue;
        throw error;
      }
      const observedAt=this.now();
      const complete=this.deps.database.sqlite.transaction(()=>{
        if(this.control().accountId!==accountId)return true;
        const ledger=this.deps.database.sqlite.prepare("SELECT cash, holdings_json FROM paper_trading_account WHERE singleton = ?").get(this.slot) as {cash:number;holdings_json:string}|undefined;
        const positions=JSON.parse(ledger?.holdings_json??"{}") as Record<string,{quantity:number;cost:number}>;
        const prices=new Map(observed.map(h=>[h.symbol,h]));
        if(Object.entries(positions).some(([symbol,p])=>p.quantity>0&&!prices.has(symbol)))return false;
        this.reconcilePaperOrders(accountId);
        const holdings=Object.entries(positions).filter(([,p])=>p.quantity>0).map(([symbol,p])=>{
          const quote=prices.get(symbol)!;const marketValue=p.quantity*quote.price;
          return {...quote,quantity:p.quantity,availableQuantity:p.quantity,averagePrice:p.cost/p.quantity,marketValue,unrealizedPnl:marketValue-p.cost};
        });
        const row=this.current();
        if(row){for(const [symbol,p] of Object.entries(this.portfolio(row))){if((holdings.find(h=>h.symbol===symbol)?.quantity??0)!==p.quantity)throw new TradingError(`보유 수량 불일치: ${symbol}. 외부 주문·자본변동과 미확인 체결을 확인하세요.`);}}
        this.db.update(tradingControl).set({snapshotJson:JSON.stringify({holdings,cashBuyingPower:ledger?.cash??PAPER_TRADING_INITIAL_CASH_KRW}),syncedAtMs:observedAt,error:null}).where(eq(tradingControl.singleton,this.slot)).run();
        return true;
      }).immediate();
      if(complete)return;
    }
  }
  private reconcilePaperOrders(accountId:string) {
    const pending=this.db.select().from(tradingOrders).where(and(eq(tradingOrders.accountId,accountId),inArray(tradingOrders.status,PENDING.filter(s=>s!=="CREATED")))).all();
    for(const row of pending) {
      const id=row.brokerOrderId??row.id;
      const saved=this.deps.database.sqlite.prepare("SELECT payload_json FROM paper_trading_orders WHERE account_slot = ? AND id = ?").get(this.slot,id) as {payload_json:string}|undefined;
      if(!saved) {
        if(!row.brokerOrderId&&(row.status==="SENDING"||row.status==="UNKNOWN"))continue;
        throw new TradingError(`모의 주문 원장을 찾을 수 없습니다: ${id}`);
      }
      if(!row.brokerOrderId)this.saveOrder(row,{brokerOrderId:id});
      this.applyOrder({...row,brokerOrderId:id},(JSON.parse(saved.payload_json) as {order:BrokerOrder}).order);
    }
  }
  requestToggle(action: TradingToggle["action"], expectedRevision: number, actor: string) {
    const admission = this.deps.database.sqlite.transaction(() => {
      if (this.stopping) throw new TradingError("서버 종료 중에는 자동 매매를 전환할 수 없습니다.");
      const row = this.current();
      if (!row) throw new TradingError("등록된 전략이 없습니다.");
      const active = this.toggleHistory.active();
      if (active?.deploymentId === row.id && active.action === action && active.ownerId === actor &&
          (active.expectedRevision === expectedRevision || this.control().revision === expectedRevision)) {
        return { job: active, existing: true };
      }
      if (this.control().revision !== expectedRevision) throw new TradingError("매매 설정이 변경되었습니다.", "STALE_REVISION");
      if (active && (action !== "deactivate" || active.action !== "activate")) throw new TradingError("계좌에서 자동 매매를 전환하고 있습니다.");
      if (action === "activate") {
        this.requireInactive();
        if (this.activation) throw new TradingError("자동 매매 활성화가 이미 진행 중입니다.");
        if (this.preparing && this.preparation?.deploymentId !== row.id) {
          throw new TradingError("이전 설정의 데이터 준비를 정리하고 있습니다. 잠시 후 다시 시도하세요.");
        }
        if (!this.acquire()) throw new TradingError("다른 실행기가 이 계좌를 처리하고 있습니다.");
      }
      if (active) {
        this.toggleHistory.update(active.id, "CANCELLED", "끄기 요청으로 활성화 준비를 중단했습니다.");
        if (action === "deactivate" && active.action === "activate" && row.status === "INACTIVE") {
          this.db.update(tradingDeployments).set({ activity: "비활성 · 활성화 준비를 취소했습니다.", lastError: null, updatedAtMs: this.now() })
            .where(eq(tradingDeployments.id, row.id)).run();
        }
      }
      const job = this.toggleHistory.create({ deploymentId: row.id, ownerId: actor, action, expectedRevision,
        title: JSON.parse(row.setupJson).title || row.name, executorToken: this.token });
      if (action === "activate" && this.preparing && this.preparation?.deploymentId === row.id && this.preparation.state.status === "RUNNING") {
        this.toggleHistory.update(job.id, "RUNNING", this.preparation.state.message);
      }
      // 중지 접수와 신규 주문 차단을 함께 커밋한다. 최종 체결 대조는 서버 실행기가 계속한다.
      if (action === "deactivate") {
        this.deactivate(expectedRevision, actor);
        this.toggleHistory.reconcile(this.current(), this.token);
      }
      return { job, existing: false };
    }).immediate();

    const { job } = admission;
    if (admission.existing || action === "deactivate") {
      return this.toggleRequests.get(job.id) ?? Promise.resolve(this.snapshot());
    }
    const result = this.activate(expectedRevision, actor, job.id).then(snapshot => {
      if (snapshot.deployment?.status !== "ACTIVE") {
        this.toggleHistory.update(job.id, "FAILED", snapshot.deployment?.lastError ?? "자동 매매를 켜지 못했습니다.");
      }
      return snapshot;
    }, (error: unknown) => {
      this.toggleHistory.update(job.id, this.stopping ? "INTERRUPTED" : "FAILED", error instanceof Error ? error.message : "자동 매매를 켜지 못했습니다.");
      throw error;
    }).finally(() => this.toggleRequests.delete(job.id));
    this.toggleRequests.set(job.id, result);
    // 비동기 응답을 선택한 호출자도 실패 사유를 작업 이력에서 확인할 수 있다.
    void result.catch(() => {});
    return result;
  }
  private assertActivationOwner(jobId?: string) {
    const control = this.control();
    if (this.stopping || control.executorToken !== this.token || (control.executorExpiresAtMs ?? 0) <= this.now()
        || (jobId && this.toggleHistory.active()?.id !== jobId)) {
      throw new TradingError("실행기 또는 활성화 요청이 변경되어 준비를 중단했습니다.");
    }
  }

  activate(expectedRevision: number, actor: string, jobId?: string): Promise<TradingSnapshot> {
    if (this.activation) return Promise.reject(new TradingError("자동 매매 활성화가 이미 진행 중입니다."));
    let before: DeploymentRow;
    try {
      before = this.requireInactive();
      if (this.control().revision !== expectedRevision) throw new TradingError("매매 설정이 변경되었습니다.", "STALE_REVISION");
      if (this.preparing && this.preparation?.deploymentId !== before.id) {
        throw new TradingError("이전 설정의 데이터 준비를 정리하고 있습니다. 잠시 후 다시 시도하세요.");
      }
      if (!this.acquire()) throw new TradingError("다른 실행기가 이 계좌를 처리하고 있습니다. 잠시 후 다시 시도하세요.");
    } catch (error) {
      return Promise.reject(error);
    }
    const run = this.runActivation(before, expectedRevision, actor, jobId).finally(() => {
      if (this.activation === run) this.activation = null;
    });
    this.activation = run;
    return run;
  }

  /** 활성화에 필요한 데이터 수집·복구와 재검증을 모두 마치고 워밍업 결과를 반환한다. */
  private async evaluateForActivation(
    before: DeploymentRow,
    deployment: TradingDeployment,
    jobId: string | undefined,
    ownsActivation: () => boolean,
    updateProgress: (message: string) => void,
    failActivation: (message: string, logEvent?: boolean) => never,
  ): Promise<{ prepared: Awaited<ReturnType<TradingDecisionEngine["evaluate"]>>; collected: boolean }> {
    const attempted = new Map<string, string | void>();
    for (let stage = 0; ; stage++) {
      try {
        const prepared = await this.deps.engine.evaluate({
          deployment,
          portfolio: this.portfolio(before),
          cashKrw: this.strategyCash(before),
          checkpoint: before.checkpoint,
          warmupOnly: true,
        });
        return { prepared, collected: attempted.size > 0 };
      } catch (error) {
        this.assertActivationOwner(jobId);
        if (!(error instanceof TradingDataRequired)) {
          failActivation(error instanceof Error ? error.message : "전략 준비에 실패했습니다.", attempted.size > 0);
        }
        if (!this.deps.prepareData) {
          failActivation(error.message, attempted.size > 0);
        }
        const key = JSON.stringify(error.need);
        if (attempted.has(key)) {
          const details = [error.message, attempted.get(key)].filter(Boolean).join(" · ");
          failActivation(`매매 데이터 준비 실패: 수집·재검증 후에도 해결되지 않았습니다. ${details}`, true);
        }
        if (stage >= 20) {
          failActivation("매매 데이터 준비 실패: 매매 데이터 준비 단계가 한도를 초과했습니다. 남은 결손을 확인한 뒤 다시 시도하세요.", true);
        }
        updateProgress(error.message);
        let diagnostics: string | void;
        try {
          diagnostics = await this.deps.prepareData(
            error.need,
            (message) => updateProgress(message),
            () => !ownsActivation(),
          );
        } catch (prepareError) {
          this.assertActivationOwner(jobId);
          const detail = prepareError instanceof Error ? prepareError.message : "수집 오류";
          failActivation(`매매 데이터 준비 실패: ${detail}`, true);
        }
        this.assertActivationOwner(jobId);
        attempted.set(key, diagnostics);
        updateProgress("매매 데이터 수집 후 전략 입력 검증 중");
      }
    }
  }

  private async runActivation(initial: DeploymentRow, expectedRevision: number, actor: string, jobId?: string): Promise<TradingSnapshot> {
    let before = initial;
    let preparedData = false;
    const ownsActivation = () => {
      const control = this.control(), current = this.current();
      return !this.stopping && control.executorToken === this.token && (control.executorExpiresAtMs ?? 0) > this.now()
        && control.revision === expectedRevision && current?.id === before.id && current.status === "INACTIVE"
        && (!jobId || this.toggleHistory.active()?.id === jobId);
    };
    const updateProgress = (message: string) => {
      this.deps.database.sqlite.transaction(() => {
        if (!ownsActivation()) return;
        this.preparation = { deploymentId: before.id, revision: expectedRevision, state: { status: "RUNNING", message } };
        this.db.update(tradingDeployments).set({ activity: message, lastError: null, updatedAtMs: this.now() }).where(eq(tradingDeployments.id, before.id)).run();
        if (jobId) this.toggleHistory.update(jobId, "RUNNING", message);
      }).immediate();
    };
    const failActivation = (message: string, logEvent = false): never => {
      this.assertActivationOwner(jobId);
      this.deps.database.sqlite.transaction(() => {
        if (!ownsActivation()) return;
        this.db.update(tradingDeployments).set({ lastError: message, activity: "비활성 · 전략 준비 확인 필요", updatedAtMs: this.now() }).where(eq(tradingDeployments.id, before.id)).run();
        this.preparation = { deploymentId: before.id, revision: expectedRevision, state: { status: "FAILED", message } };
        if (logEvent) this.event(message, "system", "ERROR", before.id);
      }).immediate();
      throw new TradingError(message, "STRATEGY_NOT_READY");
    };
    const refreshAndVerifyReady = async () => {
      try {
        await this.refresh();
        this.assertActivationOwner(jobId);
        const blockers = this.snapshot().blockers;
        if (blockers.length) throw new TradingError(blockers.join(" "));
        if (this.pending().length) throw new TradingError("기존 주문을 모두 확인한 후 활성화하세요.");
      } catch (error) {
        if (preparedData) {
          this.deps.database.sqlite.transaction(() => {
            if (!ownsActivation()) return;
            const message = error instanceof Error ? error.message : "자동 매매를 켜지 못했습니다.";
            this.db.update(tradingDeployments).set({ lastError: message, activity: "비활성 · 활성화 확인 필요", updatedAtMs: this.now() })
              .where(eq(tradingDeployments.id, before.id)).run();
          }).immediate();
        }
        throw error;
      }
    };
    try {
      if (this.preparing) {
        if (this.preparation?.deploymentId !== before.id) {
          throw new TradingError("이전 설정의 데이터 준비를 정리하고 있습니다. 잠시 후 다시 시도하세요.");
        }
        if (jobId && this.preparation.state.status === "RUNNING") {
          this.toggleHistory.update(jobId, "RUNNING", this.preparation.state.message);
        }
        preparedData = true;
        await this.preparing;
        this.assertActivationOwner(jobId);
        const current = this.requireInactive();
        if (current.id !== before.id || this.control().revision !== expectedRevision) {
          throw new TradingError("매매 설정이 변경되었습니다.", "STALE_REVISION");
        }
        before = current;
        if (this.preparation?.deploymentId === before.id && this.preparation.revision === expectedRevision && this.preparation.state.status === "FAILED") {
          throw new TradingError(this.preparation.state.message, "STRATEGY_NOT_READY");
        }
      }
      const updated = await this.upgradeStrategy(before, expectedRevision, jobId);
      if (updated !== before) {
        before = updated;
        expectedRevision++;
      }
      const minute = minuteSetup(before);
      if (minute) {
        const blockers = this.snapshot().blockers;
        if (blockers.length) throw new TradingError(blockers.join(" "));
        this.change(expectedRevision, () => {
          const row = this.requireInactive();
          if (row.id !== before.id) throw new TradingError("등록 전략이 변경되었습니다.");
          const now = this.now();
          this.assertActivationOwner(jobId);
          let checkpoint;
          try { checkpoint = startMinuteCheckpoint(row, minute, now); }
          catch (error) { throw new TradingError((error as Error).message); }
          this.db.update(tradingDeployments).set({ status: "ACTIVE", checkpoint: JSON.stringify(checkpoint), updatedAtMs: now,
            activatedAtMs: row.activatedAtMs ?? now, activity: "활성 · 다음 확정 분봉 대기", lastError: null }).where(eq(tradingDeployments.id, row.id)).run();
          this.event("분봉 모의투자 ON · 활성화 이후의 신호부터 주문", actor);
          this.retryMinuteAt = 0;
          if (jobId) this.toggleHistory.update(jobId, "COMPLETED", "자동 매매를 켰습니다.");
        });
        return this.snapshot();
      }
      await refreshAndVerifyReady();
      const deployment = this.deployment(before);
      const { prepared, collected } = await this.evaluateForActivation(before, deployment, jobId, ownsActivation, updateProgress, failActivation);
      if (collected) {
        preparedData = true;
        updateProgress("계좌 상태를 다시 확인하고 자동 매매를 켜고 있습니다.");
        await refreshAndVerifyReady();
      }
      this.change(expectedRevision, () => {
        this.assertActivationOwner(jobId);
        const row = this.requireInactive();
        if (row.id !== before.id) throw new TradingError("등록 전략이 변경되었습니다.");
        this.db.update(tradingDeployments).set({
          status: "ACTIVE",
          checkpoint: prepared.checkpoint,
          lastDecisionAtMs: prepared.barTsMs,
          activatedAtMs: row.activatedAtMs ?? this.now(),
          updatedAtMs: this.now(),
          lastError: null,
          activity: "활성 · 다음 거래일의 유효한 신호를 기다립니다." + entryHoldSummary(prepared.entryHolds, prepared.actionGapHolds),
        }).where(eq(tradingDeployments.id, row.id)).run();
        this.preparation = null;
        this.event(
          preparedData
            ? "매매 데이터 준비 완료 · 사용자가 매매 활성화 · 기존 포지션 유지, 새 판단부터 주문 허용"
            : "사용자가 매매 활성화 · 기존 포지션 유지, 새 판단부터 주문 허용",
          actor,
        );
        if (jobId) this.toggleHistory.update(jobId, "COMPLETED", "자동 매매를 켰습니다.");
      });
      return this.snapshot();
    } finally {
      if (this.preparation?.deploymentId === before.id && this.preparation.state.status === "RUNNING") {
        this.preparation = null;
      }
    }
  }
  deactivate(expectedRevision:number,actor:string) {
    this.change(expectedRevision,()=>{
      const row=this.current();if(!row)throw new TradingError("등록된 전략이 없습니다.");
      if(row.status==="INACTIVE")return;
      const minute = minuteSetup(row);
      if (minute) {
        this.cancelMinuteOrder(row, minute);
        this.db.update(tradingDeployments).set({ status: "INACTIVE",
          updatedAtMs: this.now(), activity: "모의투자 · 자동매매 OFF · 포지션 유지", lastError: null }).where(eq(tradingDeployments.id, row.id)).run();
        this.event("분봉 모의투자 OFF · 남은 미체결 수량 취소", actor);
        return;
      }
      this.quoteWait = null;
      this.db.update(tradingDeployments).set({status:"STOPPING",updatedAtMs:this.now(),activity:"중지 중 · 미체결 취소 및 최종 체결 확인",lastError:null}).where(eq(tradingDeployments.id,row.id)).run();
      for(const order of this.pending(row.id).filter(o=>o.status==="CREATED"))this.saveOrder(order,{status:"CANCELLED",error:null});
      if(this.isPaper&&!this.pending(row.id).length)this.db.update(tradingDeployments).set({status:"INACTIVE",activity:"모의투자 · 자동매매 OFF · 포지션 유지"}).where(eq(tradingDeployments.id,row.id)).run();
      this.event("사용자가 신규 주문 차단 · 미체결 취소 요청",actor,"WARNING");
    });this.kick();return this.snapshot();
  }
  async resolveOrder(orderId:string,brokerOrderId:string|null,expectedRevision:number,actor:string) {
    const row=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,orderId)).get();
    if(!row||row.status!=="UNKNOWN")throw new TradingError("수동 확인 대상 주문이 아닙니다.");
    if(this.isPaper&&row.accountId!==this.paperAccountId)throw new TradingError("선택한 모의계좌의 주문만 변경할 수 있습니다.");
    if(this.current()?.status==="ACTIVE")throw new TradingError("주문이 중지된 상태에서만 접수 여부를 확인할 수 있습니다.");
    const order=JSON.parse(row.payloadJson) as TradingOrder;
    const history=await this.deps.broker.orders(row.accountId,kstDateOf(row.createdAtMs),kstDateOf(this.now()));
    const matching=history.filter(o=>o.symbol===order.symbol&&o.side===order.side&&o.quantity===order.quantity);
    const found=brokerOrderId?history.find(o=>o.id===brokerOrderId):null;
    if(brokerOrderId&&(!found||found.symbol!==order.symbol||found.side!==order.side||found.quantity!==order.quantity||found.price!==order.price||found.orderedAtMs===undefined||Math.abs(found.orderedAtMs-row.createdAtMs)>10*60_000||(found.clientOrderId!==null&&found.clientOrderId!==row.id)))throw new TradingError("해당 주문 번호의 종목·방향·수량·가격·접수 시각이 원래 주문과 일치하지 않습니다.");
    if(!brokerOrderId&&(this.now()-row.createdAtMs<10*60_000||matching.length))throw new TradingError("10분이 지나고 일치할 수 있는 증권사 주문이 없는 경우에만 미접수로 확인할 수 있습니다. 주문이 있으면 해당 번호를 연결하세요.");
    this.change(expectedRevision,()=>{
      const current=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,row.id)).get();
      if(current?.status!=="UNKNOWN"||this.current()?.status==="ACTIVE")throw new TradingError("주문 상태가 변경되었습니다.");
      if(found){this.saveOrder(current,{brokerOrderId:found.id});this.applyOrder({...current,brokerOrderId:found.id},found);}
      else this.saveOrder(current,{status:"REJECTED",error:"사용자가 증권사 내역에서 미접수 확인"});
      this.event(`사용자가 불명확한 주문을 ${found?"증권사 주문 번호와 연결":"미접수로 확인"} · 자동 재주문 없음`,actor,"WARNING",row.deploymentId);
    });return this.snapshot();
  }
  private fail(message:string, expectedExecutor?: string) {
    let notify=false;
    this.deps.database.sqlite.transaction(()=>{
      if (expectedExecutor !== undefined && this.control().executorToken !== expectedExecutor) return;
      const row=this.current();if(!row||row.status==="INACTIVE")return;
      this.quoteWait = null;
      const stopping=row.status==="STOPPING";
      const duplicate=(row.status==="ERROR"||stopping)&&row.lastError===message;
      if(duplicate)return;
      const minute = minuteSetup(row);
      if (minute) this.cancelMinuteOrder(row, minute, "모의투자 오류로 남은 주문 수량을 취소했습니다.");
      const paperStopped=this.isPaper&&!this.pending(row.id).length;
      this.db.update(tradingDeployments).set({status:paperStopped?"INACTIVE":stopping?"STOPPING":"ERROR",lastError:message,activity:paperStopped?"모의투자 · 자동매매 OFF · 오류 확인 필요":stopping?"중지 중 · 미체결 취소·체결 확인 재시도":"주문 중지 · 오류 확인 필요",updatedAtMs:this.now()}).where(eq(tradingDeployments.id,row.id)).run();
      this.db.update(tradingControl).set({revision:sql`${tradingControl.revision}+1`}).where(eq(tradingControl.singleton,this.slot)).run();
      this.event(message,"system","ERROR");notify=true;
    }).immediate();
    if(notify)this.deps.notify?.(message,this.current()?.id);
  }
  private saveOrder(row:OrderRow,patch:Partial<TradingOrder>) {
    const fresh=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,row.id)).get()!;
    const order={...JSON.parse(fresh.payloadJson),...patch,updatedAtMs:this.now()} as TradingOrder;
    this.db.update(tradingOrders).set({payloadJson:JSON.stringify(order),status:order.status,brokerOrderId:order.brokerOrderId,updatedAtMs:this.now()}).where(eq(tradingOrders.id,row.id)).run();
  }
  private applyOrder(row:OrderRow,received:BrokerOrder) {
    this.deps.database.sqlite.transaction(()=>{
      const fresh=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,row.id)).get()!;
      const order=JSON.parse(fresh.payloadJson) as TradingOrder;
      if(received.id!==fresh.brokerOrderId||received.symbol!==order.symbol||received.side!==order.side||received.quantity!==order.quantity)throw new TradingError("증권사 주문 식별 정보가 저장된 주문과 다릅니다.");
      if(received.filledQuantity<fresh.appliedQuantity||received.filledQuantity>order.quantity)throw new TradingError("체결 누계가 이전 확인값과 일치하지 않습니다.");
      const amount=received.filledQuantity*(received.averageFillPrice??0);
      const delta=received.filledQuantity-fresh.appliedQuantity;
      const deltaAmount=amount-fresh.appliedAmount;
      const costs=received.commission+received.tax;
      if(!Number.isFinite(amount)||amount<fresh.appliedAmount||costs<0||!Number.isFinite(costs))throw new TradingError("체결 금액·비용이 올바르지 않습니다.");
      if(delta===0&&deltaAmount!==0)throw new TradingError("이미 반영한 체결 가격이 변경되었습니다. 거래내역 대조가 필요합니다.");
      const deployment=this.db.select().from(tradingDeployments).where(eq(tradingDeployments.id,row.deploymentId)).get()!;
      const portfolio=this.portfolio(deployment);let realized=deployment.realizedPnl-(costs-fresh.appliedCosts);
      if(delta>0){
        const current=portfolio[order.symbol]??{quantity:0,cost:0,enteredAtMs:this.now()};
        if(order.side==="BUY")portfolio[order.symbol]={quantity:current.quantity+delta,cost:current.cost+deltaAmount,enteredAtMs:current.enteredAtMs};
        else {if(delta>current.quantity)throw new TradingError("전략 관리 수량을 초과한 매도 체결입니다.");const cost=current.cost*delta/current.quantity;realized+=deltaAmount-cost;if(current.quantity===delta)delete portfolio[order.symbol];else portfolio[order.symbol]={...current,quantity:current.quantity-delta,cost:current.cost-cost};}
      }
      this.db.update(tradingDeployments).set({portfolioJson:JSON.stringify(portfolio),realizedPnl:realized}).where(eq(tradingDeployments.id,deployment.id)).run();
      this.saveOrder(fresh,{status:received.status,filledQuantity:received.filledQuantity,averageFillPrice:received.averageFillPrice,error:received.error??null});
      this.db.update(tradingOrders).set({appliedQuantity:received.filledQuantity,appliedAmount:amount,appliedCosts:costs}).where(eq(tradingOrders.id,row.id)).run();
      if(delta>0)this.event(`${order.symbol} ${order.side==="BUY"?"매수":"매도"} ${delta}주 체결`,"system","INFO",row.deploymentId);
    }).immediate();
  }
  private async reconcileOrders(accountId:string) {
    if(this.isPaper){this.deps.database.sqlite.transaction(()=>this.reconcilePaperOrders(accountId)).immediate();return;}
    const pending=this.db.select().from(tradingOrders).where(and(eq(tradingOrders.accountId,accountId),inArray(tradingOrders.status,PENDING.filter(s=>s!=="CREATED")))).all();
    const failures:string[]=[];
    for(const row of pending){
      if(!row.brokerOrderId){failures.push(`주문 ${row.id}의 접수 여부를 확인할 수 없습니다. 자동 재주문하지 않습니다. 증권사 주문 번호 확인이 필요합니다.`);continue;}
      try {
        try {this.applyOrder(row,await this.deps.broker.order(accountId,row.brokerOrderId));}
        catch(error){
          // 부분 체결의 종료 여부가 상세 응답만으로 불명확하면 OPEN/CLOSED 목록으로 확인한다.
          const date=kstDateOf(row.createdAtMs);const list=await this.deps.broker.orders(accountId,date,kstDateOf(this.now()));
          const found=list.find(o=>o.id===row.brokerOrderId);if(!found)throw error;this.applyOrder(row,found);
        }
      }
      catch(error){
        failures.push(error instanceof Error?error.message:"체결 내역 확인 실패");
      }
    }
    // 체결 이후 정산되는 비용도 최근 7일의 종료 주문과 주기적으로 대조한다.
    if(this.now()-this.terminalSyncAt>=300_000){
      const recent=this.db.select().from(tradingOrders).where(and(eq(tradingOrders.accountId,accountId),inArray(tradingOrders.status,["FILLED","CANCELLED"]),sql`${tradingOrders.createdAtMs} >= ${this.now()-7*86400_000}`,sql`${tradingOrders.appliedQuantity} > 0`)).all();
      try{
        if(recent.length){
          const history=await this.deps.broker.orders(accountId,kstDateOf(Math.min(...recent.map(o=>o.createdAtMs))),kstDateOf(this.now()));
          for(const row of recent){const found=history.find(o=>o.id===row.brokerOrderId);if(!found)throw new TradingError("종료 주문의 정산 내역을 찾을 수 없습니다.");this.applyOrder(row,found);}
        }
        this.terminalSyncAt=this.now();
      }catch(error){failures.push(error instanceof Error?error.message:"종료 주문 정산 확인 실패");}
    }
    if(failures.length)throw new TradingError([...new Set(failures)].join(" "));
  }
  private acquire() {
    return this.deps.database.sqlite.transaction(()=>{
      const now=this.now();const before=this.control();
      if(before.executorToken!==this.token)this.acquired=false;
      if(before.executorToken!==this.token&&before.executorExpiresAtMs!==null&&before.executorExpiresAtMs>=now)return false;
      this.db.update(tradingControl).set({executorToken:this.token,executorExpiresAtMs:now+LEASE_MS}).where(eq(tradingControl.singleton,this.slot)).run();
      if(!this.acquired){
        this.acquired=true;
        for(const order of this.pending().filter(o=>o.status==="SENDING")) {
          // 모의 체결과 주문은 로컬 원장에 원자적으로 기록되어 재시작 후에도 확정할 수 있다.
          if(this.isPaper) {
            const saved=this.deps.database.sqlite.prepare("SELECT 1 FROM paper_trading_orders WHERE account_slot = ? AND id = ?").get(this.slot,order.id);
            this.saveOrder(order,saved?{brokerOrderId:order.id,status:"OPEN",error:null}:{status:"REJECTED",error:"모의 주문 전송 전 실행기 중단"});
          } else this.saveOrder(order,{status:"UNKNOWN",error:"이전 실행기 중단으로 접수 여부 확인 필요"});
        }
        const row = this.current();
        this.toggleHistory.reconcile(row, this.token);
        if (row?.status === "ACTIVE" && !minuteSetup(row)) {
          if (this.isPaper) {
            // 저장된 판단은 다시 주문하지 않는다. 전송 전 의도를 닫고 첫 판단 전에 잔고와 체결을 대조한다.
            for (const order of this.pending(row.id).filter(order => order.status === "CREATED")) {
              this.saveOrder(order, { status: "CANCELLED", error: "전송 전 실행기 중단" });
            }
            this.db.update(tradingControl).set({ syncedAtMs: null }).where(eq(tradingControl.singleton, this.slot)).run();
          } else {
            this.fail("실행기가 재시작되었습니다. 잔고·주문을 확인한 후 직접 다시 활성화하세요.");
          }
        }
      }return true;
    }).immediate();
  }
  private assertSend(id:string,revision:number) {
    const control=this.control();const row=this.current();
    if(this.stopping||this.deps.enabled===false||control.executorToken!==this.token||!control.executorExpiresAtMs||control.executorExpiresAtMs<=this.now()||control.revision!==revision||row?.id!==id||row.status!=="ACTIVE"||!this.deps.engine.canTrade(this.now()))throw new TradingError("주문 허용 상태가 변경되어 전송을 차단했습니다.","ORDER_GATE_CLOSED");
    this.db.update(tradingControl).set({executorExpiresAtMs:this.now()+LEASE_MS}).where(and(eq(tradingControl.singleton,this.slot),eq(tradingControl.executorToken,this.token))).run();
  }
  private cancelMinuteOrder(row: DeploymentRow, setup: IntradayTradingSetup, reason?: string) {
    const checkpoint = readMinuteCheckpoint(row);
    if (!checkpoint.state.pending) return;
    const cancelled = cancelIntradayPending(checkpoint.state, this.now(), reason);
    recordMinuteOrders(this.db, this.slot, row, setup, [], [], cancelled.orderEvents, []);
    this.db.update(tradingDeployments).set({ checkpoint: JSON.stringify({ ...checkpoint, state: cancelled.state }) }).where(eq(tradingDeployments.id, row.id)).run();
  }

  private minuteBlocker() {
    return !this.isPaper || !this.deps.intraday?.paperDataConfigured ? "확정 분봉을 수집할 토스 시세 연결이 필요합니다." : null;
  }

  private async upgradeStrategy(row: DeploymentRow, revision: number, jobId?: string, daily?: TradingDeployment): Promise<DeploymentRow> {
    const minute = minuteSetup(row);
    const deployment = minute ? null : daily ?? this.deployment(row);
    const minuteVersion = minute && INTRADAY_STRATEGIES.find(strategy => strategy.id === minute.request.strategyId)?.version;
    const target = minute ? readRuntimeVersions().executionVersion : deployment?.latestArtifactHash;
    if (!target || (minute ? minute.executionVersion === target && row.version === minuteVersion : deployment?.artifactHash === target)) return row;
    const active = row.status === "ACTIVE";
    if (active && this.versionRetry?.target === target && this.versionRetry.revision === revision && this.versionRetry.after > this.now())
      throw new TradingError("전략 업데이트 재시도 대기 중", "STRATEGY_UPDATE_PENDING");

    const ownsUpdate = () => {
      const control = this.control(), current = this.current();
      return !this.stopping && control.executorToken === this.token && (control.executorExpiresAtMs ?? 0) > this.now()
        && control.revision === revision && current?.id === row.id && current.status === row.status
        && current.checkpoint === row.checkpoint && (!jobId || this.toggleHistory.active()?.id === jobId);
    };
    try {
      let setup: TradingSetup | IntradayTradingSetup;
      let version: string;
      let checkpoint = row.checkpoint;
      let lastDecisionAtMs = row.lastDecisionAtMs;
      if (minute) {
        if (isLegacyIntradayStrategyId(minute.request.strategyId)) {
          if (active) {
            this.fail(LEGACY_INTRADAY_PAPER_BLOCK_MESSAGE);
          }
          throw new TradingError(LEGACY_INTRADAY_PAPER_BLOCK_MESSAGE);
        }
        if (!minuteVersion) throw new TradingError("현재 버전에서 등록 전략을 찾을 수 없습니다.");
        if (active || checkpoint !== null) checkpoint = upgradeMinuteCheckpoint(row);
        setup = { ...minute, executionVersion: target, request: intradayRunRequestSchema.parse(minute.request) };
        version = minuteVersion;
      } else if (deployment) {
        const validated = await this.validate({ ...tradingSetupSchema.parse(JSON.parse(row.setupJson)), artifactHash: target });
        setup = validated.setup;
        version = validated.artifact.version;
        checkpoint = null;
        if (active) {
          if (!row.checkpoint || lastDecisionAtMs === null) throw new TradingError("활성 일봉 계좌의 체크포인트와 마지막 판단 봉이 필요합니다.");
          // 마지막 판단 봉까지 새 코드로 재생하고 원장에 남은 청산 목표만 승계한다.
          const input = { deployment: { ...deployment, ...setup, version }, portfolio: this.portfolio(row),
            cashKrw: this.strategyCash(row), checkpoint: null, warmupOnly: true, throughBarMs: lastDecisionAtMs,
            previousArtifact: { hash: deployment.artifactHash, checkpoint: row.checkpoint } };
          this.leaseExtensionRevision = revision;
          const prepared = await this.warmDailyUpgrade(input, ownsUpdate);
          if (prepared.barTsMs !== lastDecisionAtMs)
            throw new TradingError("마지막 판단 봉과 새 버전의 준비 시점이 다릅니다.");
          checkpoint = prepared.checkpoint;
          lastDecisionAtMs = prepared.barTsMs;
        }
      } else throw new TradingError("업데이트할 전략을 찾을 수 없습니다.");

      return this.deps.database.sqlite.transaction(() => {
        if (!ownsUpdate()) throw new TradingError("업데이트 중 매매 상태가 변경되었습니다.", "ORDER_GATE_CLOSED");
        const message = `전략 버전 자동 업데이트: v${row.version} → v${version} · 실행 코드 ${target.slice(0, 12)}`;
        const updated = this.db.update(tradingDeployments).set({ setupJson: JSON.stringify(setup), version, checkpoint, lastDecisionAtMs,
          updatedAtMs: this.now(), lastError: null, activity: message }).where(eq(tradingDeployments.id, row.id)).returning().get();
        this.db.update(tradingControl).set({ revision: revision + 1 }).where(eq(tradingControl.singleton, this.slot)).run();
        this.event(message, "system", "INFO", row.id);
        this.versionRetry = null;
        return updated;
      }).immediate();
    } catch (error) {
      if (!ownsUpdate()) throw new TradingError("업데이트 중 매매 상태가 변경되었습니다.", "ORDER_GATE_CLOSED");
      if (!active) throw error;
      const message = `전략 버전 자동 업데이트 대기: ${error instanceof Error ? error.message : "새 버전을 준비하지 못했습니다."}`;
      this.deps.database.sqlite.transaction(() => {
        if (!ownsUpdate()) return;
        this.versionRetry = { target, revision, after: this.now() + 60_000 };
        if (this.current()?.lastError === message) return;
        this.db.update(tradingDeployments).set({ activity: "전략 업데이트 재시도 대기", lastError: message, updatedAtMs: this.now() })
          .where(eq(tradingDeployments.id, row.id)).run();
        this.event(message, "system", "WARNING", row.id);
      }).immediate();
      throw new TradingError(message, "STRATEGY_UPDATE_PENDING");
    } finally {
      if (this.leaseExtensionRevision === revision) this.leaseExtensionRevision = null;
    }
  }

  private async warmDailyUpgrade(input: Parameters<TradingDecisionEngine["evaluate"]>[0], ownsUpdate: () => boolean) {
    try {
      return await this.deps.engine.evaluate(input);
    } catch (error) {
      if (!(error instanceof TradingDataRequired) || !this.isPaper || !this.deps.prepareData || !ownsUpdate()) throw error;
      await this.deps.prepareData(error.need, () => {}, () => !ownsUpdate());
      if (!ownsUpdate()) throw new TradingError("업데이트 중 매매 상태가 변경되었습니다.", "ORDER_GATE_CLOSED");
      return this.deps.engine.evaluate(input);
    }
  }

  private async tradeMinute(row: DeploymentRow, setup: IntradayTradingSetup) {
    const revision = this.control().revision;
    const gateOpen = () => {
      const control = this.control(), current = this.current();
      return !this.stopping && control.executorToken === this.token && (control.executorExpiresAtMs ?? 0) > this.now()
        && control.revision === revision && current?.id === row.id && current.status === "ACTIVE" && current.checkpoint === row.checkpoint;
    };
    if (isLegacyIntradayStrategyId(setup.request.strategyId)) {
      this.fail(LEGACY_INTRADAY_PAPER_BLOCK_MESSAGE);
      return;
    }
    const blocker = this.minuteBlocker();
    if (this.deps.enabled === false || blocker) throw new TradingError(blocker ?? "서버 설정에서 자동매매가 비활성화되었습니다.");
    let checkpoint = readMinuteCheckpoint(row);
    const source = this.deps.intraday!;
    // 최초 활성화 시 저장된 직전 35일 + 당일 09:00~현재 직전 1분봉으로 일별 프로파일과 당일 장중 상태를 워밍업 복원한다.
    let warmed = false;
    if (checkpoint.state.lastBarMs === null && source.storedPaperBars) {
      const warmupThrough = Math.floor(this.now() / MINUTE_MS) * MINUTE_MS - MINUTE_MS;
      const warmupFrom = warmupThrough - 35 * 86_400_000;
      const storedWarmup = await source.storedPaperBars(setup.request.symbol, warmupFrom, warmupThrough);
      if (!gateOpen()) return;
      if (storedWarmup.length > 0) {
        checkpoint = backfillMinuteCheckpoint(checkpoint, setup, storedWarmup, this.now());
        warmed = true;
      }
    }
    const window = nextMinuteWindow(checkpoint, this.now());
    if (!window || this.now() < this.retryMinuteAt) {
      if (warmed) {
        this.deps.database.sqlite.transaction(() => {
          if (!gateOpen()) return;
          recordMinuteBalance(this.db, this.slot, row, setup, checkpoint, this.now());
        }).immediate();
      }
      return;
    }
    try {
      const day = kstDateOf(window.from);
      const open = source.paperTradingDate?.(day) ?? true;
      const bars = open ? await source.paperBars(setup.request.symbol, window.from, window.through) : [];
      if (!gateOpen()) return;
      const settled = open ? settleMinuteWindow(window.from, window.through, bars, this.now()) : { through: Date.parse(day + "T15:20:00+09:00"), missing: 0 };
      if (settled.through < window.through) this.retryMinuteAt = this.now() + 15_000;
      if (settled.through < window.from) return;
      const output = advanceIntradaySession(setup.request, checkpoint.state, bars, { throughMs: settled.through, signalAfterMs: checkpoint.signalAfterMs });
      this.deps.database.sqlite.transaction(() => {
        if (!gateOpen()) return;
        recordMinuteOrders(this.db, this.slot, row, setup, output.orders, output.fills, output.orderEvents, bars);
        const missingBars = (checkpoint.gapDate === day ? checkpoint.missingBars ?? 0 : 0) + settled.missing;
        recordMinuteBalance(this.db, this.slot, row, setup, { ...checkpoint, state: output.state, gapDate: day, missingBars }, this.now());
        if (missingBars && settled.through === Date.parse(day + "T15:20:00+09:00")) this.event(`${day} 확정 분봉 ${missingBars}개 누락 · 해당 봉의 신호와 체결 생략`, "system", "WARNING");
        if (output.state.stopped) this.fail(output.warnings.join(" ") || "당일 청산 기한까지 체결되지 않은 수량이 있습니다.");
      }).immediate();
    } catch (error) {
      if (gateOpen()) throw error;
    }
  }
  private async finishStop(row:DeploymentRow) {
    const account=this.control().accountId;if(!account)throw new TradingError("운용 계좌가 없습니다.");
    const failures:string[]=[];
    // 한 주문이 미확인이어도 나머지 접수된 주문의 취소는 계속한다.
    try{await this.reconcileOrders(account);}catch(error){failures.push(error instanceof Error?error.message:"체결 내역 확인 실패");}
    for(const order of this.pending(row.id)){
      if(this.stopping)return;
      if(order.status==="CREATED"){this.saveOrder(order,{status:"CANCELLED"});continue;}
      if(!order.brokerOrderId){failures.push("접수 여부가 불명확한 주문이 있어 중지 완료를 확인할 수 없습니다.");continue;}
      if(order.status==="OPEN"||order.status==="PARTIAL"||order.status==="CANCEL_REQUESTED"){
        const retry=this.cancelRetry.get(order.id);
        if(retry&&retry.after>this.now())continue;
        this.saveOrder(order,{status:"CANCEL_REQUESTED"});
        const attempts=(retry?.attempts??0)+1;
        this.cancelRetry.set(order.id,{attempts,after:this.now()+Math.min(60_000,15_000*2**Math.min(attempts-1,2))});
        try{await this.deps.broker.cancel(account,order.brokerOrderId);}catch(error){if(!(error instanceof BrokerRequestError&&error.statusCode===409))failures.push(error instanceof Error?error.message:"미체결 취소 실패");}
      }
    }
    if(this.stopping)return;
    // 모의 주문의 종료는 원장으로 확정한다. 시세 장애가 OFF 전환을 막지 않는다.
    if(!this.isPaper)try{await this.refresh();}catch(error){failures.push(error instanceof Error?error.message:"최종 잔고 확인 실패");}
    if(this.stopping)return;
    const pending=this.pending(row.id);
    for(const id of this.cancelRetry.keys())if(!pending.some(order=>order.id===id))this.cancelRetry.delete(id);
    if(pending.length||failures.length){
      if(failures.length)this.fail([...new Set(failures)].join(" "));
      else this.db.update(tradingDeployments).set({lastError:null,activity:"중지 중 · 증권사의 취소·최종 체결 확인 대기 (자동 재확인)"}).where(and(eq(tradingDeployments.id,row.id),eq(tradingDeployments.status,"STOPPING"))).run();
      return;
    }
    this.deps.database.sqlite.transaction(()=>{
      const current=this.current();if(current?.id!==row.id||(current.status!=="STOPPING"&&!(this.isPaper&&current.status==="ERROR")))return;
      this.db.update(tradingDeployments).set({status:"INACTIVE",lastError:current.status==="ERROR"?current.lastError:null,updatedAtMs:this.now(),activity:"비활성 · 매수·매도·자동 손절 중지"}).where(eq(tradingDeployments.id,row.id)).run();
      this.db.update(tradingControl).set({revision:sql`${tradingControl.revision}+1`}).where(eq(tradingControl.singleton,this.slot)).run();this.event("비활성 완료 · 미체결·체결 대조 완료, 포지션 유지");
    }).immediate();
  }
  /** 주문 실행창 안의 일반 일일 미수집은 중지 없이 수집·재판단하고, 결손·실패·시간 초과만 중지한다. */
  private async evaluateForTrade(
    row: DeploymentRow,
    revision: number,
    deployment: TradingDeployment,
    portfolio: ManagedPortfolio,
  ): Promise<{ result: Awaited<ReturnType<TradingDecisionEngine["evaluate"]>>; collected: boolean } | null> {
    const ownsTrade = () => {
      const latestControl = this.control(), latestRow = this.current();
      return !this.stopping
        && latestControl.executorToken === this.token
        && (latestControl.executorExpiresAtMs ?? 0) > this.now()
        && latestControl.revision === revision
        && latestRow?.id === row.id
        && latestRow.status === "ACTIVE";
    };
    const updateActivity = (message: string) => {
      this.deps.database.sqlite.transaction(() => {
        if (!ownsTrade()) return;
        this.db.update(tradingDeployments).set({ activity: message, updatedAtMs: this.now() }).where(eq(tradingDeployments.id, row.id)).run();
      }).immediate();
    };
    const input = { deployment, portfolio, cashKrw: this.strategyCash(row), checkpoint: row.checkpoint, warmupOnly: false };
    const attempted = new Map<string, string | void>();
    const maxInlineStages = 5;
    this.leaseExtensionRevision = revision;
    try {
      for (let stage = 0; ; stage++) {
        try {
          const result = await this.deps.engine.evaluate(input);
          if (!ownsTrade()) return null;
          if (!this.deps.engine.canTrade(this.now())) {
            if (attempted.size > 0) throw new TradingError("매매 데이터 수집 중 주문 실행 시간(09:00~09:10)이 종료되었습니다.");
            return null;
          }
          if (attempted.size > 0) {
            this.deps.database.sqlite.transaction(() => {
              if (!ownsTrade()) return;
              this.event("주문 판단 중 누락 데이터 자동 수집 완료 · 판단 재개", "system", "INFO", row.id);
            }).immediate();
          }
          return { result, collected: attempted.size > 0 };
        } catch (error) {
          if (!(error instanceof TradingDataRequired)) throw error;
          if (!ownsTrade()) return null;
          const repairRequired = (error.need.repairs?.length ?? 0) > 0;
          const canCollectInline = Boolean(this.deps.prepareData) && !repairRequired;
          const needKey = JSON.stringify(error.need);
          if (!canCollectInline || attempted.has(needKey) || stage >= maxInlineStages) {
            const detail = attempted.has(needKey)
              ? `자동 수집 후에도 데이터가 준비되지 않았습니다: ${[error.message, attempted.get(needKey)].filter(Boolean).join(" · ")}`
              : stage >= maxInlineStages
                ? `매매 데이터 자동 수집 단계가 한도를 초과했습니다: ${error.message}`
                : error.message;
            const handled = this.deps.database.sqlite.transaction(() => {
              if (!ownsTrade()) return true;
              if (!this.deps.prepareData || !this.isPaper) return false;
              this.fail(detail);
              // 확인된 결손 복구는 OFF 상태에서 이어가고, 같은 미수집 반복은 재수집하지 않는다.
              if (repairRequired) this.prepareData(this.control().revision, "system", error.need);
              return true;
            }).immediate();
            if (handled) return null;
            throw new TradingError(detail);
          }
          if (!this.deps.engine.canTrade(this.now())) {
            throw new TradingError(`매매 데이터 수집 중 주문 실행 시간(09:00~09:10)이 종료되었습니다: ${error.message}`);
          }
          updateActivity(`매매 데이터 자동 수집 중 · ${error.message}`);
          let diagnostics: string | void;
          try {
            diagnostics = await this.deps.prepareData!(
              error.need,
              (message) => updateActivity(message),
              () => !ownsTrade() || !this.deps.engine.canTrade(this.now()),
            );
          } catch (prepareError) {
            if (!ownsTrade()) return null;
            if (!this.deps.engine.canTrade(this.now())) {
              throw new TradingError(`매매 데이터 수집 중 주문 실행 시간(09:00~09:10)이 종료되었습니다: ${error.message}`);
            }
            throw new TradingError(`매매 데이터 자동 수집 실패: ${prepareError instanceof Error ? prepareError.message : "수집 오류"}`);
          }
          if (!ownsTrade()) return null;
          if (!this.deps.engine.canTrade(this.now())) {
            throw new TradingError(`매매 데이터 수집 중 주문 실행 시간(09:00~09:10)이 종료되었습니다: ${error.message}`);
          }
          attempted.set(needKey, diagnostics);
          updateActivity("매매 데이터 수집 완료 · 전략 재판단 중");
        }
      }
    } finally {
      if (this.leaseExtensionRevision === revision) this.leaseExtensionRevision = null;
    }
  }

  private async trade(row:DeploymentRow) {
    if(this.now()-(this.control().syncedAtMs??0)>20_000)await this.refresh();
    const control=this.control();let current=this.current();
    if(control.executorToken!==this.token||current?.id!==row.id||current.status!=="ACTIVE")return;
    if(!control.accountId||!control.syncedAtMs||this.now()-control.syncedAtMs>SYNC_MAX_AGE_MS)throw new TradingError("계좌 잔고가 최신 상태가 아닙니다.");
    let deployment=this.deployment(current);const portfolio=this.portfolio(current);
    const perf=this.snapshot().performance;
    if(!perf)throw new TradingError("전략 보유 잔고를 확인할 수 없습니다.");
    const date=kstDateOf(this.now());const day=current.dailyBaseJson?JSON.parse(current.dailyBaseJson) as {date:string;pnl:number}:null;
    if(day?.date===date&&(perf.totalPnl-day.pnl)/deployment.budgetKrw*100<=-deployment.dailyLossLimitPercent){
      this.deactivate(control.revision,"risk-limit");
      this.event("일일 손실 한도 도달 · 미체결 주문 취소, 보유 포지션 유지","system","WARNING");
      this.deps.notify?.("일일 손실 한도에 도달해 주문을 중지하고 미체결을 취소합니다.",row.id);return;
    }
    if(day?.date!==date)this.db.update(tradingDeployments).set({dailyBaseJson:JSON.stringify({date,pnl:perf.totalPnl})}).where(eq(tradingDeployments.id,row.id)).run();
    if(this.pending().length)return;
    if (deployment.latestArtifactHash && deployment.latestArtifactHash !== deployment.artifactHash) {
      current = await this.upgradeStrategy(current, control.revision, undefined, deployment);
      control.revision++;
      deployment = this.deployment(current);
    }
    if(!this.deps.engine.canTrade(this.now())){
      if (this.quoteWait && this.quoteWait.deploymentId === row.id && this.quoteWait.revision === control.revision && this.quoteWait.date === date) {
        const summary = this.quoteWait.summary;
        this.quoteWait = null;
        throw new TradingError(`주문 실행 시간(09:00~09:10) 동안 최신 시세를 확인하지 못했습니다: ${summary}`);
      }
      this.quoteWait = null;
      return;
    }
    const currentCash = this.strategyCash(current);
    const portfolioKey = JSON.stringify(portfolio);
    const reusableWait = this.quoteWait
      && this.quoteWait.deploymentId === row.id
      && this.quoteWait.revision === control.revision
      && this.quoteWait.date === date
      && this.quoteWait.sourceCheckpoint === current.checkpoint
      && this.quoteWait.sourceCash === currentCash
      && this.quoteWait.sourcePortfolio === portfolioKey
      ? this.quoteWait
      : null;
    if (!reusableWait) this.quoteWait = null;
    const evaluated = reusableWait
      ? { result: reusableWait.result, collected: false }
      : await this.evaluateForTrade(current, control.revision, deployment, portfolio);
    if (!evaluated) return;
    const { result, collected } = evaluated;
    if (current.lastDecisionAtMs !== null && result.barTsMs <= current.lastDecisionAtMs) {
      this.quoteWait = null;
      if (collected) {
        this.deps.database.sqlite.transaction(() => {
          const latestControl = this.control(), latestRow = this.current();
          if (this.stopping || latestControl.executorToken !== this.token || latestControl.revision !== control.revision || latestRow?.id !== row.id || latestRow.status !== "ACTIVE") return;
          this.db.update(tradingDeployments).set({
            activity: "활성 · 다음 거래일의 유효한 신호를 기다립니다." + entryHoldSummary(result.entryHolds, result.actionGapHolds),
            updatedAtMs: this.now(),
          }).where(eq(tradingDeployments.id, row.id)).run();
        }).immediate();
      }
      return;
    }
    await this.refresh();
    this.assertSend(row.id,control.revision);
    const snapshot=this.snapshot();const manual=new Set(snapshot.positions.filter(p=>p.deploymentId!==row.id).map(p=>p.symbol));
    const intents=result.orders.filter(o=>!manual.has(o.symbol));
    if(intents.length>400)throw new TradingError("한 번의 판단에서 주문 상한을 초과했습니다.");
    const resolvedQuotes = intents.length
      ? await resolveFreshQuotes(this.deps.broker, intents.map(o => o.symbol), () => this.now())
      : { quotes: new Map(), unready: [] };
    this.assertSend(row.id, control.revision);
    if (resolvedQuotes.unready.length) {
      const fatal = resolvedQuotes.unready.filter(item => !item.retryable);
      if (fatal.length) {
        this.quoteWait = null;
        throw new TradingError(`시세가 올바르지 않습니다: ${summarizeUnreadyQuotes(fatal)}`);
      }
      const summary = summarizeUnreadyQuotes(resolvedQuotes.unready);
      if (!this.deps.engine.canTrade(this.now())) {
        this.quoteWait = null;
        throw new TradingError(`주문 실행 시간(09:00~09:10) 동안 최신 시세를 확인하지 못했습니다: ${summary}`);
      }
      // 개장 직후 체결 지연이나 동시호가·단일가 구간에서는 중지하지 않고 실행 창 안에서 재조회한다.
      const firstWait = reusableWait === null;
      this.quoteWait = {
        deploymentId: row.id,
        revision: control.revision,
        date,
        result,
        sourceCheckpoint: current.checkpoint,
        sourceCash: currentCash,
        sourcePortfolio: portfolioKey,
        summary,
      };
      this.deps.database.sqlite.transaction(() => {
        const latestControl = this.control(), latestRow = this.current();
        if (this.stopping || latestControl.executorToken !== this.token || latestControl.revision !== control.revision || latestRow?.id !== row.id || latestRow.status !== "ACTIVE") return;
        this.db.update(tradingDeployments).set({
          activity: `최신 시세 대기 중 · ${summary}`,
          updatedAtMs: this.now(),
        }).where(eq(tradingDeployments.id, row.id)).run();
        if (firstWait) this.event(`최신 시세 대기 중 · ${summary}`, "system", "INFO", row.id);
      }).immediate();
      return;
    }
    if (intents.length && !this.deps.engine.canTrade(this.now())) {
      this.quoteWait = null;
      throw new TradingError("시세 확인 중 주문 실행 시간(09:00~09:10)이 종료되었습니다.");
    }
    const orderbookSymbols = [...resolvedQuotes.quotes.values()].filter(q => q.source === "ORDERBOOK").map(q => q.symbol);
    this.quoteWait = null;
    if (reusableWait || orderbookSymbols.length) {
      const obNote = orderbookSymbols.length
        ? `호가 보조 ${orderbookSymbols.length}종목 (${orderbookSymbols.slice(0, 5).join(", ")}${orderbookSymbols.length > 5 ? " 외" : ""})`
        : "";
      const note = reusableWait
        ? obNote ? `최신 시세 확인 완료 · ${obNote} 포함 주문 진행` : "최신 시세 확인 완료 · 주문 진행"
        : `체결 시세 지연으로 ${obNote} 적용 · 주문 진행`;
      this.deps.database.sqlite.transaction(() => {
        const latestControl = this.control(), latestRow = this.current();
        if (this.stopping || latestControl.executorToken !== this.token || latestControl.revision !== control.revision || latestRow?.id !== row.id || latestRow.status !== "ACTIVE") return;
        this.event(note, "system", "INFO", row.id);
      }).immediate();
    }
    const strategyRow=this.current()!;
    const heldValue=snapshot.positions.filter(p=>p.deploymentId===row.id).reduce((n,p)=>n+p.marketValue,0);
    let equity=this.strategyCash(strategyRow)+heldValue;
    let cash=Math.min(snapshot.account!.cashBuyingPower,this.strategyCash(strategyRow));
    const commissionRate=this.isPaper?(getCostProfile(deployment.paperCommissionProfileId??paperTradingCostProfile.id)?.buyCommissionRate??paperTradingCostProfile.buyCommissionRate):0.01;
    const buyCostFactor=1+commissionRate;
    const planned:TradingOrder[]=[];const slots=new DailyPositionSlots(Object.keys(portfolio),deployment.maxPositions);const seen=new Set<string>();
    for(const intent of (this.isPaper?intents:[...intents].sort((a,b)=>a.side===b.side?0:a.side==="SELL"?-1:1))){
      if(seen.has(intent.symbol))throw new TradingError("같은 판단에서 한 종목의 중복 주문이 생성되었습니다.");seen.add(intent.symbol);
      if(!Number.isSafeInteger(intent.quantity)||intent.quantity<=0||!/^\d{6}$/.test(intent.symbol))throw new TradingError("전략이 유효하지 않은 주문을 생성했습니다.");
      const quote=resolvedQuotes.quotes.get(intent.symbol);
      if(!quote||!isFreshQuoteTimestamp(quote.timestampMs,this.now())||quote.price<=0)throw new TradingError(`시세가 오래되었거나 없습니다: ${intent.symbol}`);
      // 국내 보통주의 보수적 공통 호가 배수. 매수 상한·매도 하한을 벗어나지 않도록 반올림한다.
      const rawPrice=quote.price*(10_000+(intent.side==="BUY"?1:-1)*deployment.maxSlippageBps)/10_000;
      const tick=rawPrice<2_000?1:rawPrice<5_000?5:rawPrice<20_000?10:rawPrice<50_000?50:rawPrice<200_000?100:rawPrice<500_000?500:1_000;
      const price=(intent.side==="BUY"?Math.floor(rawPrice/tick):Math.ceil(rawPrice/tick))*tick;
      let quantity=Math.min(intent.quantity,Math.floor(deployment.maxOrderKrw/price));
      if(this.isPaper&&result.priorVolumes){
        const rate=getKrxExecutionRules(deployment.universeRule.markets[0]!).maxVolumeParticipationRate;
        const volume=result.priorVolumes[intent.symbol];
        if(rate!==undefined)quantity=Math.min(quantity,priorVolumeCapacity(volume??0,rate));
      }
      if(intent.side==="SELL"){
        quantity=Math.min(quantity,portfolio[intent.symbol]?.quantity??0,snapshot.positions.find(p=>p.symbol===intent.symbol)?.quantity??0);
        if(this.isPaper&&quantity>0){
          const fillPrice=paperFillPrice(deployment,"SELL",intent.symbol,quote.price,this.now(),result.venues?.[intent.symbol]);
          if(fillPrice>=price){
            const profile=getCostProfile(deployment.paperCommissionProfileId??paperTradingCostProfile.id)!;
            const gross=quantity*fillPrice;
            const proceeds=gross-gross*profile.sellCommissionRate-sellTaxAmount(profile,gross,this.now(),result.venues?.[intent.symbol]);
            cash+=proceeds;equity+=proceeds-quantity*quote.price;
          }
        }
      } else {
        if(!slots.allows(intent.symbol))continue;
        const existing=snapshot.positions.find(p=>p.symbol===intent.symbol)?.marketValue??0;
        const fillPrice=this.isPaper?paperFillPrice(deployment,"BUY",intent.symbol,quote.price,this.now(),result.venues?.[intent.symbol]):price;
        const weight=deployment.maxPositionPercent/100;
        quantity=this.isPaper ? sizeDailyBuyAtOpen({ quantity, cash, equity, heldValue:existing, basePrice:quote.price,
          fillPrice, commissionRate, weight }).quantity
          : Math.min(quantity,Math.floor(Math.max(0,equity*weight-existing)/price),Math.floor(Math.max(0,cash)/(fillPrice*buyCostFactor)));
        const outlay=buyCashWithCommission(quantity*fillPrice,commissionRate);
        cash-=outlay;
        if(this.isPaper)equity-=outlay-quantity*quote.price;
        if(quantity>0)slots.reserve(intent.symbol);
      }
      if(quantity<=0)continue;
      planned.push({id:randomUUID(),deploymentId:row.id,brokerOrderId:null,symbol:intent.symbol,side:intent.side,quantity,price,filledQuantity:0,averageFillPrice:null,status:"CREATED",reason:intent.reason??"전략 신호",error:null,createdAtMs:this.now(),updatedAtMs:this.now()});
    }
    this.deps.database.sqlite.transaction(()=>{
      this.assertSend(row.id,control.revision);
      for(const [index,order] of planned.entries())this.db.insert(tradingOrders).values({id:order.id,deploymentId:row.id,accountId:control.accountId!,decisionKey:`${result.barTsMs}:${index}`,payloadJson:JSON.stringify(order),status:order.status,createdAtMs:order.createdAtMs,updatedAtMs:order.updatedAtMs}).run();
      this.db.update(tradingDeployments).set({checkpoint:result.checkpoint,lastDecisionAtMs:result.barTsMs,activity:(planned.length ? `${planned.length}건 주문 계획 저장` : "신호 확인 완료 · 주문 없음") + entryHoldSummary(result.entryHolds, result.actionGapHolds),updatedAtMs:this.now()}).where(eq(tradingDeployments.id,row.id)).run();
    }).immediate();
    for(const order of planned){
      const stored=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,order.id)).get()!;
      let requestStarted=false;
      try{
        await this.refresh();
        const resolved = await resolveFreshQuotes(this.deps.broker, [order.symbol], () => this.now());
        const quote = resolved.quotes.get(order.symbol);
        const quoteFailure = resolved.unready[0];
        const sellable=order.side==="SELL"?await this.deps.broker.sellableQuantity?.(control.accountId!,order.symbol):undefined;
        const guard=(execution?:{price:number;quotePrice:number})=>{
          this.assertSend(row.id,control.revision);
          const currentSnapshot=this.snapshot();const observed=this.control().syncedAtMs;
          if(!observed||this.now()-observed>SYNC_MAX_AGE_MS||!currentSnapshot.account||!quote||!isFreshQuoteTimestamp(quote.timestampMs,this.now())){
            throw new TradingError(quoteFailure ? `주문 직전 잔고·시세가 최신 상태가 아닙니다 (${quoteFailure.reason}).` : "주문 직전 잔고·시세가 최신 상태가 아닙니다.");
          }
          const holding=currentSnapshot.positions.find(p=>p.symbol===order.symbol);
          if(holding&&holding.deploymentId!==row.id)throw new TradingError("수동 관리 종목은 자동 주문하지 않습니다.");
          const pendingBuys=this.pending(row.id).filter(p=>p.id!==order.id&&p.status!=="CREATED").map(p=>JSON.parse(p.payloadJson) as TradingOrder).filter(p=>p.side==="BUY");
          const pendingValue=pendingBuys.reduce((n,p)=>n+(p.quantity-p.filledQuantity)*p.price,0);
          const heldValue=currentSnapshot.positions.filter(p=>p.deploymentId===row.id).reduce((n,p)=>n+p.marketValue,0);
          const strategyCash=this.strategyCash(this.current()!);
          const equity=strategyCash+heldValue;
          const modelQuote=execution?.quotePrice??quote.price;
          const modelPrice=this.isPaper?(execution?.price??paperFillPrice(deployment,order.side,order.symbol,modelQuote,this.now(),result.venues?.[order.symbol])):order.price;
          const value=order.quantity*modelPrice;
          if(order.side==="BUY"){
            if(!holding&&currentSnapshot.positions.filter(p=>p.deploymentId===row.id).length>=deployment.maxPositions)throw new TradingError("주문 직전 보유 종목 한도가 변경되었습니다.");
            const pendingSymbolValue=pendingBuys.filter(p=>p.symbol===order.symbol).reduce((n,p)=>n+(p.quantity-p.filledQuantity)*p.price,0);
            const reservedCash=buyCashWithCommission(pendingValue,commissionRate);
            const exceedsBudget=this.isPaper ? order.quantity>sizeDailyBuyAtOpen({quantity:order.quantity,
              cash:Math.min(currentSnapshot.account.cashBuyingPower,strategyCash-reservedCash),equity,
              heldValue:(holding?.quantity??0)*modelQuote,basePrice:modelQuote,fillPrice:modelPrice,commissionRate,
              weight:deployment.maxPositionPercent/100}).quantity
              : value*buyCostFactor>currentSnapshot.account.cashBuyingPower||reservedCash+value*buyCostFactor>strategyCash||
                (holding?.marketValue??0)+pendingSymbolValue+value>equity*deployment.maxPositionPercent/100;
            if(exceedsBudget||order.price*10_000>modelQuote*(10_000+deployment.maxSlippageBps))throw new TradingError("주문 직전 매수 가능 금액·보유 한도·가격 조건이 변경되었습니다.");
          }else if(!holding||order.quantity>holding.quantity||order.quantity>(sellable??holding.availableQuantity??0)||order.price*10_000<quote.price*(10_000-deployment.maxSlippageBps))throw new TradingError("주문 직전 매도 가능 수량·가격 조건이 변경되었습니다.");
          const liveDay=this.current()?.dailyBaseJson;
          if(liveDay&&currentSnapshot.performance){const baseline=JSON.parse(liveDay) as {date:string;pnl:number};if(baseline.date===kstDateOf(this.now())&&(currentSnapshot.performance.totalPnl-baseline.pnl)/deployment.budgetKrw*100<=-deployment.dailyLossLimitPercent)throw new TradingError("일일 손실 한도에 도달했습니다.","DAILY_LOSS_LIMIT");}
        };
        await this.withPaperLedger(async()=>{
          guard();this.saveOrder(stored,{status:"SENDING"});
          try {
            const placed=await this.deps.broker.place(control.accountId!,{clientOrderId:order.id,symbol:order.symbol,side:order.side,quantity:order.quantity,price:order.price,...(this.isPaper&&result.venues?.[order.symbol]?{venue:result.venues[order.symbol]}:{})},(execution)=>{requestStarted=false;guard(execution);requestStarted=true;});
            this.deps.database.sqlite.transaction(()=>{
              const latest=this.db.select().from(tradingOrders).where(eq(tradingOrders.id,stored.id)).get()!;
              if(!["FILLED","REJECTED","CANCELLED"].includes(latest.status))this.saveOrder(latest,{brokerOrderId:placed.orderId,status:"OPEN"});
            }).immediate();
          } catch(error) {
            if(this.isPaper&&error instanceof BrokerRequestError&&!error.uncertain)this.saveOrder(stored,{status:"REJECTED",error:error.message});
            throw error;
          }
        });
        this.event(`${order.symbol} ${order.side==="BUY"?"매수":"매도"} ${order.quantity}주 주문 접수`);
      }catch(error){
        const failure=error instanceof BrokerRequestError&&error.cause instanceof TradingError?error.cause:error;
        const uncertain=requestStarted&&(error instanceof BrokerRequestError?error.uncertain:!(failure instanceof TradingError&&failure.code==="ORDER_GATE_CLOSED"));
        this.saveOrder(stored,{status:uncertain?"UNKNOWN":"REJECTED",error:failure instanceof Error?failure.message:"주문 실패"});
        // 원장 트랜잭션이 롤백된 뒤 중지 상태를 확정해야 주문 차단이 함께 롤백되지 않는다.
        if(failure instanceof TradingError&&failure.code==="DAILY_LOSS_LIMIT") {
          if(this.current()?.status==="ACTIVE")this.deactivate(this.control().revision,"risk-limit");
          throw new TradingError(failure.message,"ORDER_GATE_CLOSED");
        }
        throw failure;
      }
    }
  }
  start() { if(this.timer)return;this.timer=setInterval(()=>this.kick(),5_000);this.timer.unref();this.kick(); }
  private kick() { void this.tick(); }
  /** 테스트는 실제 주문 대신 주입된 증권사 포트로 동일한 실행 경계를 검증한다. */
  tick():Promise<void> {
    if (this.running) {
      if (!this.stopping && this.leaseExtensionRevision !== null) {
        // 자료 수집이 길어져도 현재 소유한 임대만 연장한다.
        const now = this.now();
        this.db.update(tradingControl).set({ executorExpiresAtMs: now + LEASE_MS }).where(and(
          eq(tradingControl.singleton, this.slot), eq(tradingControl.executorToken, this.token),
          eq(tradingControl.revision, this.leaseExtensionRevision),
          sql`${tradingControl.executorExpiresAtMs} > ${now} AND ${tradingControl.executorExpiresAtMs} <= ${now + LEASE_MS / 2}`,
        )).run();
      }
      return this.running;
    }
    if(this.stopping)return Promise.resolve();
    this.running=this.runTick().finally(()=>{this.running=null;});
    return this.running;
  }
  private async runTick():Promise<void> {
    if(this.stopping||!this.acquire())return;
    const row = this.current();
    const reconcilingStop = row?.status === "STOPPING" || (row?.status === "ERROR" && this.pending(row.id).length > 0);
    try{
      const minute = minuteSetup(row);
      if (minute && row) {
        if (row.status === "ACTIVE") {
          const current = await this.upgradeStrategy(row, this.control().revision);
          await this.tradeMinute(current, current === row ? minute : minuteSetup(current)!);
        }
        return;
      }
      if(reconcilingStop)await this.finishStop(row);
      else if(row?.status==="ACTIVE")await this.trade(row);
      else if(this.control().accountId&&this.now()-(this.control().syncedAtMs??0)>30_000)await this.refresh();
    } catch (error) {
      if (this.stopping || (error instanceof TradingError && ["ORDER_GATE_CLOSED", "STRATEGY_UPDATE_PENDING"].includes(error.code))) return;
      this.fail(error instanceof Error ? error.message : "매매 처리 실패", this.token);
    } finally {
      if (reconcilingStop) {
        this.deps.database.sqlite.transaction(() => {
          const lease = this.control();
          if (lease.executorToken === this.token && (lease.executorExpiresAtMs ?? 0) > this.now()) {
            this.toggleHistory.reconcile(this.current(), this.token);
          }
        }).immediate();
      }
    }
  }
  async close() {
    this.stopping=true;if(this.timer)clearInterval(this.timer);await this.running;await this.refreshing?.catch(()=>{});await this.deps.engine.close();await Promise.allSettled(this.toggleRequests.values());await this.activation?.catch(()=>{});await this.preparing;
    this.db.update(tradingControl).set({executorToken:null,executorExpiresAtMs:null}).where(and(eq(tradingControl.singleton,this.slot),eq(tradingControl.executorToken,this.token))).run();
  }
}
