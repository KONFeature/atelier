CREATE TABLE `task_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`text` text NOT NULL,
	`actor` text NOT NULL,
	`trust` text NOT NULL,
	`created_at` text NOT NULL,
	`delivered_at` text,
	`turn` integer
);
--> statement-breakpoint
CREATE INDEX `idx_task_messages_task` ON `task_messages` (`task_id`,`delivered_at`);--> statement-breakpoint
CREATE TABLE `task_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`turn` integer NOT NULL,
	`text` text NOT NULL,
	`fields` text NOT NULL,
	`status` text NOT NULL,
	`answer` text,
	`answered_by` text,
	`asked_at` text NOT NULL,
	`hold_until` text,
	`answered_at` text
);
--> statement-breakpoint
CREATE INDEX `idx_task_questions_task` ON `task_questions` (`task_id`);--> statement-breakpoint
CREATE TABLE `inbox_items` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`project_id` text,
	`task_id` text,
	`question_id` text,
	`kind` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`details` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`status` text NOT NULL,
	`answer` text,
	`answered_by` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_inbox_items_open_key` ON `inbox_items` (`dedupe_key`) WHERE status = 'open';--> statement-breakpoint
CREATE INDEX `idx_inbox_items_owner` ON `inbox_items` (`owner_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_inbox_items_org` ON `inbox_items` (`org_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_inbox_items_project` ON `inbox_items` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`media_type` text NOT NULL,
	`size` integer NOT NULL,
	`content` blob
);
--> statement-breakpoint
CREATE INDEX `idx_project_attachments_project` ON `project_attachments` (`project_id`);--> statement-breakpoint
CREATE TABLE `project_events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`actor` text NOT NULL,
	`task_id` text,
	`data` text NOT NULL,
	`key` text,
	`at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_events_key_unique` ON `project_events` (`key`);--> statement-breakpoint
CREATE INDEX `idx_project_events_project` ON `project_events` (`project_id`,`seq`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`mode` text NOT NULL,
	`lifecycle` text NOT NULL,
	`phase` text,
	`sandbox_id` text,
	`repo_url` text,
	`base_branch` text,
	`branch` text,
	`start_commit` text,
	`brief` text DEFAULT '' NOT NULL,
	`plan` text DEFAULT '' NOT NULL,
	`checks` text,
	`approved_at` text,
	`budget_usd` real,
	`coordinator_cost_usd` real DEFAULT 0 NOT NULL,
	`mission` text,
	`next_run_at` text,
	`coordinator_cursor` integer DEFAULT 0 NOT NULL,
	`pr_url` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_projects_owner` ON `projects` (`owner_id`);--> statement-breakpoint
CREATE INDEX `idx_projects_org` ON `projects` (`org_id`);--> statement-breakpoint
CREATE INDEX `idx_projects_lifecycle` ON `projects` (`lifecycle`);--> statement-breakpoint
CREATE TABLE `push_keys` (
	`id` integer PRIMARY KEY NOT NULL,
	`public_key` text NOT NULL,
	`private_key` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);--> statement-breakpoint
CREATE INDEX `idx_push_subscriptions_user` ON `push_subscriptions` (`user_id`);--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `project_id` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `role` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `branch` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `last_activity_at` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `cost_usd` real;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `pending_turn` text;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `held` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_agent_tasks_project` ON `agent_tasks` (`project_id`);