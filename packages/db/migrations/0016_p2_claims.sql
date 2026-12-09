CREATE TABLE `lookup_claim` (
	`user_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`instance` text NOT NULL,
	`external_id` text NOT NULL,
	`login` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "lookup_claim_instants_check" CHECK(("lookup_claim"."created_at" IS NULL OR "lookup_claim"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lookup_claim_subject_uq` ON `lookup_claim` (`provider`,`instance`,`external_id`);--> statement-breakpoint
CREATE TABLE `lookup_claim_report` (
	`user_id` text NOT NULL,
	`year` integer NOT NULL,
	`source` text NOT NULL,
	`payload_json` text NOT NULL,
	`etag` text NOT NULL,
	`fetched_at` text NOT NULL,
	`slug` text,
	`published_at` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `year`),
	FOREIGN KEY (`user_id`) REFERENCES `lookup_claim`(`user_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "lookup_claim_report_source_check" CHECK("lookup_claim_report"."source" IN ('lookup','own_token')),
	CONSTRAINT "lookup_claim_report_payload_check" CHECK(json_valid("lookup_claim_report"."payload_json") AND length("lookup_claim_report"."payload_json") <= 262144),
	CONSTRAINT "lookup_claim_report_slug_check" CHECK(("lookup_claim_report"."slug" IS NULL AND "lookup_claim_report"."published_at" IS NULL) OR ("lookup_claim_report"."published_at" IS NOT NULL AND length("lookup_claim_report"."slug") = 22 AND "lookup_claim_report"."slug" NOT GLOB '*[^A-Za-z0-9_-]*')),
	CONSTRAINT "lookup_claim_report_instants_check" CHECK(("lookup_claim_report"."fetched_at" IS NULL OR "lookup_claim_report"."fetched_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_claim_report"."updated_at" IS NULL OR "lookup_claim_report"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("lookup_claim_report"."published_at" IS NULL OR "lookup_claim_report"."published_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lookup_claim_report_slug_uq` ON `lookup_claim_report` (`slug`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_lookup_block` (
	`provider` text NOT NULL,
	`instance` text NOT NULL,
	`external_id` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`provider`, `instance`, `external_id`),
	CONSTRAINT "lookup_block_reason_check" CHECK("__new_lookup_block"."reason" IN ('subject_request','operator','self')),
	CONSTRAINT "lookup_block_instants_check" CHECK(("__new_lookup_block"."created_at" IS NULL OR "__new_lookup_block"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
INSERT INTO `__new_lookup_block`("provider", "instance", "external_id", "reason", "created_at") SELECT "provider", "instance", "external_id", "reason", "created_at" FROM `lookup_block`;--> statement-breakpoint
DROP TABLE `lookup_block`;--> statement-breakpoint
ALTER TABLE `__new_lookup_block` RENAME TO `lookup_block`;--> statement-breakpoint
PRAGMA foreign_keys=ON;