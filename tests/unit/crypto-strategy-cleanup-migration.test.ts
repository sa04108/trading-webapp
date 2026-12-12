import Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vitest";
import { migrateDatabaseRole } from "../../src/runtime/shared/db/database-layout.js";

it("0037 마이그레이션이 폐기된 코인 전략 기록만 FK 제약 위반 없이 삭제하고 돈치안 기록은 보존한다", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(
      "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC NOT NULL)",
    );
    const allMigrations = readMigrationFiles({ migrationsFolder: "migrations/operations" });
    for (const migration of allMigrations.slice(0, 37)) {
      for (const statement of migration.sql) sqlite.exec(statement);
      sqlite
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(migration.hash, migration.folderMillis);
    }

    sqlite.exec(`
      INSERT INTO users (id, username, password_hash, created_at_ms, updated_at_ms)
      VALUES ('u1', 'tester', 'hash', 1, 1);

      INSERT INTO crypto_runs (id, owner_id, strategy_id, market, timeframe, request_json, status, created_at_ms, updated_at_ms, strategy_version)
      VALUES
        ('run-keep', 'u1', 'crypto-donchian-breakout', 'KRW-BTC', '1h', '{}', 'COMPLETED', 100, 100, 'crypto-donchian-breakout@1.0.0'),
        ('run-keep-trial', 'u1', 'crypto-donchian-breakout', 'KRW-BTC', '1h', '{}', 'COMPLETED', 101, 101, 'crypto-donchian-breakout@1.0.0'),
        ('run-vwap', 'u1', 'crypto-rolling-vwap', 'KRW-BTC', '1h', '{}', 'COMPLETED', 102, 102, 'crypto-rolling-vwap@1.0.0'),
        ('run-vwap-trial', 'u1', 'crypto-rolling-vwap', 'KRW-BTC', '1h', '{}', 'COMPLETED', 103, 103, 'crypto-rolling-vwap@1.0.0'),
        ('run-bb', 'u1', 'crypto-bollinger-rsi', 'KRW-ETH', '15m', '{}', 'COMPLETED', 104, 104, 'crypto-bollinger-rsi@1.0.0');

      INSERT INTO crypto_benchmark_selections (user_id, run_id, benchmark_ids_json)
      VALUES
        ('u1', 'run-keep', '["KRW-BTC"]'),
        ('u1', 'run-vwap', '["KRW-BTC"]');

      INSERT INTO crypto_validations (id, owner_id, source_job_id, request_json, config_json, plan_json, execution_version, validation_version, strategy_version, dataset_hash, status, created_at_ms)
      VALUES
        ('val-keep', 'u1', 'run-keep', '{}', '{}', '{}', 'e1', 'v1', 'crypto-donchian-breakout@1.0.0', 'h1', 'COMPLETED', 110),
        ('val-vwap', 'u1', 'run-vwap', '{}', '{}', '{}', 'e1', 'v1', 'crypto-rolling-vwap@1.0.0', 'h1', 'COMPLETED', 111);

      INSERT INTO crypto_validation_trials (id, validation_id, fold, role, run_id)
      VALUES
        ('trial-keep', 'val-keep', 0, 'OOS', 'run-keep-trial'),
        ('trial-vwap', 'val-vwap', 0, 'OOS', 'run-vwap-trial');

      INSERT INTO crypto_paper_accounts (id, owner_id, title, source_run_id, strategy_id, strategy_version, market, timeframe, request_json, initial_cash, cash, checkpoint_json, created_at_ms, updated_at_ms)
      VALUES
        ('acc-keep', 'u1', '돈치안 계좌', 'run-keep', 'crypto-donchian-breakout', 'crypto-donchian-breakout@1.0.0', 'KRW-BTC', '1h', '{}', 10000000, 10000000, '{}', 120, 120),
        ('acc-bb', 'u1', '볼린저 계좌', 'run-bb', 'crypto-bollinger-rsi', 'crypto-bollinger-rsi@1.0.0', 'KRW-ETH', '15m', '{}', 10000000, 10000000, '{}', 121, 121);

      INSERT INTO crypto_paper_fills (id, account_id, signal_at_ms, filled_at_ms, market, side, quantity, price, fee, reason, created_at_ms)
      VALUES
        ('fill-keep', 'acc-keep', 120, 121, 'KRW-BTC', 'BUY', 0.1, 100000000, 5000, 'DONCHIAN_BREAKOUT', 121),
        ('fill-bb', 'acc-bb', 120, 121, 'KRW-ETH', 'BUY', 1, 3000000, 1500, 'BOLLINGER_RSI_ENTRY', 121);

      INSERT INTO crypto_paper_events (account_id, severity, message, created_at_ms)
      VALUES
        ('acc-keep', 'INFO', 'keep', 120),
        ('acc-bb', 'INFO', 'retire', 121);

      INSERT INTO job_dismissals (user_id, job_id, finished_at_ms)
      VALUES
        ('u1', 'crypto-backtest:run-keep', 100),
        ('u1', 'crypto-backtest:run-vwap', 102),
        ('u1', 'crypto-validation:val-keep', 110),
        ('u1', 'crypto-validation:val-vwap', 111);
    `);

    migrateDatabaseRole(sqlite, "operations", "main");

    expect(sqlite.prepare("SELECT id FROM crypto_runs ORDER BY id").all()).toEqual([
      { id: "run-keep" },
      { id: "run-keep-trial" },
    ]);
    expect(sqlite.prepare("SELECT run_id FROM crypto_benchmark_selections ORDER BY run_id").all()).toEqual([
      { run_id: "run-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_validations ORDER BY id").all()).toEqual([
      { id: "val-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_validation_trials ORDER BY id").all()).toEqual([
      { id: "trial-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_paper_accounts ORDER BY id").all()).toEqual([
      { id: "acc-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_paper_fills ORDER BY id").all()).toEqual([
      { id: "fill-keep" },
    ]);
    expect(sqlite.prepare("SELECT account_id FROM crypto_paper_events ORDER BY id").all()).toEqual([
      { account_id: "acc-keep" },
    ]);
    expect(sqlite.prepare("SELECT job_id FROM job_dismissals ORDER BY job_id").all()).toEqual([
      { job_id: "crypto-backtest:run-keep" },
      { job_id: "crypto-validation:val-keep" },
    ]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    sqlite.close();
  }
});

it("0040 마이그레이션이 과매도 반등 전략 기록만 FK 제약 위반 없이 삭제하고 유지 전략 기록은 보존한다", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(
      "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC NOT NULL)",
    );
    const allMigrations = readMigrationFiles({ migrationsFolder: "migrations/operations" });
    for (const migration of allMigrations.slice(0, 40)) {
      for (const statement of migration.sql) sqlite.exec(statement);
      sqlite
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(migration.hash, migration.folderMillis);
    }

    sqlite.exec(`
      INSERT INTO users (id, username, password_hash, created_at_ms, updated_at_ms)
      VALUES ('u1', 'tester', 'hash', 1, 1);

      INSERT INTO crypto_runs (id, owner_id, strategy_id, market, timeframe, request_json, status, created_at_ms, updated_at_ms, strategy_version)
      VALUES
        ('run-keep', 'u1', 'crypto-donchian-breakout', 'KRW-BTC', '1h', '{}', 'COMPLETED', 100, 100, 'crypto-donchian-breakout@1.2.0'),
        ('run-keep-trial', 'u1', 'crypto-donchian-breakout', 'KRW-BTC', '1h', '{}', 'COMPLETED', 101, 101, 'crypto-donchian-breakout@1.2.0'),
        ('run-or', 'u1', 'crypto-oversold-rebound', 'KRW-BTC', '4h', '{}', 'COMPLETED', 102, 102, 'crypto-oversold-rebound@1.0.0'),
        ('run-or-trial', 'u1', 'crypto-oversold-rebound', 'KRW-BTC', '4h', '{}', 'COMPLETED', 103, 103, 'crypto-oversold-rebound@1.0.0');

      INSERT INTO crypto_benchmark_selections (user_id, run_id, benchmark_ids_json)
      VALUES
        ('u1', 'run-keep', '["KRW-BTC"]'),
        ('u1', 'run-or', '["KRW-BTC"]');

      INSERT INTO crypto_validations (id, owner_id, source_job_id, request_json, config_json, plan_json, execution_version, validation_version, strategy_version, dataset_hash, status, created_at_ms)
      VALUES
        ('val-keep', 'u1', 'run-keep', '{}', '{}', '{}', 'e1', 'v1', 'crypto-donchian-breakout@1.2.0', 'h1', 'COMPLETED', 110),
        ('val-or', 'u1', 'run-or', '{}', '{}', '{}', 'e1', 'v1', 'crypto-oversold-rebound@1.0.0', 'h1', 'COMPLETED', 111);

      INSERT INTO crypto_validation_trials (id, validation_id, fold, role, run_id)
      VALUES
        ('trial-keep', 'val-keep', 0, 'OOS', 'run-keep-trial'),
        ('trial-or', 'val-or', 0, 'OOS', 'run-or-trial');

      INSERT INTO crypto_paper_accounts (id, owner_id, title, source_run_id, strategy_id, strategy_version, market, timeframe, request_json, initial_cash, cash, checkpoint_json, created_at_ms, updated_at_ms)
      VALUES
        ('acc-keep', 'u1', '돈치안 계좌', 'run-keep', 'crypto-donchian-breakout', 'crypto-donchian-breakout@1.2.0', 'KRW-BTC', '1h', '{}', 10000000, 10000000, '{}', 120, 120),
        ('acc-or', 'u1', '과매도 계좌', 'run-or', 'crypto-oversold-rebound', 'crypto-oversold-rebound@1.0.0', 'KRW-BTC', '4h', '{}', 10000000, 10000000, '{}', 121, 121);

      INSERT INTO crypto_paper_fills (id, account_id, signal_at_ms, filled_at_ms, market, side, quantity, price, fee, reason, created_at_ms)
      VALUES
        ('fill-keep', 'acc-keep', 120, 121, 'KRW-BTC', 'BUY', 0.1, 100000000, 5000, 'DONCHIAN_BREAKOUT', 121),
        ('fill-or', 'acc-or', 120, 121, 'KRW-BTC', 'BUY', 0.1, 100000000, 5000, 'OVERSOLD_REBOUND_ENTRY', 121);

      INSERT INTO crypto_paper_events (account_id, severity, message, created_at_ms)
      VALUES
        ('acc-keep', 'INFO', 'keep', 120),
        ('acc-or', 'INFO', 'retire', 121);

      INSERT INTO job_dismissals (user_id, job_id, finished_at_ms)
      VALUES
        ('u1', 'crypto-backtest:run-keep', 100),
        ('u1', 'crypto-backtest:run-or', 102),
        ('u1', 'crypto-validation:val-keep', 110),
        ('u1', 'crypto-validation:val-or', 111);
    `);

    migrateDatabaseRole(sqlite, "operations", "main");

    expect(sqlite.prepare("SELECT id FROM crypto_runs ORDER BY id").all()).toEqual([
      { id: "run-keep" },
      { id: "run-keep-trial" },
    ]);
    expect(sqlite.prepare("SELECT run_id FROM crypto_benchmark_selections ORDER BY run_id").all()).toEqual([
      { run_id: "run-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_validations ORDER BY id").all()).toEqual([
      { id: "val-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_validation_trials ORDER BY id").all()).toEqual([
      { id: "trial-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_paper_accounts ORDER BY id").all()).toEqual([
      { id: "acc-keep" },
    ]);
    expect(sqlite.prepare("SELECT id FROM crypto_paper_fills ORDER BY id").all()).toEqual([
      { id: "fill-keep" },
    ]);
    expect(sqlite.prepare("SELECT account_id FROM crypto_paper_events ORDER BY id").all()).toEqual([
      { account_id: "acc-keep" },
    ]);
    expect(sqlite.prepare("SELECT job_id FROM job_dismissals ORDER BY job_id").all()).toEqual([
      { job_id: "crypto-backtest:run-keep" },
      { job_id: "crypto-validation:val-keep" },
    ]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    sqlite.close();
  }
});
