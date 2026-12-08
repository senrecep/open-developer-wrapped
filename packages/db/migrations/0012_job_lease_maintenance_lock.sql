CREATE TABLE `maintenance_lock` (
	`name` text PRIMARY KEY NOT NULL,
	`holder` text NOT NULL,
	`owner` text NOT NULL,
	`acquired_at` text NOT NULL,
	`expires_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `sync_job` ADD `lease_owner` text;--> statement-breakpoint
ALTER TABLE `sync_job` ADD `lease_expires_at` text;--> statement-breakpoint
ALTER TABLE `sync_job` ADD `heartbeat_at` text;