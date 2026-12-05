ALTER TABLE `meetings` ADD `final_pass` text;--> statement-breakpoint
ALTER TABLE `meetings` ADD `minutes_attempt` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `notification_prefs` ADD `meeting_done` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `notification_prefs` ADD `meeting_failed` integer DEFAULT true NOT NULL;