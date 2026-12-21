import type { MiddlewareHandler } from 'hono';
import type { AppDatabase } from '../db/client.js';
import {
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
  findVirtualKeyByHash,
  parseAllowedModels,
} from '../db/virtual-keys.js';
import { sendErrorResponse } from '../routes/http-errors.js';
import { hashVirtualKey } from '../security/hash.js';
import { extractBearerToken } from './bearer.js';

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

export function isModelAllowed(
  virtualKey: AuthenticatedVirtualKey,
  requestedModel: string,
): boolean {
  if (virtualKey.allowedModels === null) {
    return true;
  }
  return virtualKey.allowedModels.includes(requestedModel);
}

export function createVirtualKeyAuthMiddleware(
  db: AppDatabase,
): MiddlewareHandler<{ Variables: GatewayVariables }> {
  return async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return sendErrorResponse(c, 401, {
        message: 'Missing or malformed Authorization bearer token',
        type: 'authentication_error',
        code: 'missing_api_key',
      });
    }

    const keyHash = hashVirtualKey(token);
    const record = findVirtualKeyByHash(db, keyHash);
    if (!record || record.id === ADMIN_PLAYGROUND_VIRTUAL_KEY_ID) {
      return sendErrorResponse(c, 401, {
        message: 'Invalid API key',
        type: 'authentication_error',
        code: 'invalid_api_key',
      });
    }

    if (record.isActive !== 1 || record.revokedAt !== null) {
      return sendErrorResponse(c, 401, {
        message: 'API key has been revoked',
        type: 'authentication_error',
        code: 'revoked_api_key',
      });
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
