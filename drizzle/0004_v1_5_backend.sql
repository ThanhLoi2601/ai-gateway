ALTER TABLE `virtual_keys` ADD `rpm_limit` integer;
--> statement-breakpoint
ALTER TABLE `virtual_keys` ADD `max_usd_per_day` real;
--> statement-breakpoint
ALTER TABLE `virtual_keys` ADD `max_usd_per_month` real;
--> statement-breakpoint
UPDATE `virtual_keys` SET `rpm_limit` = `rate_limit_rpm` WHERE `rpm_limit` IS NULL AND `rate_limit_rpm` IS NOT NULL;
--> statement-breakpoint
UPDATE `virtual_keys` SET `max_usd_per_month` = `monthly_budget_usd` WHERE `max_usd_per_month` IS NULL AND `monthly_budget_usd` IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `usage_logs` ADD `trace_json` text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `gateway_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `__new_model_pricing` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_pattern` text NOT NULL,
	`model_pattern` text NOT NULL,
	`input_per_1m` real NOT NULL,
	`output_per_1m` real NOT NULL,
	`cache_read_per_1m` real DEFAULT 0 NOT NULL,
	`cache_write_per_1m` real DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_model_pricing` (`id`, `provider_pattern`, `model_pattern`, `input_per_1m`, `output_per_1m`, `cache_read_per_1m`, `cache_write_per_1m`, `is_active`, `updated_at`)
SELECT `id`, `provider_type`, `model_pattern`, `input_per_1m_usd`, `output_per_1m_usd`, `cache_read_per_1m_usd`, `cache_write_per_1m_usd`, 1, `updated_at`
FROM `model_pricing`;
--> statement-breakpoint
DROP TABLE `model_pricing`;
--> statement-breakpoint
ALTER TABLE `__new_model_pricing` RENAME TO `model_pricing`;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_pricing_pattern` ON `model_pricing` (`provider_pattern`,`model_pattern`);
