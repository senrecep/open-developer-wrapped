CREATE TABLE `publication` (
	`id` text PRIMARY KEY NOT NULL,
	`developer_id` text NOT NULL,
	`report_snapshot_id` text NOT NULL,
	`slug` text NOT NULL,
	`options_json` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`revoked_at` text,
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`report_snapshot_id`) REFERENCES `report_snapshot`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "publication_instants_check" CHECK(("publication"."created_at" IS NULL OR "publication"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("publication"."updated_at" IS NULL OR "publication"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("publication"."revoked_at" IS NULL OR "publication"."revoked_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `publication_slug_unique` ON `publication` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `publication_live_report_uq` ON `publication` (`report_snapshot_id`) WHERE "publication"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX `publication_developer_idx` ON `publication` (`developer_id`);