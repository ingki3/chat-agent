CREATE TABLE `meeting_pieces` (
	`id` text PRIMARY KEY NOT NULL,
	`meeting_id` text NOT NULL,
	`seq` integer NOT NULL,
	`status` text NOT NULL,
	`sha256` text,
	`bytes` integer,
	`received_at` integer,
	`offset_ms` integer,
	`duration_ms` integer,
	`unit_start_ms` integer,
	`cut_ms` integer,
	`segments` text,
	`error_code` text,
	`open_matches` text,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`conversation_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `meeting_pieces_seq_idx` ON `meeting_pieces` (`meeting_id`,`seq`);--> statement-breakpoint
CREATE INDEX `meeting_pieces_version_idx` ON `meeting_pieces` (`meeting_id`,`version`);--> statement-breakpoint
CREATE TABLE `meetings` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`status` text NOT NULL,
	`recorder_session` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`recorded_ms` integer DEFAULT 0 NOT NULL,
	`expected_last_seq` integer,
	`finish_requested_at` integer,
	`last_piece_at` integer NOT NULL,
	`transcript_version` integer DEFAULT 0 NOT NULL,
	`live_speakers` text,
	`minutes_run_id` text,
	`minutes_artifact_id` text,
	`final_file_id` text,
	`error_code` text,
	`boot` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `meetings_open_owner_idx` ON `meetings` (`owner_id`) WHERE status IN ('recording', 'finishing');--> statement-breakpoint
CREATE INDEX `meetings_status_idx` ON `meetings` (`status`);