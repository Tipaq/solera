ALTER TABLE `conversations` ADD `sealed_prepared_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `sealed_domains` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `sealed_prepare_command` text;