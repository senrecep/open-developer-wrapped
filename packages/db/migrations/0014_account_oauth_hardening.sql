ALTER TABLE `account` ADD `token_last_used_at` integer;--> statement-breakpoint
-- Hand-added: a database written before this index could hold two rows for one external account (a callback race).
-- Keep the most recently inserted row of each pair so the unique index below can be created; v1.2.5 only stores
-- password accounts (account_id = user id), which never repeat, so on those databases this deletes nothing.
DELETE FROM `account` WHERE rowid NOT IN (SELECT max(rowid) FROM `account` GROUP BY `provider_id`, `account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `account_provider_account_unique` ON `account` (`provider_id`,`account_id`);
