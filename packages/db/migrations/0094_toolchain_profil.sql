ALTER TABLE `conversations` ADD `toolchain` text DEFAULT 'machine' NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `profile` text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `engine_id` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `engine_version` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `engine_guarantees` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `toolchain` text DEFAULT 'machine' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `profile` text DEFAULT 'open' NOT NULL;--> statement-breakpoint
UPDATE `conversations` SET `toolchain` = CASE `environment_where` WHEN 'devcontainer' THEN 'devcontainer' ELSE 'machine' END, `profile` = CASE WHEN `environment_confined` THEN 'workspace' ELSE 'open' END;--> statement-breakpoint
UPDATE `projects` SET `toolchain` = CASE `environment_where` WHEN 'devcontainer' THEN 'devcontainer' ELSE 'machine' END, `profile` = CASE WHEN `environment_confined` THEN 'workspace' ELSE 'open' END;--> statement-breakpoint
ALTER TABLE `conversations` DROP COLUMN `environment_where`;--> statement-breakpoint
ALTER TABLE `conversations` DROP COLUMN `environment_confined`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `environment_where`;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `environment_confined`;
