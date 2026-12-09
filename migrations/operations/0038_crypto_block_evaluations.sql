CREATE TABLE `crypto_block_evaluations` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`strategy_id` text NOT NULL,
	`market` text NOT NULL,
	`timeframe` text NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text NOT NULL,
	`block_days` integer NOT NULL,
	`request_json` text NOT NULL,
	`strategy_version` text NOT NULL,
	`status` text NOT NULL,
	`completed_blocks` integer DEFAULT 0 NOT NULL,
	`total_blocks` integer NOT NULL,
	`result_json` text,
	`error` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `crypto_block_evaluations_owner_idx` ON `crypto_block_evaluations` (`owner_id`,`created_at_ms`);
