CREATE TABLE `step_up_token` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`purpose` text NOT NULL,
	`data` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "step_up_token_purpose_check" CHECK("step_up_token"."purpose" IN ('passkey-register')),
	CONSTRAINT "step_up_token_hash_check" CHECK(length("step_up_token"."token_hash") = 64)
);
--> statement-breakpoint
CREATE INDEX `step_up_token_session_idx` ON `step_up_token` (`session_id`);--> statement-breakpoint
CREATE INDEX `step_up_token_expires_idx` ON `step_up_token` (`expires_at`);