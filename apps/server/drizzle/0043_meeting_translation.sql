CREATE TABLE `meeting_translation_targets` (
	`meeting_id` text NOT NULL,
	`from_seq` integer NOT NULL,
	`from_index` integer NOT NULL,
	`target_lang` text,
	`connection_id` text,
	`credential_version` integer,
	`revoked` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`meeting_id`, `from_seq`, `from_index`),
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`conversation_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `meeting_translations` (
	`meeting_id` text NOT NULL,
	`seq` integer NOT NULL,
	`line_index` integer NOT NULL,
	`target_lang` text NOT NULL,
	`text` text,
	`source_fp` text NOT NULL,
	`ctx_seq` integer NOT NULL,
	`ctx_index` integer NOT NULL,
	`end_seq` integer NOT NULL,
	`end_index` integer NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`meeting_id`, `seq`, `line_index`),
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`conversation_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `meetings` ADD `source_lang` text DEFAULT 'ko' NOT NULL;--> statement-breakpoint
ALTER TABLE `meetings` ADD `target_lang` text;--> statement-breakpoint
ALTER TABLE `meetings` ADD `translation_pinned` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `meetings` ADD `translation_connection_id` text;--> statement-breakpoint
ALTER TABLE `meetings` ADD `translation_credential_version` integer;--> statement-breakpoint
ALTER TABLE `meetings` ADD `translation_halted` text;