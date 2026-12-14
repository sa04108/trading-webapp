import { index, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { backtestJobs } from "../../../runtime/shared/db/operations-schema.js";
import { users } from "./auth-schema.js";
import { cryptoRuns } from "./crypto-schema.js";

/** 비교 선택만 저장한다. 실행 입력과 결과 원본에는 벤치마크 시계열을 넣지 않는다. */
export const backtestBenchmarkSelections = sqliteTable("backtest_benchmark_selections", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  jobId: text("job_id").notNull().references(() => backtestJobs.id, { onDelete: "cascade" }),
  benchmarkIdsJson: text("benchmark_ids_json").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.jobId] }),
  index("idx_backtest_benchmark_selections_job").on(table.jobId),
]);

/** 코인 백테스트의 사용자별 벤치마크 비교 선택을 저장한다. */
export const cryptoBenchmarkSelections = sqliteTable("crypto_benchmark_selections", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  runId: text("run_id").notNull().references(() => cryptoRuns.id, { onDelete: "cascade" }),
  benchmarkIdsJson: text("benchmark_ids_json").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.runId] }),
  index("idx_crypto_benchmark_selections_run").on(table.runId),
]);
