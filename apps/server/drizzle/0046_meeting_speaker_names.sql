CREATE TABLE `meeting_speaker_names` (
	`meeting_id` text NOT NULL,
	`speaker` integer NOT NULL,
	`name` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`meeting_id`, `speaker`),
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`conversation_id`) ON UPDATE no action ON DELETE cascade
);
