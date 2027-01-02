import { z } from 'zod';
import { parseEncryptionKey } from '../security/crypto.js';

function parseOptionalBooleanEnv(v: unknown): unknown {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v === 'boolean') {
    return v;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim().toLowerCase();
    if (trimmed === '') {
      return undefined;
    }
    if (trimmed === 'true' || trimmed === '1') {
      return true;
    }
    if (trimmed === 'false' || trimmed === '0') {
      return false;
    }
  }
  return v;
}

export const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_PATH: z.string().min(1).default('./data/gateway.sqlite'),
  CONFIG_PATH: z.preprocess((v) => {
    if (typeof v !== 'string') {
      return v;
    }
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().min(1).default('./config/gateway.yaml')),
  ADMIN_MASTER_KEY: z.string().trim().min(32, 'ADMIN_MASTER_KEY must be at least 32 characters'),
  LOG_RETENTION_DAYS: z.preprocess((v) => {
    if (typeof v !== 'string') {
      return v;
    }
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.coerce.number().int().min(0).max(3650).optional()),
  COOKIE_SECURE: z.preprocess(parseOptionalBooleanEnv, z.boolean().optional()),
  TRUST_PROXY: z.preprocess(parseOptionalBooleanEnv, z.boolean().optional()),
  CLI_BRIDGE_URL: z.preprocess(
    (v) => {
      if (typeof v !== 'string') {
        return v;
      }
      const trimmed = v.trim();
      return trimmed === '' ? undefined : trimmed;
    },
    z
      .string()
      .url()
      .refine(
        (value) => {
          try {
            const protocol = new URL(value).protocol;
            return protocol === 'http:' || protocol === 'https:';
          } catch {
            return false;
          }
        },
        { message: 'CLI_BRIDGE_URL must use http:// or https:// protocol' },
      )
      .optional(),
  ),
  CLI_BRIDGE_API_KEY: z.preprocess((v) => {
    if (typeof v !== 'string') {
      return v;
    }
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  }, z.string().min(1).optional()),
  ENCRYPTION_MASTER_KEY: z.preprocess(
    (v) => {
      if (typeof v !== 'string') {
        return v;
      }
      const trimmed = v.trim();
      return trimmed === '' ? undefined : trimmed;
    },
    z
      .string()
      .optional()
      .superRefine((value, ctx) => {
        if (value === undefined) {
          return;
        }
        try {
          parseEncryptionKey(value);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : 'Invalid ENCRYPTION_MASTER_KEY',
          });
        }
      }),
  ),
});

export const providerTypeSchema = z.enum(['openai', 'anthropic', 'gemini', 'openai_compat']);

export const providerKeySchema = z.object({
  label: z.string().min(1),
  apiKey: z.string().min(1),
});

export const providerIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'provider id must match ^[a-z0-9][a-z0-9_-]{0,63}$');

export const httpUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === 'http:' || protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'baseUrl must use http:// or https:// protocol' },
  );

export const PROVIDER_TIMEOUT_MIN_MS = 1000;
export const PROVIDER_TIMEOUT_MAX_MS = 600000;

export const providerTimeoutMsSchema = z
  .number()
  .int('timeoutMs must be an integer')
  .min(PROVIDER_TIMEOUT_MIN_MS, `timeoutMs must be at least ${PROVIDER_TIMEOUT_MIN_MS}ms`)
  .max(PROVIDER_TIMEOUT_MAX_MS, `timeoutMs must be at most ${PROVIDER_TIMEOUT_MAX_MS}ms`);

export const providerConfigSchema = z.object({
  type: providerTypeSchema,
  baseUrl: httpUrlSchema,
  supportsStreamIncludeUsage: z.boolean().optional(),
  defaultHeaders: z.record(z.string(), z.string()).optional(),
  timeoutMs: providerTimeoutMsSchema.optional(),
  keys: z.array(providerKeySchema).min(1),
});

export const aliasTargetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

export const aliasConfigSchema = z.object({
  targets: z.array(aliasTargetSchema).min(1),
});

export const serverConfigSchema = z
  .object({
    requestTimeoutMs: z.number().int().positive().default(120000),
    connectTimeoutMs: z.number().int().positive().default(60000),
    defaultMaxTokens: z.number().int().positive().default(4096),
  })
  .default({});

export const resilienceConfigSchema = z
  .object({
    rateLimitCooldownMs: z.number().int().positive().default(30000),
    maxCooldownMs: z.number().int().positive().default(300000),
    consecutiveErrorsToTrip: z.number().int().positive().default(3),
    circuitOpenMs: z.number().int().positive().default(30000),
  })
  .default({});

export const logsConfigSchema = z
  .object({
    retentionDays: z.number().int().min(0).max(3650).optional(),
  })
  .optional();

export const gatewayConfigSchema = z
  .object({
    server: serverConfigSchema,
    resilience: resilienceConfigSchema,
    logs: logsConfigSchema,
    providers: z.record(z.string().min(1), providerConfigSchema).default({}),
    aliases: z.record(z.string().min(1), aliasConfigSchema).default({}),
    allowDirectProviderPrefix: z.boolean().default(true),
  })
  .superRefine((config, ctx) => {
    if (config.resilience.maxCooldownMs < config.resilience.rateLimitCooldownMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resilience', 'maxCooldownMs'],
        message: 'maxCooldownMs must be greater than or equal to rateLimitCooldownMs',
      });
    }

    for (const [providerId, provider] of Object.entries(config.providers)) {
      const seenLabels = new Set<string>();
      for (let i = 0; i < provider.keys.length; i += 1) {
        const key = provider.keys[i];
        if (!key) {
          continue;
        }
        if (seenLabels.has(key.label)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['providers', providerId, 'keys', i, 'label'],
            message: `Duplicate key label "${key.label}" in provider "${providerId}"`,
          });
        }
        seenLabels.add(key.label);
      }
    }

    for (const [aliasName, alias] of Object.entries(config.aliases)) {
      for (let i = 0; i < alias.targets.length; i += 1) {
        const target = alias.targets[i];
        if (!target) {
          continue;
        }
        if (!Object.hasOwn(config.providers, target.provider)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['aliases', aliasName, 'targets', i, 'provider'],
            message: `Unknown provider "${target.provider}" referenced by alias "${aliasName}"`,
          });
        }
      }
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;
export type ProviderType = z.infer<typeof providerTypeSchema>;
export type ProviderKeyConfig = z.infer<typeof providerKeySchema>;
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type AliasTargetConfig = z.infer<typeof aliasTargetSchema>;
export type AliasConfig = z.infer<typeof aliasConfigSchema>;
export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export interface AppConfig {
  env: EnvConfig;
  gateway: GatewayConfig;
}

export function createDefaultGatewayConfig(): GatewayConfig {
  return gatewayConfigSchema.parse({});
}
