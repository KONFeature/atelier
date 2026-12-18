CREATE TABLE `prebuild_warm_pools` (
	`pool_id` text PRIMARY KEY NOT NULL,
	`size` integer NOT NULL,
	`org_id` text,
	`updated_by` text,
	`updated_at` text NOT NULL,
	`last_spawned_at` text
);
--> statement-breakpoint
CREATE TABLE `warm_sandboxes` (
	`sandbox_id` text PRIMARY KEY NOT NULL,
	`pool_id` text NOT NULL,
	`warm_key` text NOT NULL,
	`state` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_warm_sandboxes_pool` ON `warm_sandboxes` (`pool_id`);