-- 백테스트 삭제 시 외래키 cascade 풀스캔 및 일괄 조회 비용을 줄이는 인덱스
CREATE INDEX IF NOT EXISTS `idx_backtest_benchmark_selections_job` ON `backtest_benchmark_selections` (`job_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_crypto_benchmark_selections_run` ON `crypto_benchmark_selections` (`run_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_backtest_refresh_source` ON `backtest_refresh_jobs` (`source_job_id`,`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_backtest_wizard_backtest_job` ON `backtest_wizard_jobs` (`backtest_job_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_backtest_jobs_strategy_status` ON `backtest_jobs` (`strategy_id`,`status`);
