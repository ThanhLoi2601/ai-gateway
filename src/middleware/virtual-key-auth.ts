import type { MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppDatabase } from '../db/client.js';
import type { UsageQueue } from '../db/usage-queue.js';
import { getVirtualKeySpendSince } from '../db/usage.js';
import {
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
  findVirtualKeyByHash,
  parseAllowedModels,
} from '../db/virtual-keys.js';
import {
  isAnthropicMessagesPath,
  sendAnthropicErrorResponse,
  sendErrorResponse,
} from '../routes/http-errors.js';
import { hashVirtualKey } from '../security/hash.js';
import { extractBearerToken } from './bearer.js';

const RPM_WINDOW_MS = 60_000;
export const DEFAULT_VKEY_MAX_TRACKED_KEYS = 10_000;

export interface AuthenticatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
}

export interface GatewayVariables {
  requestId: string;
  virtualKey?: AuthenticatedVirtualKey;
  adminAuthMode?: 'cookie' | 'bearer';
}

export interface VirtualKeyRateLimiterOptions {
  maxTrackedKeys?: number;
  now?: () => number;
}

export type VirtualKeyRateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number };

export class VirtualKeyRateLimiter {
  private readonly maxTrackedKeys: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(options: VirtualKeyRateLimiterOptions = {}) {
    this.maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? DEFAULT_VKEY_MAX_TRACKED_KEYS);
    this.now = options.now ?? (() => Date.now());
  }

  consume(virtualKeyId: string, limitRpm: number): VirtualKeyRateLimitResult {
    const nowMs = this.now();
    const active = this.prune(virtualKeyId, nowMs);
    if (active.length >= limitRpm) {
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + RPM_WINDOW_MS - nowMs);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    if (!this.hits.has(virtualKeyId) && this.hits.size >= this.maxTrackedKeys) {
      this.pruneExpiredEntries(nowMs);
      while (this.hits.size >= this.maxTrackedKeys) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.hits.delete(oldestKey);
      }
    }

    active.push(nowMs);
    this.hits.delete(virtualKeyId);
    this.hits.set(virtualKeyId, active);
    return { allowed: true };
  }

  private pruneExpiredEntries(nowMs: number): void {
    const cutoff = nowMs - RPM_WINDOW_MS;
    for (const [key, timestamps] of this.hits.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.hits.delete(key);
      } else if (active.length !== timestamps.length) {
        this.hits.set(key, active);
      }
    }
  }

  private prune(virtualKeyId: string, nowMs: number): number[] {
    const existing = this.hits.get(virtualKeyId);
    if (!existing || existing.length === 0) {
      return [];
    }
    const cutoff = nowMs - RPM_WINDOW_MS;
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.hits.delete(virtualKeyId);
      return [];
    }
    if (active.length !== existing.length) {
      this.hits.set(virtualKeyId, active);
    }
    return active;
  }
}

export interface VirtualKeyAuthOptions {
  errorFormat?: 'openai' | 'anthropic' | 'auto';
  allowXApiKey?: boolean;
  usageQueue?: UsageQueue;
  rateLimiter?: VirtualKeyRateLimiter;
  now?: () => number;
}

export function isModelAllowed(
  virtualKey: AuthenticatedVirtualKey,
  requestedModel: string,
): boolean {
  if (virtualKey.allowedModels === null) {
    return true;
  }
  return virtualKey.allowedModels.includes(requestedModel);
}

function getUtcMonthStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export function createVirtualKeyAuthMiddleware(
  db: AppDatabase,
  options?: VirtualKeyAuthOptions,
): MiddlewareHandler<{ Variables: GatewayVariables }> {
  const errorFormat = options?.errorFormat ?? 'auto';
  const now = options?.now ?? (() => Date.now());
  const rateLimiter = options?.rateLimiter ?? new VirtualKeyRateLimiter({ now });

  return async (c, next) => {
    const isAnthropicPath = isAnthropicMessagesPath(c.req.path);
    const useAnthropicErrors =
      errorFormat === 'anthropic' || (errorFormat === 'auto' && isAnthropicPath);
    const allowXApiKey = options?.allowXApiKey ?? isAnthropicPath;

    const respondError = (
      status: ContentfulStatusCode,
      error: { message: string; type: string; code: string },
    ): Response => {
      if (useAnthropicErrors) {
        return sendAnthropicErrorResponse(c, status, error);
      }
      return sendErrorResponse(c, status, error);
    };

    const rawXApiKey = allowXApiKey ? c.req.header('x-api-key')?.trim() : undefined;
    const token =
      rawXApiKey && rawXApiKey.length > 0
        ? rawXApiKey
        : extractBearerToken(c.req.header('authorization'));

    if (!token) {
      return respondError(401, {
        message: allowXApiKey
          ? 'Missing or malformed API key (expected x-api-key or Authorization Bearer token)'
          : 'Missing or malformed Authorization bearer token',
        type: 'authentication_error',
        code: 'missing_api_key',
      });
    }

    const keyHash = hashVirtualKey(token);
    const record = findVirtualKeyByHash(db, keyHash);
    if (!record || record.id === ADMIN_PLAYGROUND_VIRTUAL_KEY_ID) {
      return respondError(401, {
        message: 'Invalid API key',
        type: 'authentication_error',
        code: 'invalid_api_key',
      });
    }

    if (record.isActive !== 1 || record.revokedAt !== null) {
      return respondError(401, {
        message: 'API key has been revoked',
        type: 'authentication_error',
        code: 'revoked_api_key',
      });
    }

    if (record.rateLimitRpm !== null) {
      const rateLimit = rateLimiter.consume(record.id, record.rateLimitRpm);
      if (!rateLimit.allowed) {
        c.header('Retry-After', String(rateLimit.retryAfterSec));
        return respondError(429, {
          message: `Virtual key rate limit exceeded (${record.rateLimitRpm} requests per minute)`,
          type: 'rate_limit_error',
          code: 'virtual_key_rate_limited',
        });
      }
    }

    if (record.monthlyBudgetUsd !== null) {
      const monthStartMs = getUtcMonthStartMs(now());
      const persistedSpend = getVirtualKeySpendSince(db, record.id, monthStartMs);
      const pendingSpend =
        options?.usageQueue?.getPendingCostForVirtualKey(record.id, monthStartMs) ?? 0;
      if (persistedSpend + pendingSpend >= record.monthlyBudgetUsd) {
        return respondError(429, {
          message: `Virtual key monthly budget exceeded ($${record.monthlyBudgetUsd})`,
          type: 'rate_limit_error',
          code: 'monthly_budget_exceeded',
        });
      }
    }

    c.set('virtualKey', {
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      allowedModels: parseAllowedModels(record.allowedModelsJson),
      rateLimitRpm: record.rateLimitRpm,
      monthlyBudgetUsd: record.monthlyBudgetUsd,
    });

    await next();
  };
}
