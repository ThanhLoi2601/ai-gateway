import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { GatewayVariables } from '../middleware/virtual-key-auth.js';
import {
  ADMIN_SESSION_TTL_SEC,
  LoginRateLimiter,
  buildSessionSetCookieHeader,
  shouldUseSecureCookie,
  signAdminSessionCookie,
} from '../security/admin-session.js';
import { timingSafeStringEqual } from '../security/hash.js';
import { sendErrorResponse } from './http-errors.js';

const loginBodySchema = z.object({
  key: z.string().min(1, 'key must not be empty'),
});

export interface AdminAuthRoutesOptions {
  adminMasterKey: string;
  cookieSecure?: boolean;
  trustProxy?: boolean;
  rateLimiter?: LoginRateLimiter;
  now?: () => number;
}

function extractClientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwardedFor = c.req.header('x-forwarded-for');
    if (forwardedFor) {
      const firstIp = forwardedFor.split(',')[0]?.trim();
      if (firstIp) {
        return firstIp;
      }
    }

    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) {
      return realIp;
    }
  }

  const rawEnv = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remoteAddress = rawEnv?.incoming?.socket?.remoteAddress?.trim();
  if (remoteAddress) {
    return remoteAddress;
  }

  return 'unknown';
}

export function createAdminAuthRoutes(
  options: AdminAuthRoutesOptions,
): Hono<{ Variables: GatewayVariables }> {
  const auth = new Hono<{ Variables: GatewayVariables }>();
  const cookieSecure = options.cookieSecure ?? false;
  const trustProxy = options.trustProxy ?? false;
  const now = options.now ?? (() => Date.now());
  const rateLimiter = options.rateLimiter ?? new LoginRateLimiter({ now });

  auth.post('/login', async (c) => {
    const clientIp = extractClientIp(c, trustProxy);
    const limitStatus = rateLimiter.check(clientIp);
    if (!limitStatus.allowed) {
      c.header('Retry-After', String(limitStatus.retryAfterSec));
      return sendErrorResponse(c, 429, {
        message: 'Too many failed login attempts. Please try again later.',
        type: 'rate_limit_error',
        code: 'rate_limited',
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

    const parsed = loginBodySchema.safeParse(rawBody);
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

    if (
      options.adminMasterKey.length === 0 ||
      !timingSafeStringEqual(parsed.data.key, options.adminMasterKey)
    ) {
      rateLimiter.recordFailure(clientIp);
      return sendErrorResponse(c, 401, {
        message: 'Invalid admin key',
        type: 'authentication_error',
        code: 'invalid_admin_key',
      });
    }

    rateLimiter.reset(clientIp);
    const session = signAdminSessionCookie(options.adminMasterKey, now());
    const secure = shouldUseSecureCookie(cookieSecure, c.req.header('x-forwarded-proto'));
    c.header(
      'Set-Cookie',
      buildSessionSetCookieHeader(session.cookieValue, {
        maxAgeSec: ADMIN_SESSION_TTL_SEC,
        secure,
      }),
    );

    return c.json({ authenticated: true, expiresAt: session.expiresAt }, 200);
  });

  auth.post('/logout', (c) => {
    const secure = shouldUseSecureCookie(cookieSecure, c.req.header('x-forwarded-proto'));
    c.header(
      'Set-Cookie',
      buildSessionSetCookieHeader('', {
        maxAgeSec: 0,
        secure,
      }),
    );
    return c.json({ ok: true }, 200);
  });

  auth.get('/me', (c) => {
    const authMode = c.get('adminAuthMode');
    if (!authMode) {
      return sendErrorResponse(c, 401, {
        message: 'Not authenticated',
        type: 'authentication_error',
        code: 'invalid_admin_key',
      });
    }
    return c.json({ authenticated: true, authMode }, 200);
  });

  return auth;
}
