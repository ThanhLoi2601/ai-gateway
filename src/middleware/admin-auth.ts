import type { Context, MiddlewareHandler } from 'hono';
import { sendErrorResponse } from '../routes/http-errors.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  parseCookieHeader,
  verifyAdminSessionCookie,
} from '../security/admin-session.js';
import { timingSafeStringEqual } from '../security/hash.js';
import { extractBearerToken } from './bearer.js';
import type { GatewayVariables } from './virtual-key-auth.js';

const STATE_CHANGING_METHODS: ReadonlySet<string> = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export interface AdminAuthMiddlewareOptions {
  adminMasterKey: string;
  now?: () => number;
  exempt?: (c: Context<{ Variables: GatewayVariables }>) => boolean;
}

export function createAdminAuthMiddleware(
  optionsOrKey: string | AdminAuthMiddlewareOptions,
): MiddlewareHandler<{ Variables: GatewayVariables }> {
  const options: AdminAuthMiddlewareOptions =
    typeof optionsOrKey === 'string' ? { adminMasterKey: optionsOrKey } : optionsOrKey;
  const { adminMasterKey, exempt } = options;
  const now = options.now ?? (() => Date.now());

  return async (c, next) => {
    if (exempt?.(c)) {
      await next();
      return;
    }

    const authHeader = c.req.header('authorization');
    if (authHeader !== undefined) {
      const token = extractBearerToken(authHeader);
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

      c.set('adminAuthMode', 'bearer');
      await next();
      return;
    }

    const cookieValue = parseCookieHeader(c.req.header('cookie'), ADMIN_SESSION_COOKIE_NAME);
    if (cookieValue !== null) {
      const verified = verifyAdminSessionCookie(cookieValue, adminMasterKey, now());
      if (verified.valid) {
        if (STATE_CHANGING_METHODS.has(c.req.method.toUpperCase())) {
          const requestedWith = c.req.header('x-requested-with')?.trim().toLowerCase();
          if (requestedWith !== 'fetch') {
            return sendErrorResponse(c, 403, {
              message:
                'Missing required X-Requested-With: fetch header for cookie-authenticated request',
              type: 'permission_error',
              code: 'csrf_header_required',
            });
          }
        }

        c.set('adminAuthMode', 'cookie');
        await next();
        return;
      }
    }

    return sendErrorResponse(c, 401, {
      message: 'Invalid or missing admin credentials',
      type: 'authentication_error',
      code: 'invalid_admin_key',
    });
  };
}
