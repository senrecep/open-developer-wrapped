ALTER TABLE `repo_seen_sha` ADD `author_is_bot` integer;--> statement-breakpoint
ALTER TABLE `repo_seen_sha` ADD `author_is_bot_pending` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `repo_seen_sha` SET `author_is_bot_pending` = true;
