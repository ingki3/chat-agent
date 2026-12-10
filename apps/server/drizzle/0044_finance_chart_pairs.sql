CREATE TABLE `finance_chart_pairs` (
	`run_id` text NOT NULL,
	`table_id` text NOT NULL,
	`table_version` integer NOT NULL,
	`chart_id` text NOT NULL,
	`chart_version` integer NOT NULL,
	`inline_chart` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `table_id`),
	FOREIGN KEY (`table_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`chart_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `finance_chart_pairs_chart_idx` ON `finance_chart_pairs` (`chart_id`);