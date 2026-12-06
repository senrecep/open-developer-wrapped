ALTER TABLE `report_snapshot` ADD `config_json` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `report_snapshot` ADD `schema_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `report_snapshot` ADD `digest` text DEFAULT '' NOT NULL;