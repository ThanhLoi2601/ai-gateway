CREATE TABLE `model_pricing` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_type` text NOT NULL,
	`model_pattern` text NOT NULL,
	`input_per_1m_usd` real NOT NULL,
	`output_per_1m_usd` real NOT NULL,
	`cache_read_per_1m_usd` real DEFAULT 0 NOT NULL,
	`cache_write_per_1m_usd` real DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `provider_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`label` text NOT NULL,
	`encrypted_secret` text NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `usage_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`virtual_key_id` text NOT NULL,
	`requested_model` text NOT NULL,
	`resolved_provider` text NOT NULL,
	`resolved_model` text NOT NULL,
	`credential_label` text,
	`is_stream` integer NOT NULL,
	`status_code` integer NOT NULL,
	`error_code` text,
	`fallback_count` integer DEFAULT 0 NOT NULL,
	`latency_ms` integer NOT NULL,
	`ttft_ms` integer,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`virtual_key_id`) REFERENCES `virtual_keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_usage_created_at` ON `usage_logs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_usage_vkey_created` ON `usage_logs` (`virtual_key_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_usage_provider_model` ON `usage_logs` (`resolved_provider`,`resolved_model`);--> statement-breakpoint
CREATE TABLE `virtual_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`key_prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`allowed_models_json` text,
	`rate_limit_rpm` integer,
	`monthly_budget_usd` real,
	`is_active` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `virtual_keys_key_hash_unique` ON `virtual_keys` (`key_hash`);