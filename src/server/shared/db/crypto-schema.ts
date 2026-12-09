import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 코인 백테스트 실행 기록. 캔들 원본은 $DATA_ROOT/crypto-candles에 보관한다. */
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

/** 코인 모의투자 다중 계좌 프리셋. */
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

/** 코인 모의투자 체결 원장. */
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

/** 코인 모의투자 활동·경고·오류 이벤트 로그. */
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

/** 코인 백테스트 홀드아웃·워크포워드 기간검증 실험. */
export const cryptoValidations = sqliteTable(
  "crypto_validations",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    sourceJobId: text("source_job_id")
      .notNull()
      .references(() => cryptoRuns.id, { onDelete: "restrict" }),
    requestJson: text("request_json").notNull(),
    configJson: text("config_json").notNull(),
    planJson: text("plan_json").notNull(),
    executionVersion: text("execution_version").notNull(),
    validationVersion: text("validation_version").notNull(),
    strategyVersion: text("strategy_version").notNull(),
    datasetHash: text("dataset_hash").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    createdAtMs: integer("created_at_ms").notNull(),
    completedAtMs: integer("completed_at_ms"),
  },
  (t) => [
    index("crypto_validation_source").on(t.ownerId, t.sourceJobId),
    index("idx_crypto_validations_center").on(t.ownerId, t.status, t.completedAtMs, t.createdAtMs, t.id),
  ],
);

/** 코인 기간검증의 회차별 IS/OOS/기준전략 하위 실행. */
export const cryptoValidationTrials = sqliteTable(
  "crypto_validation_trials",
  {
    id: text("id").primaryKey(),
    validationId: text("validation_id")
      .notNull()
      .references(() => cryptoValidations.id, { onDelete: "cascade" }),
    fold: integer("fold").notNull(),
    role: text("role").notNull(),
    candidate: integer("candidate"),
    requestJson: text("request_json"),
    metricsJson: text("metrics_json"),
    runId: text("run_id")
      .unique()
      .references(() => cryptoRuns.id, { onDelete: "restrict" }),
    skipReason: text("skip_reason"),
  },
  (t) => [index("crypto_trial_parent").on(t.validationId, t.fold)],
);

/** 코인 다중 블록 분할 평가(180일×N블록) 실행 이력 및 집계 결과. */
export const cryptoBlockEvaluations = sqliteTable(
  "crypto_block_evaluations",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    strategyId: text("strategy_id").notNull(),
    market: text("market").notNull(),
    timeframe: text("timeframe").notNull(),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    blockDays: integer("block_days").notNull(),
    requestJson: text("request_json").notNull(),
    strategyVersion: text("strategy_version").notNull(),
    status: text("status").notNull(),
    completedBlocks: integer("completed_blocks").notNull().default(0),
    totalBlocks: integer("total_blocks").notNull(),
    resultJson: text("result_json"),
    error: text("error"),
    createdAtMs: integer("created_at_ms").notNull(),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (t) => [index("crypto_block_evaluations_owner_idx").on(t.ownerId, t.createdAtMs)],
);
