CREATE TABLE `crypto_benchmark_selections` (
	`user_id` text NOT NULL,
	`run_id` text NOT NULL,
	`benchmark_ids_json` text NOT NULL,
	PRIMARY KEY(`user_id`, `run_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `crypto_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `intraday_benchmark_selections` (
	`user_id` text NOT NULL,
	`run_id` text NOT NULL,
	`benchmark_ids_json` text NOT NULL,
	PRIMARY KEY(`user_id`, `run_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `intraday_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
