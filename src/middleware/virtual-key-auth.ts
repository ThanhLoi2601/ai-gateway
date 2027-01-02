import type { MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { BudgetGuard, formatBudgetExceededMessage } from '../core/budget-guard.js';
import { SlidingWindowRateLimiter } from '../core/rate-limiter.js';
import { type TraceEndpoint, serializeSafeTrace } from '../core/trace.js';
import type { AppDatabase } from '../db/client.js';
import type { UsageQueue } from '../db/usage-queue.js';
import {
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
  findVirtualKeyByHash,
  parseAllowedModels,
  resolveEffectiveMaxUsdPerDay,
  resolveEffectiveMaxUsdPerMonth,
  resolveEffectiveRpmLimit,
} from '../db/virtual-keys.js';
import {
  isAnthropicMessagesPath,
  sendAnthropicErrorResponse,
  sendErrorResponse,
} from '../routes/http-errors.js';
import { hashVirtualKey } from '../security/hash.js';
import { extractBearerToken } from './bearer.js';

export const DEFAULT_VKEY_MAX_TRACKED_KEYS = 10_000;

export interface AuthenticatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rpmLimit?: number | null;
  maxUsdPerDay?: number | null;
  maxUsdPerMonth?: number | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
}

export interface GatewayVariables {
  requestId: string;
  virtualKey?: AuthenticatedVirtualKey;
  adminAuthMode?: 'cookie' | 'bearer';
}

export { SlidingWindowRateLimiter as VirtualKeyRateLimiter };

export interface VirtualKeyAuthOptions {
  errorFormat?: 'openai' | 'anthropic' | 'auto';
  allowXApiKey?: boolean;
  usageQueue?: UsageQueue;
  rateLimiter?: SlidingWindowRateLimiter;
  budgetGuard?: BudgetGuard;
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

function resolveTraceEndpoint(pathname: string): TraceEndpoint | null {
  if (pathname === '/v1/chat/completions' || pathname === '/chat/completions') {
    return '/v1/chat/completions';
  }
  if (pathname === '/v1/responses' || pathname === '/responses') {
    return '/v1/responses';
  }
  if (pathname === '/v1/messages' || pathname === '/messages') {
    return '/v1/messages';
  }
  if (pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens') {
    return '/v1/messages/count_tokens';
  }
  return null;
}

export function createVirtualKeyAuthMiddleware(
  db: AppDatabase,
  options?: VirtualKeyAuthOptions,
): MiddlewareHandler<{ Variables: GatewayVariables }> {
  const errorFormat = options?.errorFormat ?? 'auto';
  const now = options?.now ?? (() => Date.now());
  const rateLimiter =
    options?.rateLimiter ?? new SlidingWindowRateLimiter({ now, enableCleanupTimer: false });
  const budgetGuard =
    options?.budgetGuard ?? new BudgetGuard({ db, usageQueue: options?.usageQueue, now });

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

    const rpmLimit = resolveEffectiveRpmLimit(record);
    const maxUsdPerDay = resolveEffectiveMaxUsdPerDay(record);
    const maxUsdPerMonth = resolveEffectiveMaxUsdPerMonth(record);

    const isPost = c.req.method.toUpperCase() === 'POST';
    const traceEndpoint = isPost ? resolveTraceEndpoint(c.req.path) : null;
    const isCountTokens = traceEndpoint === '/v1/messages/count_tokens';
    const shouldCheckBudget = traceEndpoint !== null && !isCountTokens;
    const shouldCheckRpm = traceEndpoint !== null;

    if (shouldCheckBudget && (maxUsdPerDay !== null || maxUsdPerMonth !== null)) {
      const budgetResult = budgetGuard.checkBudget(record.id, {
        maxUsdPerDay,
        maxUsdPerMonth,
      });
      if (!budgetResult.allowed) {
        const message = formatBudgetExceededMessage(
          budgetResult.period,
          budgetResult.spentUsd,
          budgetResult.limitUsd,
        );
        c.header('Retry-After', String(budgetResult.retryAfterSec));
        c.header('X-Gateway-Budget-Exceeded', budgetResult.period);

        options?.usageQueue?.enqueue({
          requestId: c.get('requestId') ?? 'guard',
          virtualKeyId: record.id,
          requestedModel: 'unknown',
          resolvedProvider: 'gateway',
          resolvedModel: 'unknown',
          credentialLabel: null,
          isStream: false,
          statusCode: 429,
          errorCode: 'budget_exceeded',
          fallbackCount: 0,
          latencyMs: 0,
          ttftMs: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          source: 'api',
          traceJson: serializeSafeTrace({
            endpoint: traceEndpoint,
            attempts: [],
            rejectionReason:
              budgetResult.period === 'daily' ? 'budget_exceeded_daily' : 'budget_exceeded_monthly',
          }),
          createdAt: now(),
        });

        return respondError(429, {
          message,
          type: useAnthropicErrors ? 'rate_limit_error' : 'insufficient_quota',
          code: 'budget_exceeded',
        });
      }
    }

    if (shouldCheckRpm && rpmLimit !== null) {
      const rateLimit = rateLimiter.consume(record.id, rpmLimit);
      c.header('X-RateLimit-Limit-Requests', String(rateLimit.limit));
      c.header('X-RateLimit-Remaining-Requests', String(rateLimit.remaining));
      if (!rateLimit.allowed) {
        c.header('Retry-After', String(rateLimit.retryAfterSec));

        options?.usageQueue?.enqueue({
          requestId: c.get('requestId') ?? 'guard',
          virtualKeyId: record.id,
          requestedModel: 'unknown',
          resolvedProvider: 'gateway',
          resolvedModel: 'unknown',
          credentialLabel: null,
          isStream: false,
          statusCode: 429,
          errorCode: 'rate_limit_exceeded',
          fallbackCount: 0,
          latencyMs: 0,
          ttftMs: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          source: 'api',
          traceJson: serializeSafeTrace({
            endpoint: traceEndpoint,
            attempts: [],
            rejectionReason: 'rate_limit_exceeded',
          }),
          createdAt: now(),
        });

        return respondError(429, {
          message: `Virtual key rate limit exceeded (${rpmLimit} requests per minute)`,
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
        });
      }
    }

    c.set('virtualKey', {
      id: record.id,
      name: record.name,
      keyPrefix: record.keyPrefix,
      allowedModels: parseAllowedModels(record.allowedModelsJson),
      rpmLimit,
      maxUsdPerDay,
      maxUsdPerMonth,
      rateLimitRpm: rpmLimit,
      monthlyBudgetUsd: maxUsdPerMonth,
    });

    await next();
  };
}
