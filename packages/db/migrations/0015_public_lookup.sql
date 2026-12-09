CREATE TABLE `lookup_block` (
	`provider` text NOT NULL,
	`instance` text NOT NULL,
	`external_id` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`provider`, `instance`, `external_id`),
	CONSTRAINT "lookup_block_reason_check" CHECK("lookup_block"."reason" IN ('subject_request','operator')),
	CONSTRAINT "lookup_block_instants_check" CHECK(("lookup_block"."created_at" IS NULL OR "lookup_block"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE TABLE `lookup_login` (
	`provider` text NOT NULL,
	`instance` text NOT NULL,
	`login` text NOT NULL,
	`kind` text NOT NULL,
	`external_id` text,
	`resolved_at` text NOT NULL,
	`expires_at` text NOT NULL,
	PRIMARY KEY(`provider`, `instance`, `login`),
	CONSTRAINT "lookup_login_kind_check" CHECK("lookup_login"."kind" IN ('user','unknown','organization')),
	CONSTRAINT "lookup_login_external_check" CHECK(("lookup_login"."kind" = 'user') = ("lookup_login"."external_id" IS NOT NULL)),
	CONSTRAINT "lookup_login_login_check" CHECK("lookup_login"."login" = lower("lookup_login"."login") AND length("lookup_login"."login") BETWEEN 1 AND 39),
	CONSTRAINT "lookup_login_instants_check" CHECK(("lookup_login"."resolved_at" IS NULL OR "lookup_login"."resolved_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_login"."expires_at" IS NULL OR "lookup_login"."expires_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `lookup_login_external_idx` ON `lookup_login` (`provider`,`instance`,`external_id`);--> statement-breakpoint
CREATE INDEX `lookup_login_expires_idx` ON `lookup_login` (`expires_at`);--> statement-breakpoint
CREATE TABLE `lookup_quota` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` text NOT NULL,
	`count` integer NOT NULL,
	`expires_at` text NOT NULL,
	CONSTRAINT "lookup_quota_count_check" CHECK("lookup_quota"."count" >= 0),
	CONSTRAINT "lookup_quota_instants_check" CHECK(("lookup_quota"."window_start" IS NULL OR "lookup_quota"."window_start" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_quota"."expires_at" IS NULL OR "lookup_quota"."expires_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `lookup_quota_expires_idx` ON `lookup_quota` (`expires_at`);--> statement-breakpoint
CREATE TABLE `lookup_snapshot` (
	`provider` text NOT NULL,
	`instance` text NOT NULL,
	`external_id` text NOT NULL,
	`year` integer NOT NULL,
	`scope` text NOT NULL,
	`login` text NOT NULL,
	`schema_version` integer NOT NULL,
	`payload_json` text NOT NULL,
	`etag` text NOT NULL,
	`fetched_at` text NOT NULL,
	`fresh_until` text NOT NULL,
	`stale_until` text NOT NULL,
	PRIMARY KEY(`provider`, `instance`, `external_id`, `year`, `scope`),
	CONSTRAINT "lookup_snapshot_scope_check" CHECK("lookup_snapshot"."scope" IN ('aggregate')),
	CONSTRAINT "lookup_snapshot_payload_check" CHECK(json_valid("lookup_snapshot"."payload_json") AND length("lookup_snapshot"."payload_json") <= 262144),
	CONSTRAINT "lookup_snapshot_instants_check" CHECK(("lookup_snapshot"."fetched_at" IS NULL OR "lookup_snapshot"."fetched_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_snapshot"."fresh_until" IS NULL OR "lookup_snapshot"."fresh_until" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_snapshot"."stale_until" IS NULL OR "lookup_snapshot"."stale_until" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `lookup_snapshot_stale_idx` ON `lookup_snapshot` (`stale_until`);