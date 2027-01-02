import { z } from 'zod';
import { ConfigError } from '../config/loader.js';
import {
  type AliasTargetConfig,
  type GatewayConfig,
  type ProviderConfig,
  type ProviderType,
  aliasTargetSchema,
  providerTypeSchema,
} from '../config/schema.js';
import type { AppDatabase } from '../db/client.js';
import {
  type ModelAliasRow,
  type ProviderCredentialRow,
  type ProviderRow,
  modelAliases,
  modelPricing,
  providerCredentials,
  providers,
} from '../db/schema.js';
import { decryptSecret } from '../security/crypto.js';
import type { Logger } from '../security/redaction.js';
import { KeyPool, type KeyPoolKeyConfig, type KeyPoolProviderConfig } from './key-pool.js';
import { DEFAULT_MODEL_PRICING, PricingCatalog } from './pricing.js';
import { GatewayRouter } from './router.js';

export type ConfigSource = 'yaml' | 'db' | 'override';

export interface EffectiveProviderConfig {
  id: string;
  displayName: string;
  type: ProviderType;
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  supportsStreamIncludeUsage: boolean;
  timeoutMs: number | null;
  presetId: string | null;
  isActive: boolean;
  source: ConfigSource;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface EffectiveAliasConfig {
  alias: string;
  targets: AliasTargetConfig[];
  description: string | null;
  isActive: boolean;
  source: ConfigSource;
  createdAt: number | null;
  updatedAt: number | null;
}

export interface RuntimeSnapshot {
  version: number;
  providers: Map<string, EffectiveProviderConfig>;
  allProviders: Map<string, EffectiveProviderConfig>;
  allAliases: Map<string, EffectiveAliasConfig>;
  gatewayConfig: GatewayConfig;
  router: GatewayRouter;
  keyPool: KeyPool;
  pricingCatalog: PricingCatalog;
  loadedAt: number;
}

export interface GatewayRuntimeOptions {
  db: AppDatabase;
  yamlBaseline: GatewayConfig;
  encryptionMasterKey?: string;
  logger?: Logger;
  now?: () => number;
  initialKeyPool?: KeyPool;
}

const headersRecordSchema = z.record(z.string(), z.string());
const aliasTargetsArraySchema = z.array(aliasTargetSchema).min(1);

function parseDefaultHeadersJson(
  providerId: string,
  json: string | null,
): Record<string, string> | undefined {
  if (json === null || json.trim().length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new ConfigError(`Invalid default_headers_json for provider "${providerId}"`, {
      cause: error,
    });
  }
  const result = headersRecordSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(`Invalid default_headers_json schema for provider "${providerId}"`);
  }
  return result.data;
}

function parseProviderType(providerId: string, rawType: string): ProviderType {
  const result = providerTypeSchema.safeParse(rawType);
  if (!result.success) {
    throw new ConfigError(`Invalid provider type "${rawType}" for provider "${providerId}"`);
  }
  return result.data;
}

function parseAliasTargetsJson(alias: string, json: string): AliasTargetConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new ConfigError(`Invalid targets_json for alias "${alias}"`, { cause: error });
  }
  const result = aliasTargetsArraySchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(`Invalid targets_json schema for alias "${alias}"`);
  }
  return result.data;
}

export class GatewayRuntime {
  private readonly db: AppDatabase;
  private readonly yamlBaseline: GatewayConfig;
  private readonly encryptionMasterKey?: string;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private snapshot: RuntimeSnapshot;
  private versionCounter = 0;

  constructor(options: GatewayRuntimeOptions) {
    this.db = options.db;
    this.yamlBaseline = options.yamlBaseline;
    this.encryptionMasterKey = options.encryptionMasterKey;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.snapshot = this.buildSnapshot(undefined, options.initialKeyPool);
  }

  getSnapshot(): RuntimeSnapshot {
    return this.snapshot;
  }

  getYamlBaseline(): GatewayConfig {
    return this.yamlBaseline;
  }

  getEncryptionMasterKey(): string | undefined {
    return this.encryptionMasterKey;
  }

  hasEncryptionKey(): boolean {
    return this.encryptionMasterKey !== undefined && this.encryptionMasterKey.length > 0;
  }

  reloadFromDb(): RuntimeSnapshot {
    const nextSnapshot = this.buildSnapshot(this.snapshot.keyPool);
    this.snapshot = nextSnapshot;
    return nextSnapshot;
  }

  private buildSnapshot(previousPool?: KeyPool, injectedInitialPool?: KeyPool): RuntimeSnapshot {
    const dbProviderRows = this.db.select().from(providers).all();
    const dbCredRows = this.db.select().from(providerCredentials).all();
    const dbAliasRows = this.db.select().from(modelAliases).all();
    const dbPricingRows = this.db.select().from(modelPricing).all();

    const dbProvidersById = new Map<string, ProviderRow>();
    for (const row of dbProviderRows) {
      dbProvidersById.set(row.id, row);
    }

    const dbCredsByProvider = new Map<string, ProviderCredentialRow[]>();
    for (const row of dbCredRows) {
      const existing = dbCredsByProvider.get(row.providerId);
      if (existing) {
        existing.push(row);
      } else {
        dbCredsByProvider.set(row.providerId, [row]);
      }
    }

    const dbAliasesByName = new Map<string, ModelAliasRow>();
    for (const row of dbAliasRows) {
      dbAliasesByName.set(row.alias, row);
    }

    // 1. Decrypt all active DB credentials first (fail-fast if ENCRYPTION_MASTER_KEY is missing/wrong).
    const decryptedActiveById = new Map<string, string>();
    for (const row of dbCredRows) {
      if (row.isActive !== 1) {
        continue;
      }
      if (!this.encryptionMasterKey) {
        throw new ConfigError(
          `Active provider credential "${row.providerId}/${row.label}" exists in SQLite, but ENCRYPTION_MASTER_KEY is not configured`,
        );
      }
      try {
        decryptedActiveById.set(
          row.id,
          decryptSecret(row.encryptedSecret, this.encryptionMasterKey),
        );
      } catch (error) {
        throw new ConfigError(
          `Failed to decrypt active provider credential "${row.providerId}/${row.label}" — check ENCRYPTION_MASTER_KEY`,
          { cause: error },
        );
      }
    }

    // 2. Merge providers (DB overrides YAML by id).
    const allProviders = new Map<string, EffectiveProviderConfig>();
    const activeProviders = new Map<string, EffectiveProviderConfig>();
    const providerIds = new Set<string>([
      ...Object.keys(this.yamlBaseline.providers),
      ...dbProvidersById.keys(),
    ]);

    for (const id of providerIds) {
      const yamlProvider = Object.hasOwn(this.yamlBaseline.providers, id)
        ? this.yamlBaseline.providers[id]
        : undefined;
      const dbRow = dbProvidersById.get(id);

      let effective: EffectiveProviderConfig;
      if (dbRow) {
        const parsedType = parseProviderType(dbRow.id, dbRow.type);
        const parsedHeaders = parseDefaultHeadersJson(dbRow.id, dbRow.defaultHeadersJson);
        effective = {
          id: dbRow.id,
          displayName: dbRow.displayName,
          type: parsedType,
          baseUrl: dbRow.baseUrl,
          defaultHeaders: parsedHeaders,
          supportsStreamIncludeUsage: dbRow.supportsStreamIncludeUsage === 1,
          timeoutMs: dbRow.timeoutMs ?? null,
          presetId: dbRow.presetId ?? null,
          isActive: dbRow.isActive === 1,
          source: yamlProvider ? 'override' : 'db',
          createdAt: dbRow.createdAt,
          updatedAt: dbRow.updatedAt,
        };
      } else if (yamlProvider) {
        effective = {
          id,
          displayName: id,
          type: yamlProvider.type,
          baseUrl: yamlProvider.baseUrl,
          defaultHeaders: yamlProvider.defaultHeaders
            ? { ...yamlProvider.defaultHeaders }
            : undefined,
          supportsStreamIncludeUsage: yamlProvider.supportsStreamIncludeUsage ?? true,
          timeoutMs: yamlProvider.timeoutMs ?? null,
          presetId: null,
          isActive: true,
          source: 'yaml',
          createdAt: null,
          updatedAt: null,
        };
      } else {
        continue;
      }

      allProviders.set(id, effective);
      if (effective.isActive) {
        activeProviders.set(id, effective);
      }
    }

    // 3. Merge credentials per active provider (DB overrides YAML by (provider_id, label)).
    const keyPoolProviders: Record<string, KeyPoolProviderConfig> = {};
    const gatewayProviders: Record<string, ProviderConfig> = {};

    for (const [providerId, provider] of activeProviders.entries()) {
      const yamlProvider = Object.hasOwn(this.yamlBaseline.providers, providerId)
        ? this.yamlBaseline.providers[providerId]
        : undefined;
      const dbRowsForProvider = dbCredsByProvider.get(providerId) ?? [];

      const mergedByLabel = new Map<string, KeyPoolKeyConfig | null>();
      if (yamlProvider) {
        for (const key of yamlProvider.keys) {
          mergedByLabel.set(key.label, {
            runtimeId: `yaml:${providerId}:${key.label}`,
            label: key.label,
            apiKey: key.apiKey,
          });
        }
      }

      for (const row of dbRowsForProvider) {
        if (row.isActive !== 1) {
          // Inactive DB override suppresses matching YAML key and excludes DB key from KeyPool.
          mergedByLabel.set(row.label, null);
          continue;
        }
        const apiKey = decryptedActiveById.get(row.id);
        if (apiKey === undefined) {
          mergedByLabel.set(row.label, null);
          continue;
        }
        mergedByLabel.set(row.label, {
          runtimeId: `db:${row.id}`,
          label: row.label,
          apiKey,
        });
      }

      const activeKeys: KeyPoolKeyConfig[] = [];
      for (const entry of mergedByLabel.values()) {
        if (entry !== null) {
          activeKeys.push(entry);
        }
      }

      keyPoolProviders[providerId] = {
        type: provider.type,
        keys: activeKeys,
      };
      gatewayProviders[providerId] = {
        type: provider.type,
        baseUrl: provider.baseUrl,
        supportsStreamIncludeUsage: provider.supportsStreamIncludeUsage,
        defaultHeaders: provider.defaultHeaders ? { ...provider.defaultHeaders } : undefined,
        ...(provider.timeoutMs !== null ? { timeoutMs: provider.timeoutMs } : {}),
        keys: activeKeys.map((k) => ({ label: k.label, apiKey: k.apiKey })),
      };
    }

    // 4. Merge model aliases (DB overrides YAML by alias).
    const allAliases = new Map<string, EffectiveAliasConfig>();
    const gatewayAliases: GatewayConfig['aliases'] = {};
    const aliasNames = new Set<string>([
      ...Object.keys(this.yamlBaseline.aliases),
      ...dbAliasesByName.keys(),
    ]);

    for (const aliasName of aliasNames) {
      const yamlAlias = Object.hasOwn(this.yamlBaseline.aliases, aliasName)
        ? this.yamlBaseline.aliases[aliasName]
        : undefined;
      const dbRow = dbAliasesByName.get(aliasName);

      let effective: EffectiveAliasConfig;
      if (dbRow) {
        const targets = parseAliasTargetsJson(dbRow.alias, dbRow.targetsJson);
        effective = {
          alias: dbRow.alias,
          targets,
          description: dbRow.description ?? null,
          isActive: dbRow.isActive === 1,
          source: yamlAlias ? 'override' : 'db',
          createdAt: dbRow.createdAt,
          updatedAt: dbRow.updatedAt,
        };
      } else if (yamlAlias) {
        effective = {
          alias: aliasName,
          targets: yamlAlias.targets.map((target) => ({ ...target })),
          description: null,
          isActive: true,
          source: 'yaml',
          createdAt: null,
          updatedAt: null,
        };
      } else {
        continue;
      }

      allAliases.set(aliasName, effective);
      if (effective.isActive) {
        gatewayAliases[aliasName] = {
          targets: effective.targets.map((target) => ({ ...target })),
        };
      }
    }

    const gatewayConfig: GatewayConfig = {
      server: { ...this.yamlBaseline.server },
      resilience: { ...this.yamlBaseline.resilience },
      providers: gatewayProviders,
      aliases: gatewayAliases,
      allowDirectProviderPrefix: this.yamlBaseline.allowDirectProviderPrefix,
    };

    const useInjectedInitialPool =
      injectedInitialPool !== undefined && dbProviderRows.length === 0 && dbCredRows.length === 0;

    const keyPool = useInjectedInitialPool
      ? injectedInitialPool
      : new KeyPool({
          providers: keyPoolProviders,
          resilience: this.yamlBaseline.resilience,
          logger: this.logger,
          now: this.now,
          previousPool,
        });

    const loadedAt = this.now();
    const router = new GatewayRouter(gatewayConfig, Math.floor(loadedAt / 1000));
    const pricingCatalog = new PricingCatalog(dbPricingRows, DEFAULT_MODEL_PRICING);
    this.versionCounter += 1;

    return {
      version: this.versionCounter,
      providers: activeProviders,
      allProviders,
      allAliases,
      gatewayConfig,
      router,
      keyPool,
      pricingCatalog,
      loadedAt,
    };
  }
}
