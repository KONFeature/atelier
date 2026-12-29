ALTER TABLE `projects` RENAME COLUMN "pr_url" TO "pull_requests";--> statement-breakpoint
-- It held one URL, and now holds a list.
UPDATE `projects` SET `pull_requests` = json_array(`pull_requests`) WHERE `pull_requests` IS NOT NULL;
