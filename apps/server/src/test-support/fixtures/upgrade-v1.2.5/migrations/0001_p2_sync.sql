CREATE TABLE `coverage_item` (
	`connection_id` text NOT NULL,
	`full_name` text NOT NULL,
	`external_repository_id` text,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`last_checked_at` text NOT NULL,
	PRIMARY KEY(`connection_id`, `full_name`),
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "coverage_item_source_check" CHECK("coverage_item"."source" IN ('membership','installation','contributions','pr_search')),
	CONSTRAINT "coverage_item_status_check" CHECK("coverage_item"."status" IN ('reachable','unreachable','excluded')),
	CONSTRAINT "coverage_item_reason_check" CHECK("coverage_item"."reason" IS NULL OR "coverage_item"."reason" IN ('not_found_or_no_access','pending_approval','sso_required','org_policy','ip_allowlist','outside_token_owner')),
	CONSTRAINT "coverage_item_instants_check" CHECK(("coverage_item"."last_checked_at" IS NULL OR "coverage_item"."last_checked_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE TABLE `coverage_restricted` (
	`connection_id` text NOT NULL,
	`year` integer NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`connection_id`, `year`),
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "coverage_restricted_count_check" CHECK("coverage_restricted"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `rate_bucket_state` (
	`host` text NOT NULL,
	`provider_user_id` text NOT NULL,
	`bucket` text NOT NULL,
	`remaining` integer NOT NULL,
	`reset_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`host`, `provider_user_id`, `bucket`),
	CONSTRAINT "rate_bucket_state_instants_check" CHECK(("rate_bucket_state"."reset_at" IS NULL OR "rate_bucket_state"."reset_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("rate_bucket_state"."updated_at" IS NULL OR "rate_bucket_state"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
ALTER TABLE `identity_alias` ADD `connection_id` text REFERENCES provider_connection(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `identity_alias_connection_idx` ON `identity_alias` (`connection_id`);--> statement-breakpoint
ALTER TABLE `provider_connection` ADD `login` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_connection` ADD `scopes_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_connection` ADD `write_capable` integer DEFAULT false NOT NULL;