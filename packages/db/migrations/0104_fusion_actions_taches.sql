CREATE TABLE `actions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`type` text DEFAULT 'command' NOT NULL,
	`scope` text DEFAULT 'project' NOT NULL,
	`user_id` text,
	`label` text NOT NULL,
	`description` text,
	`kind` text DEFAULT 'task' NOT NULL,
	`command` text DEFAULT '' NOT NULL,
	`subdir` text,
	`url` text,
	`approved_at` integer,
	`approved_kind` text,
	`approved_command` text,
	`approved_subdir` text,
	`approved_url` text,
	`approved_cadence` text,
	`approved_placement` text,
	`approved_pinned_branch` text,
	`approved_stop_cadence` text,
	`on_demand` integer DEFAULT true NOT NULL,
	`cadence` text,
	`schedule_enabled` integer DEFAULT false NOT NULL,
	`schedule_max_minutes` integer DEFAULT 30 NOT NULL,
	`last_scheduled_at` integer,
	`next_run_at` integer,
	`stop_cadence` text,
	`next_stop_at` integer,
	`placement` text DEFAULT 'follow' NOT NULL,
	`pinned_branch` text,
	`agent_conversation_id` text,
	`agent` text,
	`config` text,
	`prompt` text,
	`worktree_mode` text DEFAULT 'root' NOT NULL,
	`execution_mode` text DEFAULT 'fresh' NOT NULL,
	`overlap_policy` text DEFAULT 'skip' NOT NULL,
	`confined` integer,
	`reply_timeout_minutes` integer DEFAULT 15 NOT NULL,
	`check_script` text,
	`check_timeout_seconds` integer DEFAULT 120 NOT NULL,
	`check_approved_at` integer,
	`check_proposed_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `actions` (`id`, `project_id`, `type`, `label`, `description`, `kind`, `command`, `subdir`, `url`, `approved_at`, `approved_kind`, `approved_command`, `approved_subdir`, `approved_url`, `approved_cadence`, `approved_placement`, `approved_pinned_branch`, `approved_stop_cadence`, `on_demand`, `cadence`, `schedule_enabled`, `schedule_max_minutes`, `last_scheduled_at`, `next_run_at`, `stop_cadence`, `next_stop_at`, `placement`, `pinned_branch`, `agent_conversation_id`, `created_at`, `updated_at`)
SELECT `id`, `project_id`, 'command', `label`, `description`, `kind`, `command`, `subdir`, `url`, `approved_at`, `approved_kind`, `approved_command`, `approved_subdir`, `approved_url`, `approved_cadence`, `approved_placement`, `approved_pinned_branch`, `approved_stop_cadence`, `on_demand`, `cadence`, `schedule_enabled`, `schedule_max_minutes`, `last_scheduled_at`, `next_run_at`, `stop_cadence`, `next_stop_at`, `placement`, `pinned_branch`, `agent_conversation_id`, `created_at`, `updated_at`
FROM `project_actions`;
--> statement-breakpoint
INSERT INTO `actions` (`id`, `project_id`, `type`, `scope`, `user_id`, `label`, `kind`, `command`, `on_demand`, `cadence`, `schedule_enabled`, `schedule_max_minutes`, `last_scheduled_at`, `next_run_at`, `agent_conversation_id`, `agent`, `config`, `prompt`, `worktree_mode`, `execution_mode`, `overlap_policy`, `confined`, `reply_timeout_minutes`, `check_script`, `check_timeout_seconds`, `check_approved_at`, `check_proposed_by`, `created_at`, `updated_at`)
SELECT `id`, `project_id`, 'agent', `scope`, `user_id`, `name`, 'task', '', `on_demand`, `cadence`, `enabled`, `max_duration_minutes`, `last_run_at`, `next_run_at`, `created_by_conversation_id`, `agent`, `config`, `prompt`, `worktree_mode`, `execution_mode`, `overlap_policy`, `confined`, `reply_timeout_minutes`, `check_script`, `check_timeout_seconds`, `check_approved_at`, `check_proposed_by`, `created_at`, `updated_at`
FROM `scheduled_tasks`;
--> statement-breakpoint
CREATE TABLE `action_runs_new` (
	`id` text PRIMARY KEY NOT NULL,
	`action_id` text NOT NULL,
	`project_id` text NOT NULL,
	`trigger` text NOT NULL,
	`conversation_id` text,
	`terminal_id` text,
	`cwd` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`excerpt` text,
	FOREIGN KEY (`action_id`) REFERENCES `actions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `action_runs_new` SELECT `id`, `action_id`, `project_id`, `trigger`, `conversation_id`, `terminal_id`, `cwd`, `status`, `exit_code`, `started_at`, `finished_at`, `excerpt` FROM `action_runs`;
--> statement-breakpoint
CREATE TABLE `scheduled_runs_new` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`conversation_id` text,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`scheduled_for` integer NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`error` text,
	`summary` text,
	`check_exit_code` integer,
	`check_output` text,
	`check_stderr` text,
	`check_duration_ms` integer,
	FOREIGN KEY (`task_id`) REFERENCES `actions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `scheduled_runs_new` SELECT `id`, `task_id`, `conversation_id`, `trigger`, `status`, `scheduled_for`, `started_at`, `finished_at`, `error`, `summary`, `check_exit_code`, `check_output`, `check_stderr`, `check_duration_ms` FROM `scheduled_runs`;
--> statement-breakpoint
CREATE TABLE `scheduled_task_grants_new` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`match` text,
	`granted_by` text,
	`conversation_id` text,
	`granted_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `actions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`granted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `scheduled_task_grants_new` SELECT `id`, `task_id`, `tool_name`, `match`, `granted_by`, `conversation_id`, `granted_at` FROM `scheduled_task_grants`;
--> statement-breakpoint
DROP TABLE `scheduled_task_grants`;
--> statement-breakpoint
DROP TABLE `scheduled_runs`;
--> statement-breakpoint
DROP TABLE `action_runs`;
--> statement-breakpoint
DROP TABLE `scheduled_tasks`;
--> statement-breakpoint
DROP TABLE `project_actions`;
--> statement-breakpoint
ALTER TABLE `action_runs_new` RENAME TO `action_runs`;
--> statement-breakpoint
ALTER TABLE `scheduled_runs_new` RENAME TO `scheduled_runs`;
--> statement-breakpoint
ALTER TABLE `scheduled_task_grants_new` RENAME TO `scheduled_task_grants`;
--> statement-breakpoint
CREATE INDEX `idx_actions_project` ON `actions` (`project_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_actions_next_run` ON `actions` (`next_run_at`);
--> statement-breakpoint
CREATE INDEX `idx_action_runs_action` ON `action_runs` (`action_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `idx_action_runs_project` ON `action_runs` (`project_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `idx_scheduled_runs_task` ON `scheduled_runs` (`task_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `idx_scheduled_runs_open` ON `scheduled_runs` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_scheduled_task_grants_task` ON `scheduled_task_grants` (`task_id`);
