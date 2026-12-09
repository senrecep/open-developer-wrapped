CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	CONSTRAINT "app_settings_instants_check" CHECK(("app_settings"."updated_at" IS NULL OR "app_settings"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE TABLE `canonical_commit` (
	`sha` text PRIMARY KEY NOT NULL,
	`is_merge` integer NOT NULL,
	`activity_at` text NOT NULL,
	`activity_at_kind` text NOT NULL,
	`stats_lines_status` text NOT NULL,
	`stats_lines_reason` text,
	`stats_additions` integer,
	`stats_deletions` integer,
	`stats_files_status` text NOT NULL,
	`stats_files_reason` text,
	`stats_changed_files` integer,
	`stats_conflict` integer DEFAULT false NOT NULL,
	CONSTRAINT "canonical_commit_activity_at_kind_check" CHECK("canonical_commit"."activity_at_kind" IN ('author','committer','unknown')),
	CONSTRAINT "canonical_commit_sha_check" CHECK("canonical_commit"."sha" IS NULL OR (length("canonical_commit"."sha") IN (40, 64) AND "canonical_commit"."sha" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "canonical_commit_stats_lines_status_check" CHECK("canonical_commit"."stats_lines_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_commit_stats_lines_check" CHECK(("canonical_commit"."stats_lines_status" = 'available' AND "canonical_commit"."stats_additions" IS NOT NULL AND "canonical_commit"."stats_deletions" IS NOT NULL) OR ("canonical_commit"."stats_lines_status" <> 'available' AND "canonical_commit"."stats_additions" IS NULL AND "canonical_commit"."stats_deletions" IS NULL)),
	CONSTRAINT "canonical_commit_stats_files_status_check" CHECK("canonical_commit"."stats_files_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_commit_stats_files_check" CHECK(("canonical_commit"."stats_files_status" = 'available' AND "canonical_commit"."stats_changed_files" IS NOT NULL) OR ("canonical_commit"."stats_files_status" <> 'available' AND "canonical_commit"."stats_changed_files" IS NULL)),
	CONSTRAINT "canonical_commit_stats_nonnegative_check" CHECK(coalesce("canonical_commit"."stats_additions", 0) >= 0 AND coalesce("canonical_commit"."stats_deletions", 0) >= 0 AND coalesce("canonical_commit"."stats_changed_files", 0) >= 0),
	CONSTRAINT "canonical_commit_instants_check" CHECK(("canonical_commit"."activity_at" IS NULL OR "canonical_commit"."activity_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `canonical_commit_activity_idx` ON `canonical_commit` (`activity_at`);--> statement-breakpoint
CREATE TABLE `canonical_pull_request` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`instance_base_url` text NOT NULL,
	`external_repository_id` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`created_at` text NOT NULL,
	`merged_at_status` text NOT NULL,
	`merged_at_reason` text,
	`merged_at` text,
	CONSTRAINT "canonical_pull_request_state_check" CHECK("canonical_pull_request"."state" IN ('open','merged','closed')),
	CONSTRAINT "canonical_pull_request_merged_at_status_check" CHECK("canonical_pull_request"."merged_at_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_pull_request_merged_at_check" CHECK("canonical_pull_request"."merged_at_status" = 'available' OR ("canonical_pull_request"."merged_at" IS NULL)),
	CONSTRAINT "canonical_pull_request_instants_check" CHECK(("canonical_pull_request"."created_at" IS NULL OR "canonical_pull_request"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("canonical_pull_request"."merged_at" IS NULL OR "canonical_pull_request"."merged_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `canonical_pull_request_natural_uq` ON `canonical_pull_request` (`provider`,`instance_base_url`,`external_repository_id`,`number`);--> statement-breakpoint
CREATE TABLE `canonical_repository` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`instance_base_url` text NOT NULL,
	`external_repository_id` text NOT NULL,
	`full_name` text NOT NULL,
	`visibility` text NOT NULL,
	`description_status` text DEFAULT 'not_collected' NOT NULL,
	`description_reason` text,
	`description` text,
	`is_fork_status` text NOT NULL,
	`is_fork_reason` text,
	`is_fork` integer,
	`is_archived_status` text NOT NULL,
	`is_archived_reason` text,
	`is_archived` integer,
	`provider_created_at` text,
	`provider_updated_at` text,
	`pushed_at` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	CONSTRAINT "canonical_repository_visibility_check" CHECK("canonical_repository"."visibility" IN ('public','private','internal')),
	CONSTRAINT "canonical_repository_description_status_check" CHECK("canonical_repository"."description_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_repository_description_check" CHECK("canonical_repository"."description_status" = 'available' OR ("canonical_repository"."description" IS NULL)),
	CONSTRAINT "canonical_repository_is_fork_status_check" CHECK("canonical_repository"."is_fork_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_repository_is_fork_check" CHECK(("canonical_repository"."is_fork_status" = 'available' AND "canonical_repository"."is_fork" IS NOT NULL) OR ("canonical_repository"."is_fork_status" <> 'available' AND "canonical_repository"."is_fork" IS NULL)),
	CONSTRAINT "canonical_repository_is_archived_status_check" CHECK("canonical_repository"."is_archived_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "canonical_repository_is_archived_check" CHECK(("canonical_repository"."is_archived_status" = 'available' AND "canonical_repository"."is_archived" IS NOT NULL) OR ("canonical_repository"."is_archived_status" <> 'available' AND "canonical_repository"."is_archived" IS NULL)),
	CONSTRAINT "canonical_repository_instants_check" CHECK(("canonical_repository"."provider_created_at" IS NULL OR "canonical_repository"."provider_created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("canonical_repository"."provider_updated_at" IS NULL OR "canonical_repository"."provider_updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("canonical_repository"."pushed_at" IS NULL OR "canonical_repository"."pushed_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("canonical_repository"."updated_at" IS NULL OR "canonical_repository"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `canonical_repository_natural_uq` ON `canonical_repository` (`provider`,`instance_base_url`,`external_repository_id`);--> statement-breakpoint
CREATE TABLE `commit_attribution` (
	`developer_id` text NOT NULL,
	`sha` text NOT NULL,
	`attribution_path` text NOT NULL,
	`computed_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	PRIMARY KEY(`developer_id`, `sha`),
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sha`) REFERENCES `canonical_commit`(`sha`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "commit_attribution_path_check" CHECK("commit_attribution"."attribution_path" IN ('provider_account','email','manual')),
	CONSTRAINT "commit_attribution_sha_check" CHECK("commit_attribution"."sha" IS NULL OR (length("commit_attribution"."sha") IN (40, 64) AND "commit_attribution"."sha" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "commit_attribution_instants_check" CHECK(("commit_attribution"."computed_at" IS NULL OR "commit_attribution"."computed_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `commit_attribution_sha_idx` ON `commit_attribution` (`sha`);--> statement-breakpoint
CREATE TABLE `commit_observation` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`sha` text NOT NULL,
	`author_name` text,
	`author_email_norm` text,
	`author_user_id` text,
	`author_login` text,
	`author_display_name` text,
	`author_is_bot` integer,
	`committer_user_id` text,
	`committer_email_norm` text,
	`author_date_status` text NOT NULL,
	`author_date_reason` text,
	`author_date` text,
	`author_date_raw` text,
	`author_tz_offset_status` text NOT NULL,
	`author_tz_offset_reason` text,
	`author_tz_offset_min` integer,
	`committer_date_status` text NOT NULL,
	`committer_date_reason` text,
	`committer_date` text,
	`provider_date` text NOT NULL,
	`provider_date_kind` text NOT NULL,
	`parent_shas_json` text NOT NULL,
	`message_mode` text DEFAULT 'not_collected' NOT NULL,
	`message_text` text,
	`message_len` integer NOT NULL,
	`conventional_type` text,
	`co_authors_status` text NOT NULL,
	`co_authors_reason` text,
	`co_authors_json` text,
	`lines_status` text NOT NULL,
	`lines_reason` text,
	`additions` integer,
	`deletions` integer,
	`files_status` text NOT NULL,
	`files_reason` text,
	`changed_files` integer,
	`verification_status` text NOT NULL,
	`verification_reason` text,
	`verified` integer,
	`verified_reason` text,
	`source_json` text NOT NULL,
	`fetched_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "commit_observation_author_date_status_check" CHECK("commit_observation"."author_date_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_author_date_check" CHECK(("commit_observation"."author_date_status" = 'available' AND "commit_observation"."author_date" IS NOT NULL) OR ("commit_observation"."author_date_status" <> 'available' AND "commit_observation"."author_date" IS NULL)),
	CONSTRAINT "commit_observation_author_tz_status_check" CHECK("commit_observation"."author_tz_offset_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_author_tz_check" CHECK(("commit_observation"."author_tz_offset_status" = 'available' AND "commit_observation"."author_tz_offset_min" IS NOT NULL) OR ("commit_observation"."author_tz_offset_status" <> 'available' AND "commit_observation"."author_tz_offset_min" IS NULL)),
	CONSTRAINT "commit_observation_committer_date_status_check" CHECK("commit_observation"."committer_date_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_committer_date_check" CHECK(("commit_observation"."committer_date_status" = 'available' AND "commit_observation"."committer_date" IS NOT NULL) OR ("commit_observation"."committer_date_status" <> 'available' AND "commit_observation"."committer_date" IS NULL)),
	CONSTRAINT "commit_observation_provider_date_kind_check" CHECK("commit_observation"."provider_date_kind" IN ('author','committer','unknown')),
	CONSTRAINT "commit_observation_co_authors_status_check" CHECK("commit_observation"."co_authors_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_co_authors_check" CHECK(("commit_observation"."co_authors_status" = 'available' AND "commit_observation"."co_authors_json" IS NOT NULL) OR ("commit_observation"."co_authors_status" <> 'available' AND "commit_observation"."co_authors_json" IS NULL)),
	CONSTRAINT "commit_observation_message_len_check" CHECK("commit_observation"."message_len" >= 0),
	CONSTRAINT "commit_observation_message_mode_check" CHECK("commit_observation"."message_mode" IN ('stored','not_collected')),
	CONSTRAINT "commit_observation_message_text_check" CHECK(("commit_observation"."message_mode" = 'stored' AND "commit_observation"."message_text" IS NOT NULL) OR ("commit_observation"."message_mode" = 'not_collected' AND "commit_observation"."message_text" IS NULL)),
	CONSTRAINT "commit_observation_sha_check" CHECK("commit_observation"."sha" IS NULL OR (length("commit_observation"."sha") IN (40, 64) AND "commit_observation"."sha" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "commit_observation_source_json_check" CHECK(json_valid("commit_observation"."source_json")),
	CONSTRAINT "commit_observation_instants_check" CHECK(("commit_observation"."author_date" IS NULL OR "commit_observation"."author_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("commit_observation"."committer_date" IS NULL OR "commit_observation"."committer_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("commit_observation"."provider_date" IS NULL OR "commit_observation"."provider_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("commit_observation"."fetched_at" IS NULL OR "commit_observation"."fetched_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z')),
	CONSTRAINT "commit_observation_stats_nonnegative_check" CHECK(coalesce("commit_observation"."additions", 0) >= 0 AND coalesce("commit_observation"."deletions", 0) >= 0 AND coalesce("commit_observation"."changed_files", 0) >= 0),
	CONSTRAINT "commit_observation_lines_status_check" CHECK("commit_observation"."lines_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_lines_check" CHECK(("commit_observation"."lines_status" = 'available' AND "commit_observation"."additions" IS NOT NULL AND "commit_observation"."deletions" IS NOT NULL) OR ("commit_observation"."lines_status" <> 'available' AND "commit_observation"."additions" IS NULL AND "commit_observation"."deletions" IS NULL)),
	CONSTRAINT "commit_observation_files_status_check" CHECK("commit_observation"."files_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_files_check" CHECK(("commit_observation"."files_status" = 'available' AND "commit_observation"."changed_files" IS NOT NULL) OR ("commit_observation"."files_status" <> 'available' AND "commit_observation"."changed_files" IS NULL)),
	CONSTRAINT "commit_observation_verification_status_check" CHECK("commit_observation"."verification_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "commit_observation_verification_check" CHECK(("commit_observation"."verification_status" = 'available' AND "commit_observation"."verified" IS NOT NULL) OR ("commit_observation"."verification_status" <> 'available' AND "commit_observation"."verified" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `commit_observation_natural_uq` ON `commit_observation` (`connection_id`,`repository_id`,`sha`);--> statement-breakpoint
CREATE INDEX `commit_observation_sha_idx` ON `commit_observation` (`sha`);--> statement-breakpoint
CREATE INDEX `commit_observation_author_email_idx` ON `commit_observation` (`author_email_norm`);--> statement-breakpoint
CREATE INDEX `commit_observation_author_date_idx` ON `commit_observation` (`author_date`);--> statement-breakpoint
CREATE TABLE `contribution_day` (
	`connection_id` text NOT NULL,
	`date` text NOT NULL,
	`count` integer NOT NULL,
	`fetched_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`source_json` text NOT NULL,
	PRIMARY KEY(`connection_id`, `date`),
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "contribution_day_count_check" CHECK("contribution_day"."count" >= 0),
	CONSTRAINT "contribution_day_source_json_check" CHECK(json_valid("contribution_day"."source_json")),
	CONSTRAINT "contribution_day_instants_check" CHECK(("contribution_day"."fetched_at" IS NULL OR "contribution_day"."fetched_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE TABLE `developer` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`display_name` text NOT NULL,
	`timezone` text,
	`week_starts_on` integer DEFAULT 1 NOT NULL,
	`weekend_days_json` text DEFAULT '[6,0]' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "developer_week_starts_on_check" CHECK("developer"."week_starts_on" IN (0, 1)),
	CONSTRAINT "developer_instants_check" CHECK(("developer"."created_at" IS NULL OR "developer"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("developer"."updated_at" IS NULL OR "developer"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `developer_user_id_uq` ON `developer` (`user_id`) WHERE "developer"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `identity_alias` (
	`id` text PRIMARY KEY NOT NULL,
	`developer_id` text NOT NULL,
	`kind` text NOT NULL,
	`provider` text,
	`instance_base_url` text,
	`external_user_id` text,
	`username` text,
	`email_norm` text,
	`git_name` text,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`confirmed_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "identity_alias_kind_check" CHECK("identity_alias"."kind" IN ('provider_account','email','git_name')),
	CONSTRAINT "identity_alias_status_check" CHECK("identity_alias"."status" IN ('confirmed','suggested','rejected')),
	CONSTRAINT "identity_alias_source_check" CHECK("identity_alias"."source" IN ('connected_account','provider_email_api','manual','observed_in_commits')),
	CONSTRAINT "identity_alias_shape_check" CHECK(("identity_alias"."kind" = 'provider_account' AND "identity_alias"."provider" IS NOT NULL AND "identity_alias"."instance_base_url" IS NOT NULL AND "identity_alias"."external_user_id" IS NOT NULL AND "identity_alias"."email_norm" IS NULL AND "identity_alias"."git_name" IS NULL) OR ("identity_alias"."kind" = 'email' AND "identity_alias"."email_norm" IS NOT NULL AND "identity_alias"."external_user_id" IS NULL AND "identity_alias"."git_name" IS NULL) OR ("identity_alias"."kind" = 'git_name' AND "identity_alias"."git_name" IS NOT NULL AND "identity_alias"."external_user_id" IS NULL AND "identity_alias"."email_norm" IS NULL)),
	CONSTRAINT "identity_alias_instants_check" CHECK(("identity_alias"."confirmed_at" IS NULL OR "identity_alias"."confirmed_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("identity_alias"."created_at" IS NULL OR "identity_alias"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("identity_alias"."updated_at" IS NULL OR "identity_alias"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `identity_alias_account_uq` ON `identity_alias` (`developer_id`,`kind`,`provider`,`instance_base_url`,`external_user_id`) WHERE "identity_alias"."kind" = 'provider_account';--> statement-breakpoint
CREATE UNIQUE INDEX `identity_alias_email_uq` ON `identity_alias` (`developer_id`,`kind`,`email_norm`) WHERE "identity_alias"."kind" = 'email';--> statement-breakpoint
CREATE UNIQUE INDEX `identity_alias_git_name_uq` ON `identity_alias` (`developer_id`,`kind`,`git_name`) WHERE "identity_alias"."kind" = 'git_name';--> statement-breakpoint
CREATE INDEX `identity_alias_email_norm_idx` ON `identity_alias` (`email_norm`);--> statement-breakpoint
CREATE TABLE `language_stat` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`language` text NOT NULL,
	`kind` text NOT NULL,
	`as_of_date` text NOT NULL,
	`value` real NOT NULL,
	`source_json` text NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "language_stat_kind_check" CHECK("language_stat"."kind" IN ('bytes','percentage','label')),
	CONSTRAINT "language_stat_source_json_check" CHECK(json_valid("language_stat"."source_json"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `language_stat_natural_uq` ON `language_stat` (`repository_id`,`language`,`kind`,`as_of_date`);--> statement-breakpoint
CREATE TABLE `owner` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`external_owner_id` text NOT NULL,
	`kind` text NOT NULL,
	`login` text NOT NULL,
	`display_name` text,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `owner_natural_uq` ON `owner` (`connection_id`,`external_owner_id`);--> statement-breakpoint
CREATE TABLE `passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text,
	`public_key` text NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`counter` integer NOT NULL,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`transports` text,
	`created_at` integer,
	`aaguid` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `passkey_userId_idx` ON `passkey` (`user_id`);--> statement-breakpoint
CREATE INDEX `passkey_credentialID_idx` ON `passkey` (`credential_id`);--> statement-breakpoint
CREATE TABLE `pr_commit` (
	`pull_request_id` text NOT NULL,
	`sha` text NOT NULL,
	PRIMARY KEY(`pull_request_id`, `sha`),
	FOREIGN KEY (`pull_request_id`) REFERENCES `pull_request`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pr_commit_sha_check" CHECK("pr_commit"."sha" IS NULL OR (length("pr_commit"."sha") IN (40, 64) AND "pr_commit"."sha" NOT GLOB '*[^0-9a-f]*'))
);
--> statement-breakpoint
CREATE INDEX `pr_commit_sha_idx` ON `pr_commit` (`sha`);--> statement-breakpoint
CREATE TABLE `provider_account` (
	`id` text PRIMARY KEY NOT NULL,
	`developer_id` text NOT NULL,
	`provider` text NOT NULL,
	`instance_base_url` text NOT NULL,
	`external_account_id` text NOT NULL,
	`username` text NOT NULL,
	`avatar_url` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "provider_account_instants_check" CHECK(("provider_account"."created_at" IS NULL OR "provider_account"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_account"."updated_at" IS NULL OR "provider_account"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_account_natural_uq` ON `provider_account` (`provider`,`instance_base_url`,`external_account_id`);--> statement-breakpoint
CREATE INDEX `provider_account_developer_idx` ON `provider_account` (`developer_id`);--> statement-breakpoint
CREATE TABLE `provider_connection` (
	`id` text PRIMARY KEY NOT NULL,
	`developer_id` text NOT NULL,
	`provider_account_id` text NOT NULL,
	`provider` text NOT NULL,
	`instance_base_url` text NOT NULL,
	`external_account_id` text NOT NULL,
	`credential_scope_key` text NOT NULL,
	`display_name` text,
	`auth_kind` text NOT NULL,
	`auth_method_id` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`capabilities_json` text,
	`capabilities_resolved_at` text,
	`instance_version` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`provider_account_id`) REFERENCES `provider_account`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "provider_connection_status_check" CHECK("provider_connection"."status" IN ('active','needs_reauth','pending_approval','rate_limited','error','disabled')),
	CONSTRAINT "provider_connection_instants_check" CHECK(("provider_connection"."capabilities_resolved_at" IS NULL OR "provider_connection"."capabilities_resolved_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_connection"."created_at" IS NULL OR "provider_connection"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_connection"."updated_at" IS NULL OR "provider_connection"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_connection_natural_uq` ON `provider_connection` (`provider`,`instance_base_url`,`external_account_id`,`credential_scope_key`);--> statement-breakpoint
CREATE INDEX `provider_connection_developer_idx` ON `provider_connection` (`developer_id`);--> statement-breakpoint
CREATE INDEX `provider_connection_account_idx` ON `provider_connection` (`provider_account_id`);--> statement-breakpoint
CREATE TABLE `provider_credential` (
	`connection_id` text NOT NULL,
	`field` text NOT NULL,
	`provider` text NOT NULL,
	`format_version` integer DEFAULT 1 NOT NULL,
	`key_id` text NOT NULL,
	`nonce` text NOT NULL,
	`ciphertext` text NOT NULL,
	`aad_context` text NOT NULL,
	`expires_at` text,
	`refresh_expires_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	PRIMARY KEY(`connection_id`, `field`),
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "provider_credential_field_check" CHECK("provider_credential"."field" IN ('access_token','refresh_token','api_token','basic_username')),
	CONSTRAINT "provider_credential_format_check" CHECK("provider_credential"."format_version" = 1),
	CONSTRAINT "provider_credential_nonempty_check" CHECK(length("provider_credential"."ciphertext") > 0 AND length("provider_credential"."nonce") > 0 AND length("provider_credential"."key_id") > 0),
	CONSTRAINT "provider_credential_instants_check" CHECK(("provider_credential"."expires_at" IS NULL OR "provider_credential"."expires_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_credential"."refresh_expires_at" IS NULL OR "provider_credential"."refresh_expires_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_credential"."created_at" IS NULL OR "provider_credential"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("provider_credential"."updated_at" IS NULL OR "provider_credential"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `provider_credential_key_id_idx` ON `provider_credential` (`key_id`);--> statement-breakpoint
CREATE TABLE `pull_request` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`number` integer NOT NULL,
	`canonical_pull_request_id` text NOT NULL,
	`external_id` text NOT NULL,
	`author_user_id` text,
	`author_login` text,
	`state` text NOT NULL,
	`original_state` text NOT NULL,
	`draft_status` text NOT NULL,
	`draft_reason` text,
	`draft` integer,
	`created_at` text NOT NULL,
	`updated_at` text,
	`closed_at_status` text NOT NULL,
	`closed_at_reason` text,
	`closed_at` text,
	`commit_count_status` text NOT NULL,
	`commit_count_reason` text,
	`commit_count` integer,
	`merged_at_status` text NOT NULL,
	`merged_at_reason` text,
	`merged_at` text,
	`merged_at_method` text,
	`title_mode` text NOT NULL,
	`title_text` text,
	`lines_status` text NOT NULL,
	`lines_reason` text,
	`additions` integer,
	`deletions` integer,
	`files_status` text NOT NULL,
	`files_reason` text,
	`changed_files` integer,
	`source_branch` text,
	`target_branch` text,
	`source_json` text NOT NULL,
	`fetched_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`canonical_pull_request_id`) REFERENCES `canonical_pull_request`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "pull_request_state_check" CHECK("pull_request"."state" IN ('open','merged','closed')),
	CONSTRAINT "pull_request_draft_status_check" CHECK("pull_request"."draft_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_draft_check" CHECK(("pull_request"."draft_status" = 'available' AND "pull_request"."draft" IS NOT NULL) OR ("pull_request"."draft_status" <> 'available' AND "pull_request"."draft" IS NULL)),
	CONSTRAINT "pull_request_merged_at_status_check" CHECK("pull_request"."merged_at_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_merged_at_check" CHECK("pull_request"."merged_at_status" = 'available' OR ("pull_request"."merged_at" IS NULL)),
	CONSTRAINT "pull_request_merged_at_method_check" CHECK("pull_request"."merged_at_method" IS NULL OR "pull_request"."merged_at_method" IN ('native','activity_log','merge_commit_date')),
	CONSTRAINT "pull_request_closed_at_status_check" CHECK("pull_request"."closed_at_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_closed_at_check" CHECK("pull_request"."closed_at_status" = 'available' OR ("pull_request"."closed_at" IS NULL)),
	CONSTRAINT "pull_request_commit_count_status_check" CHECK("pull_request"."commit_count_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_commit_count_check" CHECK(("pull_request"."commit_count_status" = 'available' AND "pull_request"."commit_count" IS NOT NULL) OR ("pull_request"."commit_count_status" <> 'available' AND "pull_request"."commit_count" IS NULL)),
	CONSTRAINT "pull_request_title_mode_check" CHECK("pull_request"."title_mode" IN ('stored','not_collected')),
	CONSTRAINT "pull_request_title_text_check" CHECK(("pull_request"."title_mode" = 'stored' AND "pull_request"."title_text" IS NOT NULL) OR ("pull_request"."title_mode" = 'not_collected' AND "pull_request"."title_text" IS NULL)),
	CONSTRAINT "pull_request_lines_status_check" CHECK("pull_request"."lines_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_lines_check" CHECK(("pull_request"."lines_status" = 'available' AND "pull_request"."additions" IS NOT NULL AND "pull_request"."deletions" IS NOT NULL) OR ("pull_request"."lines_status" <> 'available' AND "pull_request"."additions" IS NULL AND "pull_request"."deletions" IS NULL)),
	CONSTRAINT "pull_request_files_status_check" CHECK("pull_request"."files_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "pull_request_files_check" CHECK(("pull_request"."files_status" = 'available' AND "pull_request"."changed_files" IS NOT NULL) OR ("pull_request"."files_status" <> 'available' AND "pull_request"."changed_files" IS NULL)),
	CONSTRAINT "pull_request_stats_nonnegative_check" CHECK(coalesce("pull_request"."additions", 0) >= 0 AND coalesce("pull_request"."deletions", 0) >= 0 AND coalesce("pull_request"."changed_files", 0) >= 0),
	CONSTRAINT "pull_request_source_json_check" CHECK(json_valid("pull_request"."source_json")),
	CONSTRAINT "pull_request_instants_check" CHECK(("pull_request"."created_at" IS NULL OR "pull_request"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("pull_request"."updated_at" IS NULL OR "pull_request"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("pull_request"."closed_at" IS NULL OR "pull_request"."closed_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("pull_request"."merged_at" IS NULL OR "pull_request"."merged_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("pull_request"."fetched_at" IS NULL OR "pull_request"."fetched_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pull_request_natural_uq` ON `pull_request` (`connection_id`,`repository_id`,`number`);--> statement-breakpoint
CREATE INDEX `pull_request_canonical_idx` ON `pull_request` (`canonical_pull_request_id`);--> statement-breakpoint
CREATE TABLE `rate_limit` (
	`id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`count` integer NOT NULL,
	`last_request` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rate_limit_key_unique` ON `rate_limit` (`key`);--> statement-breakpoint
CREATE TABLE `repo_seen_sha` (
	`repository_id` text NOT NULL,
	`sha` text NOT NULL,
	`parents_json` text NOT NULL,
	`author_user_id` text,
	`author_email_norm` text,
	`author_date` text,
	`committer_date` text,
	`closed` integer DEFAULT false NOT NULL,
	`old_run` integer,
	`is_boundary` integer DEFAULT false NOT NULL,
	`reachable` integer DEFAULT true NOT NULL,
	`on_default_branch` integer DEFAULT false NOT NULL,
	`seen_run_id` text,
	PRIMARY KEY(`repository_id`, `sha`),
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`seen_run_id`) REFERENCES `sync_run`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "repo_seen_sha_old_run_check" CHECK("repo_seen_sha"."old_run" IS NULL OR "repo_seen_sha"."old_run" >= 0),
	CONSTRAINT "repo_seen_sha_sha_check" CHECK("repo_seen_sha"."sha" IS NULL OR (length("repo_seen_sha"."sha") IN (40, 64) AND "repo_seen_sha"."sha" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "repo_seen_sha_instants_check" CHECK(("repo_seen_sha"."author_date" IS NULL OR "repo_seen_sha"."author_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("repo_seen_sha"."committer_date" IS NULL OR "repo_seen_sha"."committer_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `repo_seen_sha_author_email_idx` ON `repo_seen_sha` (`author_email_norm`);--> statement-breakpoint
CREATE INDEX `repo_seen_sha_committer_date_idx` ON `repo_seen_sha` (`repository_id`,`committer_date`);--> statement-breakpoint
CREATE INDEX `repo_seen_sha_sha_idx` ON `repo_seen_sha` (`sha`);--> statement-breakpoint
CREATE TABLE `report_snapshot` (
	`id` text PRIMARY KEY NOT NULL,
	`developer_id` text NOT NULL,
	`kind` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`report_json` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`developer_id`) REFERENCES `developer`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "report_snapshot_instants_check" CHECK(("report_snapshot"."created_at" IS NULL OR "report_snapshot"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `report_snapshot_developer_idx` ON `report_snapshot` (`developer_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `repository` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`external_repository_id` text NOT NULL,
	`canonical_repository_id` text NOT NULL,
	`name` text NOT NULL,
	`full_name` text NOT NULL,
	`web_url` text,
	`owner_id` text,
	`default_branch` text,
	`access_state` text DEFAULT 'accessible' NOT NULL,
	`excluded_by_user` integer DEFAULT false NOT NULL,
	`last_seen_at` text,
	`source_json` text NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`canonical_repository_id`) REFERENCES `canonical_repository`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`owner_id`) REFERENCES `owner`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "repository_access_state_check" CHECK("repository"."access_state" IN ('accessible','lost','deleted')),
	CONSTRAINT "repository_source_json_check" CHECK(json_valid("repository"."source_json")),
	CONSTRAINT "repository_instants_check" CHECK(("repository"."last_seen_at" IS NULL OR "repository"."last_seen_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repository_natural_uq` ON `repository` (`connection_id`,`external_repository_id`);--> statement-breakpoint
CREATE INDEX `repository_canonical_idx` ON `repository` (`canonical_repository_id`);--> statement-breakpoint
CREATE TABLE `repository_group` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`confirmed_by_user` integer DEFAULT true NOT NULL,
	CONSTRAINT "repository_group_kind_check" CHECK("repository_group"."kind" IN ('mirror_set','lineage','custom')),
	CONSTRAINT "repository_group_confirmed_check" CHECK("repository_group"."confirmed_by_user" = 1)
);
--> statement-breakpoint
CREATE TABLE `repository_group_member` (
	`group_id` text NOT NULL,
	`canonical_repository_id` text NOT NULL,
	`group_kind` text NOT NULL,
	PRIMARY KEY(`group_id`, `canonical_repository_id`),
	FOREIGN KEY (`group_id`) REFERENCES `repository_group`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`canonical_repository_id`) REFERENCES `canonical_repository`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "repository_group_member_kind_check" CHECK("repository_group_member"."group_kind" IN ('mirror_set','lineage','custom'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repository_group_member_mirror_uq` ON `repository_group_member` (`canonical_repository_id`) WHERE "repository_group_member"."group_kind" = 'mirror_set';--> statement-breakpoint
CREATE UNIQUE INDEX `repository_group_member_lineage_uq` ON `repository_group_member` (`canonical_repository_id`) WHERE "repository_group_member"."group_kind" = 'lineage';--> statement-breakpoint
CREATE TABLE `review` (
	`id` text PRIMARY KEY NOT NULL,
	`canonical_pull_request_id` text NOT NULL,
	`review_key` text NOT NULL,
	`id_kind` text NOT NULL,
	`state` text NOT NULL,
	`event_date_status` text NOT NULL,
	`event_date_reason` text,
	`event_date` text,
	`multiplicity` integer DEFAULT 1 NOT NULL,
	`reviewer_user_id` text,
	`reviewer_login` text,
	`reviewer_email_norm` text,
	`connection_id` text,
	`source_json` text NOT NULL,
	FOREIGN KEY (`canonical_pull_request_id`) REFERENCES `canonical_pull_request`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "review_id_kind_check" CHECK("review"."id_kind" IN ('native','derived')),
	CONSTRAINT "review_derived_key_check" CHECK("review"."id_kind" = 'native' OR (length("review"."review_key") BETWEEN 32 AND 64 AND "review"."review_key" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "review_state_check" CHECK("review"."state" IN ('approved','changes_requested','commented','reviewed','dismissed')),
	CONSTRAINT "review_multiplicity_check" CHECK("review"."multiplicity" >= 1),
	CONSTRAINT "review_event_date_status_check" CHECK("review"."event_date_status" IN ('available','unavailable','not_collected')),
	CONSTRAINT "review_event_date_check" CHECK(("review"."event_date_status" = 'available' AND "review"."event_date" IS NOT NULL) OR ("review"."event_date_status" <> 'available' AND "review"."event_date" IS NULL)),
	CONSTRAINT "review_source_json_check" CHECK(json_valid("review"."source_json")),
	CONSTRAINT "review_instants_check" CHECK(("review"."event_date" IS NULL OR "review"."event_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_natural_uq` ON `review` (`canonical_pull_request_id`,`review_key`);--> statement-breakpoint
CREATE INDEX `review_reviewer_idx` ON `review` (`reviewer_user_id`);--> statement-breakpoint
CREATE TABLE `review_comment` (
	`id` text PRIMARY KEY NOT NULL,
	`canonical_pull_request_id` text NOT NULL,
	`comment_key` text NOT NULL,
	`id_kind` text NOT NULL,
	`kind` text NOT NULL,
	`author_user_id` text,
	`author_login` text,
	`created_at` text NOT NULL,
	`connection_id` text,
	`source_json` text NOT NULL,
	FOREIGN KEY (`canonical_pull_request_id`) REFERENCES `canonical_pull_request`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "review_comment_id_kind_check" CHECK("review_comment"."id_kind" IN ('native','derived')),
	CONSTRAINT "review_comment_kind_check" CHECK("review_comment"."kind" IN ('inline','general')),
	CONSTRAINT "review_comment_source_json_check" CHECK(json_valid("review_comment"."source_json")),
	CONSTRAINT "review_comment_instants_check" CHECK(("review_comment"."created_at" IS NULL OR "review_comment"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `review_comment_natural_uq` ON `review_comment` (`canonical_pull_request_id`,`comment_key`);--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE TABLE `sync_checkpoint` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`repository_id` text,
	`stream` text NOT NULL,
	`cursor` text,
	`query_hash` text NOT NULL,
	`author_filter_hash` text,
	`high_watermark` text,
	`max_observed_date` text,
	`last_tip_sha` text,
	`range_start` text NOT NULL,
	`last_completed_at` text,
	`last_reconciled_at` text,
	`status` text DEFAULT 'idle' NOT NULL,
	`walk_mode` text,
	`restart_count` integer DEFAULT 0 NOT NULL,
	`incomplete_runs` integer DEFAULT 0 NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sync_checkpoint_status_check" CHECK("sync_checkpoint"."status" IN ('idle','in_progress','partial','failed')),
	CONSTRAINT "sync_checkpoint_walk_mode_check" CHECK("sync_checkpoint"."walk_mode" IS NULL OR "sync_checkpoint"."walk_mode" IN ('default','excluded','include_only')),
	CONSTRAINT "sync_checkpoint_last_tip_sha_check" CHECK("sync_checkpoint"."last_tip_sha" IS NULL OR (length("sync_checkpoint"."last_tip_sha") IN (40, 64) AND "sync_checkpoint"."last_tip_sha" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "sync_checkpoint_instants_check" CHECK(("sync_checkpoint"."high_watermark" IS NULL OR "sync_checkpoint"."high_watermark" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_checkpoint"."max_observed_date" IS NULL OR "sync_checkpoint"."max_observed_date" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_checkpoint"."range_start" IS NULL OR "sync_checkpoint"."range_start" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_checkpoint"."last_completed_at" IS NULL OR "sync_checkpoint"."last_completed_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_checkpoint"."last_reconciled_at" IS NULL OR "sync_checkpoint"."last_reconciled_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_checkpoint"."updated_at" IS NULL OR "sync_checkpoint"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_checkpoint_repo_uq` ON `sync_checkpoint` (`connection_id`,`repository_id`,`stream`) WHERE "sync_checkpoint"."repository_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sync_checkpoint_conn_uq` ON `sync_checkpoint` (`connection_id`,`stream`) WHERE "sync_checkpoint"."repository_id" IS NULL;--> statement-breakpoint
CREATE TABLE `sync_issue` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`repository_id` text,
	`run_id` text,
	`stream` text NOT NULL,
	`code` text NOT NULL,
	`detail_json` text,
	`first_seen_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`last_seen_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`resolved_at` text,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repository`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `sync_run`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "sync_issue_instants_check" CHECK(("sync_issue"."first_seen_at" IS NULL OR "sync_issue"."first_seen_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_issue"."last_seen_at" IS NULL OR "sync_issue"."last_seen_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_issue"."resolved_at" IS NULL OR "sync_issue"."resolved_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_issue_repo_uq` ON `sync_issue` (`connection_id`,`repository_id`,`stream`,`code`) WHERE "sync_issue"."repository_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sync_issue_conn_uq` ON `sync_issue` (`connection_id`,`stream`,`code`) WHERE "sync_issue"."repository_id" IS NULL;--> statement-breakpoint
CREATE TABLE `sync_job` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`connection_id` text,
	`type` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`priority` integer DEFAULT 100 NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`run_after` text NOT NULL,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`last_error_json` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`run_id`) REFERENCES `sync_run`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sync_job_state_check" CHECK("sync_job"."state" IN ('queued','running','waiting','retry_scheduled','blocked_auth','succeeded','partial','failed','cancelled')),
	CONSTRAINT "sync_job_attempt_check" CHECK("sync_job"."attempt" >= 0),
	CONSTRAINT "sync_job_instants_check" CHECK(("sync_job"."run_after" IS NULL OR "sync_job"."run_after" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_job"."created_at" IS NULL OR "sync_job"."created_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_job"."updated_at" IS NULL OR "sync_job"."updated_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_job"."finished_at" IS NULL OR "sync_job"."finished_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_job_dedupe_active_uq` ON `sync_job` (`dedupe_key`) WHERE "sync_job"."state" IN ('queued','running');--> statement-breakpoint
CREATE INDEX `sync_job_claim_idx` ON `sync_job` (`state`,`priority`,`run_after`);--> statement-breakpoint
CREATE INDEX `sync_job_run_idx` ON `sync_job` (`run_id`);--> statement-breakpoint
CREATE TABLE `sync_run` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`trigger` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`outcome` text,
	FOREIGN KEY (`connection_id`) REFERENCES `provider_connection`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sync_run_trigger_check" CHECK("sync_run"."trigger" IN ('manual','scheduled','initial')),
	CONSTRAINT "sync_run_outcome_check" CHECK("sync_run"."outcome" IS NULL OR "sync_run"."outcome" IN ('ok','partial','failed','cancelled')),
	CONSTRAINT "sync_run_instants_check" CHECK(("sync_run"."started_at" IS NULL OR "sync_run"."started_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("sync_run"."finished_at" IS NULL OR "sync_run"."finished_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `sync_run_connection_idx` ON `sync_run` (`connection_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`role` text DEFAULT 'admin' NOT NULL,
	CONSTRAINT "user_role_check" CHECK("user"."role" IN ('admin','member'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);