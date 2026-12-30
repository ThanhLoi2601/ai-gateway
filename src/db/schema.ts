import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const virtualKeys = sqliteTable('virtual_keys', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  keyPrefix: text('key_prefix').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  allowedModelsJson: text('allowed_models_json'),
  rateLimitRpm: integer('rate_limit_rpm'),
  monthlyBudgetUsd: real('monthly_budget_usd'),
  isActive: integer('is_active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  revokedAt: integer('revoked_at'),
  lastUsedAt: integer('last_used_at'),
});

export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  type: text('type').notNull(),
  baseUrl: text('base_url').notNull(),
  defaultHeadersJson: text('default_headers_json'),
  supportsStreamIncludeUsage: integer('supports_stream_include_usage').notNull().default(1),
  timeoutMs: integer('timeout_ms'),
  presetId: text('preset_id'),
  isActive: integer('is_active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const modelAliases = sqliteTable('model_aliases', {
  alias: text('alias').primaryKey(),
  targetsJson: text('targets_json').notNull(),
  description: text('description'),
  isActive: integer('is_active').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const providerCredentials = sqliteTable(
  'provider_credentials',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull(),
    label: text('label').notNull(),
    encryptedSecret: text('encrypted_secret').notNull(),
    keyHint: text('key_hint').notNull().default(''),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_provider_credentials_provider_label').on(table.providerId, table.label),
  ],
);

export const modelPricing = sqliteTable(
  'model_pricing',
  {
    id: text('id').primaryKey(),
    providerType: text('provider_type').notNull(),
    modelPattern: text('model_pattern').notNull(),
    inputPer1mUsd: real('input_per_1m_usd').notNull(),
    outputPer1mUsd: real('output_per_1m_usd').notNull(),
    cacheReadPer1mUsd: real('cache_read_per_1m_usd').notNull().default(0),
    cacheWritePer1mUsd: real('cache_write_per_1m_usd').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_model_pricing_type_pattern').on(table.providerType, table.modelPattern),
  ],
);

export const usageLogs = sqliteTable(
  'usage_logs',
  {
    id: text('id').primaryKey(),
    requestId: text('request_id').notNull(),
    virtualKeyId: text('virtual_key_id')
      .notNull()
      .references(() => virtualKeys.id),
    requestedModel: text('requested_model').notNull(),
    resolvedProvider: text('resolved_provider').notNull(),
    resolvedModel: text('resolved_model').notNull(),
    credentialLabel: text('credential_label'),
    isStream: integer('is_stream').notNull(),
    statusCode: integer('status_code').notNull(),
    errorCode: text('error_code'),
    fallbackCount: integer('fallback_count').notNull().default(0),
    latencyMs: integer('latency_ms').notNull(),
    ttftMs: integer('ttft_ms'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    costUsd: real('cost_usd').notNull().default(0),
    source: text('source').notNull().default('api'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('idx_usage_created_at').on(table.createdAt),
    index('idx_usage_vkey_created').on(table.virtualKeyId, table.createdAt),
    index('idx_usage_provider_model').on(table.resolvedProvider, table.resolvedModel),
    index('idx_usage_source_created').on(table.source, table.createdAt),
  ],
);

export type VirtualKeyRow = typeof virtualKeys.$inferSelect;
export type NewVirtualKeyRow = typeof virtualKeys.$inferInsert;
export type ProviderRow = typeof providers.$inferSelect;
export type NewProviderRow = typeof providers.$inferInsert;
export type ModelAliasRow = typeof modelAliases.$inferSelect;
export type NewModelAliasRow = typeof modelAliases.$inferInsert;
export type ProviderCredentialRow = typeof providerCredentials.$inferSelect;
export type NewProviderCredentialRow = typeof providerCredentials.$inferInsert;
export type ModelPricingRow = typeof modelPricing.$inferSelect;
export type UsageLogRow = typeof usageLogs.$inferSelect;
