CREATE TABLE `crypto_validation_trials` (
	`id` text PRIMARY KEY NOT NULL,
	`validation_id` text NOT NULL,
	`fold` integer NOT NULL,
	`role` text NOT NULL,
	`candidate` integer,
	`request_json` text,
	`metrics_json` text,
	`run_id` text,
	`skip_reason` text,
	FOREIGN KEY (`validation_id`) REFERENCES `crypto_validations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `crypto_runs`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `crypto_validation_trials_run_id_unique` ON `crypto_validation_trials` (`run_id`);--> statement-breakpoint
CREATE INDEX `crypto_trial_parent` ON `crypto_validation_trials` (`validation_id`,`fold`);--> statement-breakpoint
CREATE TABLE `crypto_validations` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`source_job_id` text NOT NULL,
	`request_json` text NOT NULL,
	`config_json` text NOT NULL,
	`plan_json` text NOT NULL,
	`execution_version` text NOT NULL,
	`validation_version` text NOT NULL,
	`strategy_version` text NOT NULL,
	`dataset_hash` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`created_at_ms` integer NOT NULL,
	`completed_at_ms` integer,
	FOREIGN KEY (`source_job_id`) REFERENCES `crypto_runs`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `crypto_validation_source` ON `crypto_validations` (`owner_id`,`source_job_id`);--> statement-breakpoint
CREATE INDEX `idx_crypto_validations_center` ON `crypto_validations` (`owner_id`,`status`,`completed_at_ms`,`created_at_ms`,`id`);