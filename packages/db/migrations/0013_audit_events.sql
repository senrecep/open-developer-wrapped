CREATE TABLE `audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`ts` text NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text,
	`actor_tombstone` text,
	`action` text NOT NULL,
	`target_kind` text,
	`target_id` text,
	`target_tombstone` text,
	`outcome` text NOT NULL,
	`finished_at` text,
	`request_id` text,
	`ip_hash` text,
	`user_agent_class` text NOT NULL,
	`detail_json` text,
	CONSTRAINT "audit_events_actor_kind_check" CHECK("audit_events"."actor_kind" IN ('owner','user','anonymous','system')),
	CONSTRAINT "audit_events_outcome_check" CHECK("audit_events"."outcome" IN ('started','ok','denied','error')),
	CONSTRAINT "audit_events_user_agent_class_check" CHECK("audit_events"."user_agent_class" IN ('browser','bot','cli','unknown')),
	CONSTRAINT "audit_events_detail_check" CHECK("audit_events"."detail_json" IS NULL OR json_valid("audit_events"."detail_json")),
	CONSTRAINT "audit_events_instants_check" CHECK(("audit_events"."ts" IS NULL OR "audit_events"."ts" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z') AND ("audit_events"."finished_at" IS NULL OR "audit_events"."finished_at" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `audit_events_ts_idx` ON `audit_events` (`ts`,`id`);--> statement-breakpoint
CREATE INDEX `audit_events_action_ts_idx` ON `audit_events` (`action`,`ts`);--> statement-breakpoint
CREATE INDEX `audit_events_actor_idx` ON `audit_events` (`actor_id`);--> statement-breakpoint
CREATE TABLE `audit_ip_raw` (
	`event_id` text PRIMARY KEY NOT NULL,
	`ts` text NOT NULL,
	`ip` text NOT NULL,
	CONSTRAINT "audit_ip_raw_instants_check" CHECK(("audit_ip_raw"."ts" IS NULL OR "audit_ip_raw"."ts" GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'))
);
--> statement-breakpoint
CREATE INDEX `audit_ip_raw_ts_idx` ON `audit_ip_raw` (`ts`);--> statement-breakpoint
CREATE TRIGGER `audit_events_no_replace` BEFORE INSERT ON `audit_events` FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM `audit_events` WHERE `id` = NEW.`id`)
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_no_update` BEFORE UPDATE ON `audit_events` FOR EACH ROW
WHEN NOT (
  NEW.`id` IS OLD.`id` AND NEW.`ts` IS OLD.`ts` AND NEW.`action` IS OLD.`action`
  AND NEW.`target_kind` IS OLD.`target_kind` AND NEW.`request_id` IS OLD.`request_id` AND NEW.`ip_hash` IS OLD.`ip_hash`
  AND NEW.`user_agent_class` IS OLD.`user_agent_class` AND NEW.`detail_json` IS OLD.`detail_json`
  AND (
    (
      OLD.`outcome` = 'started' AND NEW.`outcome` IN ('ok', 'denied', 'error') AND NEW.`finished_at` IS NOT NULL
      AND NEW.`actor_tombstone` IS OLD.`actor_tombstone` AND NEW.`target_tombstone` IS OLD.`target_tombstone`
      AND (NEW.`actor_id` IS OLD.`actor_id` OR (OLD.`actor_id` IS NULL AND OLD.`actor_tombstone` IS NULL AND OLD.`actor_kind` = 'anonymous'))
      AND (
        NEW.`actor_kind` IS OLD.`actor_kind`
        OR (OLD.`actor_kind` = 'anonymous' AND OLD.`actor_id` IS NULL AND NEW.`actor_kind` IN ('owner', 'user'))
      )
      AND (NEW.`target_id` IS OLD.`target_id` OR (OLD.`target_id` IS NULL AND OLD.`target_tombstone` IS NULL))
    )
    OR (
      odw_audit_guard() IS 'anonymise' AND NEW.`outcome` IS OLD.`outcome` AND NEW.`finished_at` IS OLD.`finished_at`
      AND NEW.`actor_kind` IS OLD.`actor_kind`
      AND (
        (NEW.`actor_id` IS OLD.`actor_id` AND NEW.`actor_tombstone` IS OLD.`actor_tombstone`)
        OR (OLD.`actor_id` IS NOT NULL AND OLD.`actor_tombstone` IS NULL AND NEW.`actor_id` IS NULL AND NEW.`actor_tombstone` IS NOT NULL)
      )
      AND (
        (NEW.`target_id` IS OLD.`target_id` AND NEW.`target_tombstone` IS OLD.`target_tombstone`)
        OR (OLD.`target_kind` = 'user' AND OLD.`target_id` IS NOT NULL AND OLD.`target_tombstone` IS NULL AND NEW.`target_id` IS NULL AND NEW.`target_tombstone` IS NOT NULL)
      )
    )
  )
)
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_no_delete` BEFORE DELETE ON `audit_events` FOR EACH ROW
WHEN NOT (substr(coalesce(odw_audit_guard(), ''), 1, 7) = 'retain:' AND OLD.`ts` < substr(odw_audit_guard(), 8))
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
