CREATE TABLE `mcp_session_tokens` (
	`secret_hash` text PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`scope` text NOT NULL,
	`attached` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_mcp_session_tokens_conversation` ON `mcp_session_tokens` (`conversation_id`);--> statement-breakpoint
CREATE TABLE `runner_host_conversations` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`host_key` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`host_key`) REFERENCES `runner_hosts`(`key`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_runner_host_conversations_host` ON `runner_host_conversations` (`host_key`);--> statement-breakpoint
CREATE TABLE `runner_hosts` (
	`key` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`acked_seq` integer DEFAULT 0 NOT NULL,
	`pid` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runner_hosts_token_hash_unique` ON `runner_hosts` (`token_hash`);