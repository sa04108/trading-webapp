import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 코인 단기 백테스트 실행 기록. 캔들 원본은 $DATA_ROOT/crypto-candles에 보관한다. */
export const cryptoRuns = sqliteTable(
  "crypto_runs",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    strategyId: text("strategy_id").notNull(),
    market: text("market").notNull(),
    timeframe: text("timeframe").notNull(),
    requestJson: text("request_json").notNull(),
    status: text("status").notNull(),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull(),
    strategyVersion: text("strategy_version").notNull(),
    datasetHash: text("dataset_hash"),
    resultJson: text("result_json"),
    error: text("error"),
  },
  (t) => [
    index("crypto_runs_owner_idx").on(t.ownerId, t.createdAtMs, t.id),
    index("crypto_runs_status_idx").on(t.status, t.createdAtMs),
  ],
);

/** 코인 단기 모의투자 다중 계좌 프리셋. */
export const cryptoPaperAccounts = sqliteTable(
  "crypto_paper_accounts",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    sourceRunId: text("source_run_id").references(() => cryptoRuns.id, { onDelete: "set null" }),
    strategyId: text("strategy_id").notNull(),
    strategyVersion: text("strategy_version").notNull(),
    market: text("market").notNull(),
    timeframe: text("timeframe").notNull(),
    requestJson: text("request_json").notNull(),
    initialCash: real("initial_cash").notNull(),
    cash: real("cash").notNull(),
    holdingJson: text("holding_json"),
    checkpointJson: text("checkpoint_json").notNull(),
    realizedPnl: real("realized_pnl").notNull().default(0),
    active: integer("active").notNull().default(0),
    activeFromMs: integer("active_from_ms"),
    revision: integer("revision").notNull().default(1),
    lastBarMs: integer("last_bar_ms"),
    valuedAtMs: integer("valued_at_ms"),
    warning: text("warning"),
    error: text("error"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [
    index("crypto_paper_accounts_owner_idx").on(t.ownerId, t.createdAtMs),
    index("crypto_paper_accounts_active_idx").on(t.active, t.market, t.timeframe),
  ],
);

/** 코인 단기 모의투자 체결 원장. */
export const cryptoPaperFills = sqliteTable(
  "crypto_paper_fills",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => cryptoPaperAccounts.id, { onDelete: "cascade" }),
    signalAtMs: integer("signal_at_ms").notNull(),
    filledAtMs: integer("filled_at_ms").notNull(),
    market: text("market").notNull(),
    side: text("side").notNull(),
    quantity: real("quantity").notNull(),
    price: real("price").notNull(),
    fee: real("fee").notNull(),
    reason: text("reason").notNull(),
    pnl: real("pnl"),
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [index("crypto_paper_fills_account_idx").on(t.accountId, t.filledAtMs, t.id)],
);

/** 코인 단기 모의투자 활동·경고·오류 이벤트 로그. */
export const cryptoPaperEvents = sqliteTable(
  "crypto_paper_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: text("account_id")
      .notNull()
      .references(() => cryptoPaperAccounts.id, { onDelete: "cascade" }),
    severity: text("severity").notNull(),
    message: text("message").notNull(),
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [index("crypto_paper_events_account_idx").on(t.accountId, t.createdAtMs, t.id)],
);
