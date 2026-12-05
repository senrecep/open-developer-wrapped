DROP INDEX `sync_issue_conn_uq`;--> statement-breakpoint
CREATE UNIQUE INDEX `sync_issue_conn_uq` ON `sync_issue` (`connection_id`,`stream`,`code`,coalesce(json_extract("detail_json", '$.owner'), '')) WHERE "sync_issue"."repository_id" IS NULL;--> statement-breakpoint
ALTER TABLE `provider_connection` ADD `opt_ins_json` text DEFAULT '{}' NOT NULL;