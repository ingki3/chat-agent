CREATE TABLE `web_images` (
	`file_id` text PRIMARY KEY NOT NULL,
	`figure` integer NOT NULL,
	`caption` text NOT NULL,
	`site` text NOT NULL,
	`page_url` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
