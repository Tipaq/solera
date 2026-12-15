CREATE TABLE `push_approvals` (
	`decision_id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`branch` text NOT NULL,
	`head_sha` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_push_approvals_head` ON `push_approvals` (`conversation_id`,`branch`,`head_sha`);