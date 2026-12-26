import { createHash, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

export const MIN_NON_LOOPBACK_API_KEY_LENGTH = 16;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(normalized);
}

export function assertBindAddressSafety(host: string, apiKey: string | undefined): void {
  if (isLoopbackHost(host)) {
    return;
  }
  const keyLength = apiKey?.trim().length ?? 0;
  if (keyLength < MIN_NON_LOOPBACK_API_KEY_LENGTH) {
    throw new Error(
      `Refusing to bind cli-bridge to non-loopback host "${host}" without CLI_BRIDGE_API_KEY of at least ${MIN_NON_LOOPBACK_API_KEY_LENGTH} characters.`,
    );
  }
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^\s*Bearer\s+(.+?)\s*$/i.exec(authorizationHeader);
  if (!match || !match[1]) {
    return null;
  }
  return match[1];
}

export function createBearerAuthMiddleware(apiKey: string | undefined): MiddlewareHandler {
  return async (c, next) => {
    if (!apiKey) {
      await next();
      return;
    }

    const token = extractBearerToken(c.req.header('authorization'));
    if (!token || !timingSafeEqualString(token, apiKey)) {
      return c.json(
        {
          error: {
            message: 'Missing or invalid Bearer API key for CLI Bridge.',
            type: 'authentication_error',
            param: null,
            code: 'invalid_api_key',
          },
        },
        401,
      );
    }

    await next();
  };
}
