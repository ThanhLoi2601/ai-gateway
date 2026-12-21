CREATE TABLE `model_aliases` (
	`alias` text PRIMARY KEY NOT NULL,
	`targets_json` text NOT NULL,
	`description` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `providers` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text NOT NULL,
	`type` text NOT NULL,
	`base_url` text NOT NULL,
	`default_headers_json` text,
	`supports_stream_include_usage` integer DEFAULT 1 NOT NULL,
	`preset_id` text,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `provider_credentials` ADD `key_hint` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `usage_logs` ADD `source` text DEFAULT 'api' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_usage_source_created` ON `usage_logs` (`source`,`created_at`);