import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { ANTHROPIC_VERSION } from '../adapters/upstream/anthropic.js';
import {
  MAX_ERROR_BODY_BYTES,
  isRecord,
  mergeHeaders,
  readTextCapped,
} from '../adapters/upstream/http-utils.js';
import {
  type ProviderType,
  aliasTargetSchema,
  httpUrlSchema,
  providerIdSchema,
  providerTimeoutMsSchema,
  providerTypeSchema,
} from '../config/schema.js';
import type { BudgetGuard } from '../core/budget-guard.js';
import type { GatewayExecutor } from '../core/executor.js';
import type { CredentialHealthSnapshot, KeyPool } from '../core/key-pool.js';
import { PROVIDER_PRESETS } from '../core/presets.js';
import type { SlidingWindowRateLimiter } from '../core/rate-limiter.js';
import type {
  ConfigSource,
  EffectiveProviderConfig,
  GatewayRuntime,
  RuntimeSnapshot,
} from '../core/runtime.js';
import type { AppDatabase } from '../db/client.js';
import {
  type LogRetentionService,
  MAX_LOG_RETENTION_DAYS,
  PruneInProgressError,
} from '../db/retention.js';
import { modelAliases, modelPricing, providerCredentials, providers } from '../db/schema.js';
import type { UsageSource } from '../db/usage-queue.js';
import {
  type UsageStatusFilter,
  getUsageLogById,
  queryUsageLogs,
  queryUsageSummary,
} from '../db/usage.js';
import {
  createVirtualKey,
  listVirtualKeys,
  revokeVirtualKey,
  updateVirtualKey,
} from '../db/virtual-keys.js';
import { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import type { GatewayVariables } from '../middleware/virtual-key-auth.js';
import type { LoginRateLimiter } from '../security/admin-session.js';
import { decryptSecret, encryptSecret, formatKeyHint } from '../security/crypto.js';
import { redactStringWithSecrets } from '../security/redaction.js';
import { createAdminAuthRoutes } from './admin-auth.js';
import { handlePlaygroundChat } from './admin-playground.js';
import { sendErrorResponse } from './http-errors.js';

const DEFAULT_CREDENTIAL_TEST_TIMEOUT_MS = 10000;

const createVirtualKeyBodySchema = z.object({
  name: z.string().trim().min(1, 'name must not be empty').max(128),
  allowedModels: z.array(z.string().trim().min(1)).nullable().optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  maxUsdPerDay: z.number().finite().positive().nullable().optional(),
  maxUsdPerMonth: z.number().finite().positive().nullable().optional(),
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  monthlyBudgetUsd: z.number().finite().nonnegative().nullable().optional(),
});

const patchVirtualKeyBodySchema = z.object({
  name: z.string().trim().min(1, 'name must not be empty').max(128).optional(),
  allowedModels: z.array(z.string().trim().min(1)).nullable().optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  maxUsdPerDay: z.number().finite().positive().nullable().optional(),
  maxUsdPerMonth: z.number().finite().positive().nullable().optional(),
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  monthlyBudgetUsd: z.number().finite().nonnegative().nullable().optional(),
  isActive: z.boolean().optional(),
});

const patchRetentionBodySchema = z.object({
  retentionDays: z.number().int().min(0).max(MAX_LOG_RETENTION_DAYS),
});

const pruneLogsBodySchema = z
  .object({
    retentionDays: z.number().int().min(0).max(MAX_LOG_RETENTION_DAYS).optional(),
    dryRun: z.boolean().optional().default(false),
  })
  .optional()
  .default({});

const providerPatternSchema = z
  .string()
  .trim()
  .refine(
    (value) => value === '*' || /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value),
    'providerPattern must be "*" or a valid provider id/type',
  );

const modelPatternSchema = z
  .string()
  .trim()
  .min(1, 'modelPattern must not be empty')
  .max(128)
  .refine(
    (value) =>
      !/\s/.test(value) && (!value.includes('*') || value.indexOf('*') === value.length - 1),
    'modelPattern must not contain whitespace and may only use "*" as a trailing wildcard',
  );

const pricePer1mSchema = z.number().finite().nonnegative();

const createPricingBodySchema = z.object({
  providerPattern: providerPatternSchema,
  modelPattern: modelPatternSchema,
  inputPer1m: pricePer1mSchema,
  outputPer1m: pricePer1mSchema,
  cacheReadPer1m: pricePer1mSchema.optional().default(0),
  cacheWritePer1m: pricePer1mSchema.optional().default(0),
  isActive: z.boolean().optional().default(true),
});

const patchPricingBodySchema = z.object({
  inputPer1m: pricePer1mSchema.optional(),
  outputPer1m: pricePer1mSchema.optional(),
  cacheReadPer1m: pricePer1mSchema.optional(),
  cacheWritePer1m: pricePer1mSchema.optional(),
  isActive: z.boolean().optional(),
});

const createProviderBodySchema = z.object({
  id: providerIdSchema,
  displayName: z.string().trim().min(1, 'displayName must not be empty').max(128),
  type: providerTypeSchema,
  baseUrl: httpUrlSchema,
  defaultHeaders: z.record(z.string(), z.string()).nullable().optional(),
  supportsStreamIncludeUsage: z.boolean().optional().default(true),
  timeoutMs: providerTimeoutMsSchema.nullable().optional(),
  presetId: z.string().trim().min(1).max(64).nullable().optional(),
  isActive: z.boolean().optional().default(true),
});

const patchProviderBodySchema = z.object({
  displayName: z.string().trim().min(1, 'displayName must not be empty').max(128).optional(),
  type: providerTypeSchema.optional(),
  baseUrl: httpUrlSchema.optional(),
  defaultHeaders: z.record(z.string(), z.string()).nullable().optional(),
  supportsStreamIncludeUsage: z.boolean().optional(),
  timeoutMs: providerTimeoutMsSchema.nullable().optional(),
  presetId: z.string().trim().min(1).max(64).nullable().optional(),
  isActive: z.boolean().optional(),
});

const createCredentialBodySchema = z.object({
  providerId: z.string().trim().min(1, 'providerId must not be empty'),
  label: z.string().trim().min(1, 'label must not be empty').max(128),
  apiKey: z.string().min(1, 'apiKey must not be empty'),
  isActive: z.boolean().optional().default(true),
});

const patchCredentialBodySchema = z.object({
  label: z.string().trim().min(1, 'label must not be empty').max(128).optional(),
  apiKey: z.string().min(1, 'apiKey must not be empty').optional(),
  isActive: z.boolean().optional(),
});

const createAliasBodySchema = z.object({
  alias: z.string().trim().min(1, 'alias must not be empty').max(128),
  targets: z.array(aliasTargetSchema).min(1, 'targets must contain at least one target'),
  description: z.string().max(512).nullable().optional(),
  isActive: z.boolean().optional().default(true),
});

const patchAliasBodySchema = z.object({
  targets: z.array(aliasTargetSchema).min(1, 'targets must contain at least one target').optional(),
  description: z.string().max(512).nullable().optional(),
  isActive: z.boolean().optional(),
});

export interface AdminRoutesOptions {
  db: AppDatabase;
  adminMasterKey: string;
  cookieSecure?: boolean;
  trustProxy?: boolean;
  rateLimiter?: LoginRateLimiter;
  vkeyRateLimiter?: SlidingWindowRateLimiter;
  budgetGuard?: BudgetGuard;
  logRetention?: LogRetentionService;
  now?: () => number;
  runtime?: GatewayRuntime;
  keyPool?: KeyPool;
  executor?: GatewayExecutor;
  fetchImpl?: typeof fetch;
  credentialTestTimeoutMs?: number;
}

interface CredentialListItem {
  id: string;
  providerId: string;
  label: string;
  keyHint: string;
  source: ConfigSource;
  isActive: boolean;
  healthy: boolean;
  status: CredentialHealthSnapshot['status'] | 'disabled';
  cooldownUntil: number | null;
  circuitOpenUntil: number | null;
  consecutiveErrors: number;
  lastFailureReason: CredentialHealthSnapshot['lastFailureReason'];
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

function parseDateQueryParam(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(num) ? num : null;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed;
}

function parsePositiveIntQueryParam(raw: string | undefined, defaultValue: number): number | null {
  if (raw === undefined || raw.trim().length === 0) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return null;
  }
  return num;
}

function isSqliteUniqueError(error: unknown): boolean {
  if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
    return true;
  }
  if (
    error &&
    typeof error === 'object' &&
    'cause' in error &&
    error.cause instanceof Error &&
    error.cause.message.includes('UNIQUE constraint failed')
  ) {
    return true;
  }
  return false;
}

function parseYamlCredentialId(id: string): { providerId: string; label: string } | null {
  if (!id.startsWith('yaml:')) {
    return null;
  }
  const rest = id.slice('yaml:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) {
    return null;
  }
  return {
    providerId: rest.slice(0, sep),
    label: rest.slice(sep + 1),
  };
}

function buildHealthFields(
  health: CredentialHealthSnapshot | null,
  isActive: boolean,
): Pick<
  CredentialListItem,
  | 'healthy'
  | 'status'
  | 'cooldownUntil'
  | 'circuitOpenUntil'
  | 'consecutiveErrors'
  | 'lastFailureReason'
  | 'lastErrorCode'
  | 'lastErrorAt'
> {
  if (!isActive || !health) {
    return {
      healthy: false,
      status: 'disabled',
      cooldownUntil: null,
      circuitOpenUntil: null,
      consecutiveErrors: 0,
      lastFailureReason: null,
      lastErrorCode: null,
      lastErrorAt: null,
    };
  }
  return {
    healthy: health.healthy,
    status: health.status,
    cooldownUntil: health.cooldownUntil,
    circuitOpenUntil: health.circuitOpenUntil,
    consecutiveErrors: health.consecutiveErrors,
    lastFailureReason: health.lastFailureReason,
    lastErrorCode: health.lastErrorCode,
    lastErrorAt: health.lastErrorAt,
  };
}

function getReferencedAliases(snapshot: RuntimeSnapshot, providerId: string): string[] {
  return Array.from(snapshot.allAliases.values())
    .filter(
      (alias) => alias.isActive && alias.targets.some((target) => target.provider === providerId),
    )
    .map((alias) => alias.alias)
    .sort();
}

function serializeProvider(
  provider: EffectiveProviderConfig,
  keyPool: KeyPool,
  referencedByAliases: string[],
) {
  const healthList = keyPool.getProviderCredentialHealth(provider.id);
  return {
    id: provider.id,
    displayName: provider.displayName,
    type: provider.type,
    baseUrl: provider.baseUrl,
    defaultHeaders: provider.defaultHeaders ?? null,
    supportsStreamIncludeUsage: provider.supportsStreamIncludeUsage,
    timeoutMs: provider.timeoutMs,
    presetId: provider.presetId,
    isActive: provider.isActive,
    source: provider.source,
    activeKeyCount: healthList.length,
    healthyKeyCount: healthList.filter((item) => item.healthy).length,
    referencedByAliases,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

function extractErrorMessageFromBody(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return `Upstream returned HTTP ${status}`;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const errObj = isRecord(parsed.error) ? parsed.error : parsed;
      if (typeof errObj.message === 'string' && errObj.message.trim().length > 0) {
        return errObj.message.trim().slice(0, 500);
      }
    }
  } catch {
    // Non-JSON error body; fall through to raw snippet.
  }
  return trimmed.slice(0, 500);
}

function buildProbeRequest(
  providerType: ProviderType,
  baseUrl: string,
  apiKey: string,
  defaultHeaders?: Record<string, string>,
): { url: string; headers: Headers } {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  if (providerType === 'anthropic') {
    return {
      url: `${normalizedBase}/v1/models`,
      headers: mergeHeaders(defaultHeaders, {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        accept: 'application/json',
      }),
    };
  }
  if (providerType === 'gemini') {
    return {
      url: `${normalizedBase}/v1beta/models`,
      headers: mergeHeaders(defaultHeaders, {
        'x-goog-api-key': apiKey,
        accept: 'application/json',
      }),
    };
  }
  return {
    url: `${normalizedBase}/models`,
    headers: mergeHeaders(defaultHeaders, {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
    }),
  };
}

function extractModelsCount(providerType: ProviderType, rawJson: unknown): number | undefined {
  if (!isRecord(rawJson)) {
    return undefined;
  }
  if (providerType === 'gemini') {
    return Array.isArray(rawJson.models) ? rawJson.models.length : undefined;
  }
  return Array.isArray(rawJson.data) ? rawJson.data.length : undefined;
}

export function createAdminRoutes(options: AdminRoutesOptions): Hono<{
  Variables: GatewayVariables;
}> {
  const admin = new Hono<{ Variables: GatewayVariables }>();
  const now = options.now ?? (() => Date.now());
  const probeTimeoutMs = options.credentialTestTimeoutMs ?? DEFAULT_CREDENTIAL_TEST_TIMEOUT_MS;

  admin.use(
    '*',
    createAdminAuthMiddleware({
      adminMasterKey: options.adminMasterKey,
      now,
      exempt: (c) =>
        c.req.method.toUpperCase() === 'POST' &&
        (c.req.path === '/admin/auth/login' || c.req.path === '/auth/login'),
    }),
  );

  admin.route(
    '/auth',
    createAdminAuthRoutes({
      adminMasterKey: options.adminMasterKey,
      cookieSecure: options.cookieSecure,
      trustProxy: options.trustProxy,
      rateLimiter: options.rateLimiter,
      now,
    }),
  );

  const requireRuntime = (c: Context): GatewayRuntime | Response => {
    if (!options.runtime) {
      return sendErrorResponse(c, 503, {
        message: 'Dynamic runtime configuration is not initialized',
        type: 'api_error',
        code: 'runtime_unavailable',
      });
    }
    return options.runtime;
  };

  admin.post('/virtual-keys', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = createVirtualKeyBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const created = createVirtualKey(options.db, parsed.data);
    return c.json(created, 201);
  });

  admin.get('/virtual-keys', (c) => {
    const keys = listVirtualKeys(options.db).map((key) => {
      const spend = options.budgetGuard?.getSpend(key.id) ?? {
        spentTodayUsd: 0,
        spentMonthUsd: 0,
      };
      const currentRpm = options.vkeyRateLimiter?.getCurrentRpm(key.id) ?? 0;
      return {
        ...key,
        usage: {
          spentTodayUsd: spend.spentTodayUsd,
          spentMonthUsd: spend.spentMonthUsd,
          currentRpm,
        },
      };
    });
    return c.json({ data: keys }, 200);
  });

  admin.patch('/virtual-keys/:id', async (c) => {
    const id = c.req.param('id');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchVirtualKeyBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const updated = updateVirtualKey(options.db, id, parsed.data, now());
    if (!updated) {
      return sendErrorResponse(c, 404, {
        message: 'Virtual key not found',
        type: 'not_found_error',
        code: 'virtual_key_not_found',
      });
    }

    options.budgetGuard?.invalidateKey(id);
    if (parsed.data.rpmLimit === null || parsed.data.rateLimitRpm === null) {
      options.vkeyRateLimiter?.clearKey(id);
    }

    const spend = options.budgetGuard?.getSpend(id) ?? {
      spentTodayUsd: 0,
      spentMonthUsd: 0,
    };
    const currentRpm = options.vkeyRateLimiter?.getCurrentRpm(id) ?? 0;

    return c.json(
      {
        ...updated,
        usage: {
          spentTodayUsd: spend.spentTodayUsd,
          spentMonthUsd: spend.spentMonthUsd,
          currentRpm,
        },
      },
      200,
    );
  });

  admin.delete('/virtual-keys/:id', (c) => {
    const id = c.req.param('id');
    const result = revokeVirtualKey(options.db, id);
    if (result.status === 'not_found') {
      return sendErrorResponse(c, 404, {
        message: 'Virtual key not found',
        type: 'not_found_error',
        code: 'virtual_key_not_found',
      });
    }

    return c.json(
      {
        id: result.id,
        isActive: false,
        revokedAt: result.revokedAt,
      },
      200,
    );
  });

  admin.get('/usage', (c) => {
    const fromParam = c.req.query('from');
    const toParam = c.req.query('to');
    const virtualKeyId = c.req.query('virtualKeyId')?.trim() || undefined;
    const provider = c.req.query('provider')?.trim() || undefined;

    const fromMs = parseDateQueryParam(fromParam);
    if (fromMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "from" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const toMs = parseDateQueryParam(toParam);
    if (toMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "to" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'to',
      });
    }

    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      return sendErrorResponse(c, 400, {
        message: '"from" must be earlier than or equal to "to"',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const report = queryUsageSummary(options.db, {
      fromMs,
      toMs,
      virtualKeyId,
      provider,
    });
    return c.json(report, 200);
  });

  admin.get('/logs', (c) => {
    const page = parsePositiveIntQueryParam(c.req.query('page'), 1);
    if (page === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "page" query parameter; expected positive integer',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'page',
      });
    }

    const rawPageSize = parsePositiveIntQueryParam(c.req.query('pageSize'), 50);
    if (rawPageSize === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "pageSize" query parameter; expected positive integer',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'pageSize',
      });
    }

    const fromMs = parseDateQueryParam(c.req.query('from'));
    if (fromMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "from" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const toMs = parseDateQueryParam(c.req.query('to'));
    if (toMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "to" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'to',
      });
    }

    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      return sendErrorResponse(c, 400, {
        message: '"from" must be earlier than or equal to "to"',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const statusParam = c.req.query('status')?.trim();
    let status: UsageStatusFilter | undefined;
    if (statusParam !== undefined && statusParam.length > 0) {
      if (statusParam !== 'ok' && statusParam !== 'error') {
        return sendErrorResponse(c, 400, {
          message: 'Invalid "status" query parameter; expected "ok" or "error"',
          type: 'invalid_request_error',
          code: 'invalid_query_param',
          param: 'status',
        });
      }
      status = statusParam;
    }

    const sourceParam = c.req.query('source')?.trim();
    let source: UsageSource | undefined;
    if (sourceParam !== undefined && sourceParam.length > 0) {
      if (sourceParam !== 'api' && sourceParam !== 'playground') {
        return sendErrorResponse(c, 400, {
          message: 'Invalid "source" query parameter; expected "api" or "playground"',
          type: 'invalid_request_error',
          code: 'invalid_query_param',
          param: 'source',
        });
      }
      source = sourceParam;
    }

    const result = queryUsageLogs(options.db, {
      page,
      pageSize: Math.min(100, rawPageSize),
      fromMs,
      toMs,
      virtualKeyId: c.req.query('virtualKeyId')?.trim() || undefined,
      provider: c.req.query('provider')?.trim() || undefined,
      model: c.req.query('model')?.trim() || undefined,
      status,
      source,
    });
    return c.json(result, 200);
  });

  admin.get('/logs/retention', (c) => {
    if (!options.logRetention) {
      return sendErrorResponse(c, 503, {
        message: 'Log retention service is not initialized',
        type: 'api_error',
        code: 'retention_unavailable',
      });
    }
    return c.json(options.logRetention.getStatus(), 200);
  });

  admin.patch('/logs/retention', async (c) => {
    if (!options.logRetention) {
      return sendErrorResponse(c, 503, {
        message: 'Log retention service is not initialized',
        type: 'api_error',
        code: 'retention_unavailable',
      });
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchRetentionBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const status = options.logRetention.setRetentionDays(parsed.data.retentionDays);
    return c.json(status, 200);
  });

  admin.post('/logs/prune', async (c) => {
    if (!options.logRetention) {
      return sendErrorResponse(c, 503, {
        message: 'Log retention service is not initialized',
        type: 'api_error',
        code: 'retention_unavailable',
      });
    }

    let rawBody: unknown = {};
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return sendErrorResponse(c, 400, {
          message: 'Invalid JSON request body',
          type: 'invalid_request_error',
          code: 'invalid_json',
        });
      }
    }

    const parsed = pruneLogsBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    try {
      const result = await options.logRetention.prune({
        retentionDays: parsed.data.retentionDays,
        dryRun: parsed.data.dryRun,
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof PruneInProgressError) {
        return sendErrorResponse(c, 409, {
          message: 'A log prune operation is already in progress',
          type: 'conflict_error',
          code: 'prune_in_progress',
        });
      }
      throw error;
    }
  });

  admin.get('/logs/:id', (c) => {
    const id = c.req.param('id');
    const detail = getUsageLogById(options.db, id);
    if (!detail) {
      return sendErrorResponse(c, 404, {
        message: 'Usage log not found',
        type: 'not_found_error',
        code: 'usage_log_not_found',
      });
    }
    return c.json(detail, 200);
  });

  admin.get('/presets', (c) => {
    return c.json({ data: PROVIDER_PRESETS }, 200);
  });

  admin.get('/providers/status', (c) => {
    const keyPool = options.runtime ? options.runtime.getSnapshot().keyPool : options.keyPool;
    const providersList = keyPool?.getProvidersStatus() ?? [];
    return c.json({ providers: providersList }, 200);
  });

  admin.get('/providers', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }
    const snapshot = runtime.getSnapshot();
    const aliasesByProvider = new Map<string, string[]>();
    for (const alias of snapshot.allAliases.values()) {
      if (!alias.isActive) {
        continue;
      }
      const seen = new Set<string>();
      for (const target of alias.targets) {
        if (seen.has(target.provider)) {
          continue;
        }
        seen.add(target.provider);
        const list = aliasesByProvider.get(target.provider);
        if (list) {
          list.push(alias.alias);
        } else {
          aliasesByProvider.set(target.provider, [alias.alias]);
        }
      }
    }

    const data = Array.from(snapshot.allProviders.values())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((provider) =>
        serializeProvider(
          provider,
          snapshot.keyPool,
          (aliasesByProvider.get(provider.id) ?? []).sort(),
        ),
      );
    return c.json({ data }, 200);
  });

  admin.post('/providers', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = createProviderBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existingDb = options.db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, parsed.data.id))
      .get();
    if (existingDb) {
      return sendErrorResponse(c, 409, {
        message: `Provider "${parsed.data.id}" already exists in database`,
        type: 'conflict_error',
        code: 'provider_already_exists',
        param: 'id',
      });
    }

    const ts = now();
    options.db
      .insert(providers)
      .values({
        id: parsed.data.id,
        displayName: parsed.data.displayName,
        type: parsed.data.type,
        baseUrl: parsed.data.baseUrl,
        defaultHeadersJson: parsed.data.defaultHeaders
          ? JSON.stringify(parsed.data.defaultHeaders)
          : null,
        supportsStreamIncludeUsage: parsed.data.supportsStreamIncludeUsage ? 1 : 0,
        timeoutMs: parsed.data.timeoutMs ?? null,
        presetId: parsed.data.presetId ?? null,
        isActive: parsed.data.isActive ? 1 : 0,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const snapshot = runtime.reloadFromDb();
    const created = snapshot.allProviders.get(parsed.data.id);
    if (!created) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload created provider',
        type: 'api_error',
        code: 'reload_failed',
      });
    }

    return c.json(
      serializeProvider(created, snapshot.keyPool, getReferencedAliases(snapshot, parsed.data.id)),
      201,
    );
  });

  admin.patch('/providers/:id', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchProviderBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existingDb = options.db.select().from(providers).where(eq(providers.id, id)).get();
    const yamlBaseline = runtime.getYamlBaseline();
    const yamlProvider = Object.hasOwn(yamlBaseline.providers, id)
      ? yamlBaseline.providers[id]
      : undefined;

    if (!existingDb && !yamlProvider) {
      return sendErrorResponse(c, 404, {
        message: `Provider "${id}" not found`,
        type: 'not_found_error',
        code: 'provider_not_found',
      });
    }

    const patch = parsed.data;
    const ts = now();

    if (existingDb) {
      options.db
        .update(providers)
        .set({
          displayName: patch.displayName ?? existingDb.displayName,
          type: patch.type ?? existingDb.type,
          baseUrl: patch.baseUrl ?? existingDb.baseUrl,
          defaultHeadersJson:
            patch.defaultHeaders !== undefined
              ? patch.defaultHeaders === null
                ? null
                : JSON.stringify(patch.defaultHeaders)
              : existingDb.defaultHeadersJson,
          supportsStreamIncludeUsage:
            patch.supportsStreamIncludeUsage !== undefined
              ? patch.supportsStreamIncludeUsage
                ? 1
                : 0
              : existingDb.supportsStreamIncludeUsage,
          timeoutMs: patch.timeoutMs !== undefined ? patch.timeoutMs : existingDb.timeoutMs,
          presetId: patch.presetId !== undefined ? patch.presetId : existingDb.presetId,
          isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existingDb.isActive,
          updatedAt: ts,
        })
        .where(eq(providers.id, id))
        .run();
    } else if (yamlProvider) {
      options.db
        .insert(providers)
        .values({
          id,
          displayName: patch.displayName ?? id,
          type: patch.type ?? yamlProvider.type,
          baseUrl: patch.baseUrl ?? yamlProvider.baseUrl,
          defaultHeadersJson:
            patch.defaultHeaders !== undefined
              ? patch.defaultHeaders === null
                ? null
                : JSON.stringify(patch.defaultHeaders)
              : yamlProvider.defaultHeaders
                ? JSON.stringify(yamlProvider.defaultHeaders)
                : null,
          supportsStreamIncludeUsage:
            (patch.supportsStreamIncludeUsage ?? yamlProvider.supportsStreamIncludeUsage ?? true)
              ? 1
              : 0,
          timeoutMs:
            patch.timeoutMs !== undefined ? patch.timeoutMs : (yamlProvider.timeoutMs ?? null),
          presetId: patch.presetId ?? null,
          isActive: (patch.isActive ?? true) ? 1 : 0,
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
    }

    const snapshot = runtime.reloadFromDb();
    const updated = snapshot.allProviders.get(id);
    if (!updated) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload updated provider',
        type: 'api_error',
        code: 'reload_failed',
      });
    }

    const dependentAliases = getReferencedAliases(snapshot, id);

    return c.json(serializeProvider(updated, snapshot.keyPool, dependentAliases), 200);
  });

  admin.delete('/providers/:id', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    const existingDb = options.db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, id))
      .get();
    const yamlBaseline = runtime.getYamlBaseline();
    const hasYamlFallback = Object.hasOwn(yamlBaseline.providers, id);

    if (!existingDb) {
      if (hasYamlFallback) {
        return sendErrorResponse(c, 400, {
          message: `Provider "${id}" is defined in gateway.yaml; disable it via PATCH { isActive: false } instead`,
          type: 'invalid_request_error',
          code: 'cannot_delete_yaml_provider',
          param: 'id',
        });
      }
      return sendErrorResponse(c, 404, {
        message: `Provider "${id}" not found`,
        type: 'not_found_error',
        code: 'provider_not_found',
      });
    }

    const force = c.req.query('force')?.trim().toLowerCase() === 'true';
    if (!hasYamlFallback && !force) {
      const snapshot = runtime.getSnapshot();
      const dependentAliases = Array.from(snapshot.allAliases.values())
        .filter((alias) => alias.isActive && alias.targets.some((target) => target.provider === id))
        .map((alias) => alias.alias)
        .sort();

      if (dependentAliases.length > 0) {
        return c.json(
          {
            error: {
              message: `Cannot delete provider "${id}" because active aliases reference it: ${dependentAliases.join(', ')}. Pass ?force=true to delete anyway.`,
              type: 'conflict_error',
              param: 'id',
              code: 'provider_in_use',
            },
            dependentAliases,
          },
          409,
        );
      }
    }

    options.db.transaction((tx) => {
      tx.delete(providers).where(eq(providers.id, id)).run();
      if (!hasYamlFallback) {
        tx.delete(providerCredentials).where(eq(providerCredentials.providerId, id)).run();
      }
    });
    runtime.reloadFromDb();

    return c.json({ id, deleted: true, restoredFromYaml: hasYamlFallback }, 200);
  });

  admin.get('/credentials', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const filterProviderId = c.req.query('providerId')?.trim() || undefined;
    const snapshot = runtime.getSnapshot();
    const yamlBaseline = runtime.getYamlBaseline();

    // Intentionally omit encryptedSecret so secrets are NEVER read or decrypted on list.
    const dbRows = options.db
      .select({
        id: providerCredentials.id,
        providerId: providerCredentials.providerId,
        label: providerCredentials.label,
        keyHint: providerCredentials.keyHint,
        isActive: providerCredentials.isActive,
        createdAt: providerCredentials.createdAt,
        updatedAt: providerCredentials.updatedAt,
      })
      .from(providerCredentials)
      .all();

    const yamlKeyMap = new Map<string, { apiKey: string }>();
    for (const [providerId, yamlProvider] of Object.entries(yamlBaseline.providers)) {
      for (const key of yamlProvider.keys) {
        yamlKeyMap.set(`${providerId}\0${key.label}`, { apiKey: key.apiKey });
      }
    }

    const dbOverrideKeys = new Set<string>();
    const items: CredentialListItem[] = [];

    for (const row of dbRows) {
      const pairKey = `${row.providerId}\0${row.label}`;
      dbOverrideKeys.add(pairKey);
      if (filterProviderId && row.providerId !== filterProviderId) {
        continue;
      }
      const isActive = row.isActive === 1;
      const runtimeId = `db:${row.id}`;
      const health = snapshot.keyPool.getCredentialHealth(row.providerId, runtimeId);
      items.push({
        id: row.id,
        providerId: row.providerId,
        label: row.label,
        keyHint: row.keyHint,
        source: yamlKeyMap.has(pairKey) ? 'override' : 'db',
        isActive,
        ...buildHealthFields(health, isActive),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }

    for (const [providerId, yamlProvider] of Object.entries(yamlBaseline.providers)) {
      if (filterProviderId && providerId !== filterProviderId) {
        continue;
      }
      for (const key of yamlProvider.keys) {
        const pairKey = `${providerId}\0${key.label}`;
        if (dbOverrideKeys.has(pairKey)) {
          continue;
        }
        const runtimeId = `yaml:${providerId}:${key.label}`;
        const health = snapshot.keyPool.getCredentialHealth(providerId, runtimeId);
        items.push({
          id: runtimeId,
          providerId,
          label: key.label,
          keyHint: formatKeyHint(key.apiKey),
          source: 'yaml',
          isActive: true,
          ...buildHealthFields(health, true),
          createdAt: null,
          updatedAt: null,
        });
      }
    }

    items.sort((a, b) => {
      const cmp = a.providerId.localeCompare(b.providerId);
      if (cmp !== 0) {
        return cmp;
      }
      return a.label.localeCompare(b.label);
    });

    return c.json({ data: items }, 200);
  });

  admin.post('/credentials', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = createCredentialBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const encryptionMasterKey = runtime.getEncryptionMasterKey();
    if (!encryptionMasterKey) {
      return sendErrorResponse(c, 400, {
        message:
          'ENCRYPTION_MASTER_KEY must be configured before storing upstream credentials in SQLite',
        type: 'invalid_request_error',
        code: 'encryption_key_not_configured',
      });
    }

    if (!runtime.getSnapshot().allProviders.has(parsed.data.providerId)) {
      return sendErrorResponse(c, 400, {
        message: `Unknown provider "${parsed.data.providerId}"`,
        type: 'invalid_request_error',
        code: 'unknown_provider',
        param: 'providerId',
      });
    }

    const id = randomUUID();
    const ts = now();
    const keyHint = formatKeyHint(parsed.data.apiKey);
    const encryptedSecret = encryptSecret(parsed.data.apiKey, encryptionMasterKey);

    try {
      options.db
        .insert(providerCredentials)
        .values({
          id,
          providerId: parsed.data.providerId,
          label: parsed.data.label,
          encryptedSecret,
          keyHint,
          isActive: parsed.data.isActive ? 1 : 0,
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
    } catch (error) {
      if (isSqliteUniqueError(error)) {
        return sendErrorResponse(c, 409, {
          message: `Credential label "${parsed.data.label}" already exists for provider "${parsed.data.providerId}"`,
          type: 'conflict_error',
          code: 'credential_already_exists',
          param: 'label',
        });
      }
      throw error;
    }

    const snapshot = runtime.reloadFromDb();
    const yamlBaseline = runtime.getYamlBaseline();
    const yamlProvider = Object.hasOwn(yamlBaseline.providers, parsed.data.providerId)
      ? yamlBaseline.providers[parsed.data.providerId]
      : undefined;
    const isOverride = yamlProvider?.keys.some((key) => key.label === parsed.data.label) ?? false;
    const health = snapshot.keyPool.getCredentialHealth(parsed.data.providerId, `db:${id}`);

    const response: CredentialListItem = {
      id,
      providerId: parsed.data.providerId,
      label: parsed.data.label,
      keyHint,
      source: isOverride ? 'override' : 'db',
      isActive: parsed.data.isActive,
      ...buildHealthFields(health, parsed.data.isActive),
      createdAt: ts,
      updatedAt: ts,
    };
    return c.json(response, 201);
  });

  admin.patch('/credentials/:id', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    if (id.startsWith('yaml:')) {
      return sendErrorResponse(c, 400, {
        message:
          'YAML credentials cannot be patched directly; create a DB override via POST /admin/credentials with the same providerId and label',
        type: 'invalid_request_error',
        code: 'cannot_edit_yaml_credential',
        param: 'id',
      });
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchCredentialBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existing = options.db
      .select({
        id: providerCredentials.id,
        providerId: providerCredentials.providerId,
        label: providerCredentials.label,
        keyHint: providerCredentials.keyHint,
        encryptedSecret: providerCredentials.encryptedSecret,
        isActive: providerCredentials.isActive,
        createdAt: providerCredentials.createdAt,
        updatedAt: providerCredentials.updatedAt,
      })
      .from(providerCredentials)
      .where(eq(providerCredentials.id, id))
      .get();

    if (!existing) {
      return sendErrorResponse(c, 404, {
        message: `Credential "${id}" not found`,
        type: 'not_found_error',
        code: 'credential_not_found',
      });
    }

    const encryptionMasterKey = runtime.getEncryptionMasterKey();
    const patch = parsed.data;
    if (patch.apiKey !== undefined && !encryptionMasterKey) {
      return sendErrorResponse(c, 400, {
        message:
          'ENCRYPTION_MASTER_KEY must be configured before updating upstream credential secrets',
        type: 'invalid_request_error',
        code: 'encryption_key_not_configured',
      });
    }
    if (patch.isActive === true && existing.isActive !== 1 && patch.apiKey === undefined) {
      if (!encryptionMasterKey) {
        return sendErrorResponse(c, 400, {
          message: 'ENCRYPTION_MASTER_KEY must be configured before activating stored credentials',
          type: 'invalid_request_error',
          code: 'encryption_key_not_configured',
        });
      }
      try {
        decryptSecret(existing.encryptedSecret, encryptionMasterKey);
      } catch {
        return sendErrorResponse(c, 500, {
          message:
            'Failed to decrypt stored credential — check ENCRYPTION_MASTER_KEY or rotate apiKey',
          type: 'api_error',
          code: 'credential_decrypt_failed',
        });
      }
    }

    const ts = now();
    const nextLabel = patch.label ?? existing.label;
    const nextIsActive = patch.isActive !== undefined ? patch.isActive : existing.isActive === 1;
    const nextEncryptedSecret =
      patch.apiKey !== undefined && encryptionMasterKey
        ? encryptSecret(patch.apiKey, encryptionMasterKey)
        : existing.encryptedSecret;
    const nextKeyHint = patch.apiKey !== undefined ? formatKeyHint(patch.apiKey) : existing.keyHint;

    try {
      options.db
        .update(providerCredentials)
        .set({
          label: nextLabel,
          encryptedSecret: nextEncryptedSecret,
          keyHint: nextKeyHint,
          isActive: nextIsActive ? 1 : 0,
          updatedAt: ts,
        })
        .where(eq(providerCredentials.id, id))
        .run();
    } catch (error) {
      if (isSqliteUniqueError(error)) {
        return sendErrorResponse(c, 409, {
          message: `Credential label "${nextLabel}" already exists for provider "${existing.providerId}"`,
          type: 'conflict_error',
          code: 'credential_already_exists',
          param: 'label',
        });
      }
      throw error;
    }

    const snapshot = runtime.reloadFromDb();
    const yamlBaseline = runtime.getYamlBaseline();
    const yamlProvider = Object.hasOwn(yamlBaseline.providers, existing.providerId)
      ? yamlBaseline.providers[existing.providerId]
      : undefined;
    const isOverride = yamlProvider?.keys.some((key) => key.label === nextLabel) ?? false;
    const health = snapshot.keyPool.getCredentialHealth(existing.providerId, `db:${id}`);

    const response: CredentialListItem = {
      id: existing.id,
      providerId: existing.providerId,
      label: nextLabel,
      keyHint: nextKeyHint,
      source: isOverride ? 'override' : 'db',
      isActive: nextIsActive,
      ...buildHealthFields(health, nextIsActive),
      createdAt: existing.createdAt,
      updatedAt: ts,
    };
    return c.json(response, 200);
  });

  admin.delete('/credentials/:id', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    if (id.startsWith('yaml:')) {
      return sendErrorResponse(c, 400, {
        message:
          'YAML credentials cannot be deleted via API; create an inactive DB override instead',
        type: 'invalid_request_error',
        code: 'cannot_delete_yaml_credential',
        param: 'id',
      });
    }

    const existing = options.db
      .select({ id: providerCredentials.id })
      .from(providerCredentials)
      .where(eq(providerCredentials.id, id))
      .get();
    if (!existing) {
      return sendErrorResponse(c, 404, {
        message: `Credential "${id}" not found`,
        type: 'not_found_error',
        code: 'credential_not_found',
      });
    }

    options.db.delete(providerCredentials).where(eq(providerCredentials.id, id)).run();
    runtime.reloadFromDb();
    return c.json({ id, deleted: true }, 200);
  });

  admin.post('/credentials/:id/test', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    const snapshot = runtime.getSnapshot();
    const yamlBaseline = runtime.getYamlBaseline();

    let providerId: string;
    let apiKey: string;

    const yamlParsed = parseYamlCredentialId(id);
    if (yamlParsed) {
      const yamlProvider = Object.hasOwn(yamlBaseline.providers, yamlParsed.providerId)
        ? yamlBaseline.providers[yamlParsed.providerId]
        : undefined;
      const yamlKey = yamlProvider?.keys.find((key) => key.label === yamlParsed.label);
      if (!yamlKey) {
        return sendErrorResponse(c, 404, {
          message: `Credential "${id}" not found`,
          type: 'not_found_error',
          code: 'credential_not_found',
        });
      }
      providerId = yamlParsed.providerId;
      apiKey = yamlKey.apiKey;
    } else {
      const dbRow = options.db
        .select({
          id: providerCredentials.id,
          providerId: providerCredentials.providerId,
          encryptedSecret: providerCredentials.encryptedSecret,
        })
        .from(providerCredentials)
        .where(eq(providerCredentials.id, id))
        .get();
      if (!dbRow) {
        return sendErrorResponse(c, 404, {
          message: `Credential "${id}" not found`,
          type: 'not_found_error',
          code: 'credential_not_found',
        });
      }
      const encryptionMasterKey = runtime.getEncryptionMasterKey();
      if (!encryptionMasterKey) {
        return sendErrorResponse(c, 400, {
          message: 'ENCRYPTION_MASTER_KEY is required to test stored credentials',
          type: 'invalid_request_error',
          code: 'encryption_key_not_configured',
        });
      }
      try {
        apiKey = decryptSecret(dbRow.encryptedSecret, encryptionMasterKey);
      } catch {
        return sendErrorResponse(c, 500, {
          message: 'Failed to decrypt credential — check ENCRYPTION_MASTER_KEY',
          type: 'api_error',
          code: 'credential_decrypt_failed',
        });
      }
      providerId = dbRow.providerId;
    }

    const provider = snapshot.allProviders.get(providerId);
    if (!provider) {
      return sendErrorResponse(c, 404, {
        message: `Provider "${providerId}" not found`,
        type: 'not_found_error',
        code: 'provider_not_found',
      });
    }

    const probe = buildProbeRequest(
      provider.type,
      provider.baseUrl,
      apiKey,
      provider.defaultHeaders,
    );
    const controller = new AbortController();
    let timedOut = false;

    const clientSignal = c.req.raw.signal;
    if (clientSignal.aborted) {
      return new Response(null, { status: 499 });
    }
    const onClientAbort = (): void => {
      controller.abort(clientSignal.reason);
    };
    clientSignal.addEventListener('abort', onClientAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Credential test timed out after ${probeTimeoutMs}ms`));
    }, probeTimeoutMs);
    timeoutTimer.unref();

    const startMs = now();
    const fetchFn = options.fetchImpl ?? fetch;

    try {
      const response = await fetchFn(probe.url, {
        method: 'GET',
        headers: probe.headers,
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, now() - startMs);

      if (response.ok) {
        let modelsCount: number | undefined;
        try {
          const json: unknown = await response.json();
          modelsCount = extractModelsCount(provider.type, json);
        } catch {
          // Probe succeeded even if upstream returned non-JSON body.
        }
        return c.json(
          {
            ok: true,
            statusCode: response.status,
            latencyMs,
            ...(modelsCount !== undefined ? { modelsCount } : {}),
            message: 'Credential probe succeeded',
          },
          200,
        );
      }

      const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
      const rawMessage = extractErrorMessageFromBody(bodyText, response.status);
      return c.json(
        {
          ok: false,
          statusCode: response.status,
          latencyMs,
          message: redactStringWithSecrets(rawMessage, [apiKey]),
        },
        200,
      );
    } catch (error) {
      const latencyMs = Math.max(0, now() - startMs);
      if (clientSignal.aborted) {
        return new Response(null, { status: 499 });
      }
      if (timedOut) {
        return c.json(
          {
            ok: false,
            statusCode: 504,
            latencyMs,
            message: `Upstream credential test timed out after ${probeTimeoutMs}ms`,
          },
          200,
        );
      }
      const rawMessage = error instanceof Error ? error.message : 'Upstream network error';
      return c.json(
        {
          ok: false,
          statusCode: 502,
          latencyMs,
          message: redactStringWithSecrets(rawMessage, [apiKey]),
        },
        200,
      );
    } finally {
      clearTimeout(timeoutTimer);
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  });

  admin.get('/aliases', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const data = Array.from(runtime.getSnapshot().allAliases.values()).sort((a, b) =>
      a.alias.localeCompare(b.alias),
    );
    return c.json({ data }, 200);
  });

  admin.post('/aliases', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = createAliasBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existingDb = options.db
      .select({ alias: modelAliases.alias })
      .from(modelAliases)
      .where(eq(modelAliases.alias, parsed.data.alias))
      .get();
    if (existingDb) {
      return sendErrorResponse(c, 409, {
        message: `Alias "${parsed.data.alias}" already exists in database`,
        type: 'conflict_error',
        code: 'alias_already_exists',
        param: 'alias',
      });
    }

    const effectiveProviders = runtime.getSnapshot().providers;
    for (let i = 0; i < parsed.data.targets.length; i += 1) {
      const target = parsed.data.targets[i];
      if (target && !effectiveProviders.has(target.provider)) {
        return sendErrorResponse(c, 400, {
          message: `Unknown or inactive provider "${target.provider}" referenced by target[${i}]`,
          type: 'invalid_request_error',
          code: 'unknown_provider',
          param: `targets.${i}.provider`,
        });
      }
    }

    const ts = now();
    options.db
      .insert(modelAliases)
      .values({
        alias: parsed.data.alias,
        targetsJson: JSON.stringify(parsed.data.targets),
        description: parsed.data.description ?? null,
        isActive: parsed.data.isActive ? 1 : 0,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const snapshot = runtime.reloadFromDb();
    const created = snapshot.allAliases.get(parsed.data.alias);
    if (!created) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload created alias',
        type: 'api_error',
        code: 'reload_failed',
      });
    }

    return c.json(created, 201);
  });

  admin.patch('/aliases/:alias', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const aliasName = c.req.param('alias');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchAliasBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existingDb = options.db
      .select()
      .from(modelAliases)
      .where(eq(modelAliases.alias, aliasName))
      .get();
    const yamlBaseline = runtime.getYamlBaseline();
    const yamlAlias = Object.hasOwn(yamlBaseline.aliases, aliasName)
      ? yamlBaseline.aliases[aliasName]
      : undefined;

    if (!existingDb && !yamlAlias) {
      return sendErrorResponse(c, 404, {
        message: `Alias "${aliasName}" not found`,
        type: 'not_found_error',
        code: 'alias_not_found',
      });
    }

    const patch = parsed.data;
    if (patch.targets) {
      const effectiveProviders = runtime.getSnapshot().providers;
      for (let i = 0; i < patch.targets.length; i += 1) {
        const target = patch.targets[i];
        if (target && !effectiveProviders.has(target.provider)) {
          return sendErrorResponse(c, 400, {
            message: `Unknown or inactive provider "${target.provider}" referenced by target[${i}]`,
            type: 'invalid_request_error',
            code: 'unknown_provider',
            param: `targets.${i}.provider`,
          });
        }
      }
    }

    const ts = now();
    if (existingDb) {
      options.db
        .update(modelAliases)
        .set({
          targetsJson: patch.targets ? JSON.stringify(patch.targets) : existingDb.targetsJson,
          description: patch.description !== undefined ? patch.description : existingDb.description,
          isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existingDb.isActive,
          updatedAt: ts,
        })
        .where(eq(modelAliases.alias, aliasName))
        .run();
    } else if (yamlAlias) {
      options.db
        .insert(modelAliases)
        .values({
          alias: aliasName,
          targetsJson: JSON.stringify(patch.targets ?? yamlAlias.targets),
          description: patch.description ?? null,
          isActive: (patch.isActive ?? true) ? 1 : 0,
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
    }

    const snapshot = runtime.reloadFromDb();
    const updated = snapshot.allAliases.get(aliasName);
    if (!updated) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload updated alias',
        type: 'api_error',
        code: 'reload_failed',
      });
    }

    return c.json(updated, 200);
  });

  admin.delete('/aliases/:alias', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const aliasName = c.req.param('alias');
    const existingDb = options.db
      .select({ alias: modelAliases.alias })
      .from(modelAliases)
      .where(eq(modelAliases.alias, aliasName))
      .get();
    const yamlBaseline = runtime.getYamlBaseline();
    const hasYamlFallback = Object.hasOwn(yamlBaseline.aliases, aliasName);

    if (!existingDb) {
      if (hasYamlFallback) {
        return sendErrorResponse(c, 400, {
          message: `Alias "${aliasName}" is defined in gateway.yaml; disable it via PATCH { isActive: false } instead`,
          type: 'invalid_request_error',
          code: 'cannot_delete_yaml_alias',
          param: 'alias',
        });
      }
      return sendErrorResponse(c, 404, {
        message: `Alias "${aliasName}" not found`,
        type: 'not_found_error',
        code: 'alias_not_found',
      });
    }

    options.db.delete(modelAliases).where(eq(modelAliases.alias, aliasName)).run();
    runtime.reloadFromDb();
    return c.json({ alias: aliasName, deleted: true, restoredFromYaml: hasYamlFallback }, 200);
  });

  admin.get('/pricing', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }
    return c.json(runtime.getSnapshot().pricingCatalog.getOverview(), 200);
  });

  admin.post('/pricing', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = createPricingBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const id = randomUUID();
    const ts = now();
    try {
      options.db
        .insert(modelPricing)
        .values({
          id,
          providerPattern: parsed.data.providerPattern,
          modelPattern: parsed.data.modelPattern,
          inputPer1m: parsed.data.inputPer1m,
          outputPer1m: parsed.data.outputPer1m,
          cacheReadPer1m: parsed.data.cacheReadPer1m,
          cacheWritePer1m: parsed.data.cacheWritePer1m,
          isActive: parsed.data.isActive ? 1 : 0,
          updatedAt: ts,
        })
        .run();
    } catch (error) {
      if (isSqliteUniqueError(error)) {
        return sendErrorResponse(c, 409, {
          message: `Pricing rule for "${parsed.data.providerPattern}/${parsed.data.modelPattern}" already exists`,
          type: 'conflict_error',
          code: 'pricing_pattern_exists',
        });
      }
      throw error;
    }

    const snapshot = runtime.reloadFromDb();
    const created = snapshot.pricingCatalog.getOverview().custom.find((item) => item.id === id);
    if (!created) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload created pricing rule',
        type: 'api_error',
        code: 'reload_failed',
      });
    }
    return c.json(created, 201);
  });

  admin.patch('/pricing/:id', async (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    const parsed = patchPricingBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const existing = options.db.select().from(modelPricing).where(eq(modelPricing.id, id)).get();
    if (!existing) {
      return sendErrorResponse(c, 404, {
        message: 'Pricing rule not found',
        type: 'not_found_error',
        code: 'pricing_not_found',
      });
    }

    const patch = parsed.data;
    options.db
      .update(modelPricing)
      .set({
        inputPer1m: patch.inputPer1m ?? existing.inputPer1m,
        outputPer1m: patch.outputPer1m ?? existing.outputPer1m,
        cacheReadPer1m: patch.cacheReadPer1m ?? existing.cacheReadPer1m,
        cacheWritePer1m: patch.cacheWritePer1m ?? existing.cacheWritePer1m,
        isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive,
        updatedAt: now(),
      })
      .where(eq(modelPricing.id, id))
      .run();

    const snapshot = runtime.reloadFromDb();
    const updated = snapshot.pricingCatalog.getOverview().custom.find((item) => item.id === id);
    if (!updated) {
      return sendErrorResponse(c, 500, {
        message: 'Failed to reload updated pricing rule',
        type: 'api_error',
        code: 'reload_failed',
      });
    }
    return c.json(updated, 200);
  });

  admin.delete('/pricing/:id', (c) => {
    const runtime = requireRuntime(c);
    if (runtime instanceof Response) {
      return runtime;
    }

    const id = c.req.param('id');
    const existing = options.db
      .select({ id: modelPricing.id })
      .from(modelPricing)
      .where(eq(modelPricing.id, id))
      .get();
    if (!existing) {
      return sendErrorResponse(c, 404, {
        message: 'Pricing rule not found',
        type: 'not_found_error',
        code: 'pricing_not_found',
      });
    }

    options.db.delete(modelPricing).where(eq(modelPricing.id, id)).run();
    runtime.reloadFromDb();
    return c.json({ id, deleted: true }, 200);
  });

  admin.post('/playground/chat', async (c) => {
    return await handlePlaygroundChat(c, options.executor);
  });

  return admin;
}
