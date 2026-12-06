CREATE TABLE `crypto_paper_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`title` text NOT NULL,
	`source_run_id` text,
	`strategy_id` text NOT NULL,
	`strategy_version` text NOT NULL,
	`market` text NOT NULL,
	`timeframe` text NOT NULL,
	`request_json` text NOT NULL,
	`initial_cash` real NOT NULL,
	`cash` real NOT NULL,
	`holding_json` text,
	`checkpoint_json` text NOT NULL,
	`realized_pnl` real DEFAULT 0 NOT NULL,
	`active` integer DEFAULT 0 NOT NULL,
	`active_from_ms` integer,
	`revision` integer DEFAULT 1 NOT NULL,
	`last_bar_ms` integer,
	`valued_at_ms` integer,
	`warning` text,
	`error` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	FOREIGN KEY (`source_run_id`) REFERENCES `crypto_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `crypto_paper_accounts_owner_idx` ON `crypto_paper_accounts` (`owner_id`,`created_at_ms`);--> statement-breakpoint
CREATE INDEX `crypto_paper_accounts_active_idx` ON `crypto_paper_accounts` (`active`,`market`,`timeframe`);--> statement-breakpoint
CREATE TABLE `crypto_paper_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` text NOT NULL,
	`severity` text NOT NULL,
	`message` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `crypto_paper_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `crypto_paper_events_account_idx` ON `crypto_paper_events` (`account_id`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE TABLE `crypto_paper_fills` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`signal_at_ms` integer NOT NULL,
	`filled_at_ms` integer NOT NULL,
	`market` text NOT NULL,
	`side` text NOT NULL,
	`quantity` real NOT NULL,
	`price` real NOT NULL,
	`fee` real NOT NULL,
	`reason` text NOT NULL,
	`pnl` real,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `crypto_paper_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `crypto_paper_fills_account_idx` ON `crypto_paper_fills` (`account_id`,`filled_at_ms`,`id`);--> statement-breakpoint
CREATE TABLE `crypto_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`strategy_id` text NOT NULL,
	`market` text NOT NULL,
	`timeframe` text NOT NULL,
	`request_json` text NOT NULL,
	`status` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`strategy_version` text NOT NULL,
	`dataset_hash` text,
	`result_json` text,
	`error` text
);
--> statement-breakpoint
CREATE INDEX `crypto_runs_owner_idx` ON `crypto_runs` (`owner_id`,`created_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `crypto_runs_status_idx` ON `crypto_runs` (`status`,`created_at_ms`);