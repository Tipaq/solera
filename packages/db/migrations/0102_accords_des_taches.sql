CREATE TABLE `scheduled_task_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`match` text,
	`granted_by` text,
	`conversation_id` text,
	`granted_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `scheduled_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`granted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_scheduled_task_grants_task` ON `scheduled_task_grants` (`task_id`);