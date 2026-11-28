CREATE INDEX `idx_backtest_jobs_center` ON `backtest_jobs` (`status`,`completed_at_ms`,`created_at_ms`,`started_at_ms`,`last_progress_at_ms`,`last_received_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_preparation_jobs_center` ON `backtest_preparation_jobs` (`status`,`cancel_requested`,`completed_at_ms`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_notifications_created_id` ON `notifications` (`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_notifications_severity_created` ON `notifications` (`severity`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_notifications_unread` ON `notifications` (`read`) WHERE "notifications"."read" = 0;--> statement-breakpoint
CREATE INDEX `idx_backtest_wizard_center` ON `backtest_wizard_jobs` (`owner_id`,`status`,`finished_at_ms`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_backtest_validations_center` ON `backtest_validations` (`status`,`completed_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_trading_toggle_center` ON `trading_toggle_jobs` (`owner_id`,`status`,`finished_at_ms`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_intraday_collections_center` ON `intraday_collections` (`owner_id`,`parent_run_id`,`status`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_intraday_runs_center` ON `intraday_runs` (`owner_id`,`status`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_background_jobs_center` ON `background_job_history` (`status`,`finished_at_ms`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_backtest_refresh_center` ON `backtest_refresh_jobs` (`owner_id`,`status`,`completed_at_ms`,`updated_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_intraday_validations_center` ON `intraday_validations` (`owner_id`,`status`,`completed_at_ms`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `idx_configuration_searches_center` ON `configuration_searches` (`owner_id`,`status`,`completed_at_ms`,`created_at_ms`,`id`);