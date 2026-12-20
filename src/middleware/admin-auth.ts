import type { MiddlewareHandler } from 'hono';
import { sendErrorResponse } from '../routes/http-errors.js';
import { timingSafeStringEqual } from '../security/hash.js';
import { extractBearerToken } from './bearer.js';
import type { GatewayVariables } from './virtual-key-auth.js';

export function createAdminAuthMiddleware(
  adminMasterKey: string,
): MiddlewareHandler<{ Variables: GatewayVariables }> {
  return async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (
      adminMasterKey.length === 0 ||
      token === null ||
      !timingSafeStringEqual(token, adminMasterKey)
    ) {
      return sendErrorResponse(c, 401, {
        message: 'Invalid or missing admin credentials',
        type: 'authentication_error',
        code: 'invalid_admin_key',
      });
    }

    await next();
  };
}
