import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDefaultGatewayConfig } from '../../src/config/schema.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  ADMIN_SESSION_COOKIE_NAME,
  LoginRateLimiter,
  signAdminSessionCookie,
} from '../../src/security/admin-session.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-session-auth-tests-32+';

function extractCookiePair(setCookie: string | null): string {
  if (!setCookie) {
    throw new Error('Expected Set-Cookie header');
  }
  const pair = setCookie.split(';')[0]?.trim();
  if (!pair) {
    throw new Error('Expected cookie key=value pair');
  }
  return pair;
}

describe('admin session auth, HMAC cookie, rate limit & CSRF protection', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function setup(options?: { cookieSecure?: boolean; trustProxy?: boolean; now?: () => number }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-admin-auth-test-'));
    tempDirs.push(dir);
    const conn = createDatabase(path.join(dir, 'gateway.sqlite'));
    openConns.push(conn);
    runMigrations(conn.db);

    const logLines: string[] = [];
    const logger = createLogger('info', (line) => logLines.push(line));
    const rateLimiter = new LoginRateLimiter({ now: options?.now });

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config: {
        env: {
          PORT: 8787,
          HOST: '127.0.0.1',
          LOG_LEVEL: 'error',
          DATABASE_PATH: path.join(dir, 'gateway.sqlite'),
          CONFIG_PATH: path.join(dir, 'missing.yaml'),
          ADMIN_MASTER_KEY: ADMIN_KEY,
          COOKIE_SECURE: options?.cookieSecure,
          TRUST_PROXY: options?.trustProxy,
          ENCRYPTION_MASTER_KEY: undefined,
        },
        gateway: createDefaultGatewayConfig(),
      },
      logger,
      rateLimiter,
      now: options?.now,
    });

    return { app, logLines };
  }

  afterEach(() => {
    while (openConns.length > 0) {
      openConns.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('issues signed HttpOnly SameSite=Strict cookie on login and supports /me and /logout', async () => {
    let nowMs = 1_750_000_000_000;
    const { app, logLines } = setup({ now: () => nowMs });

    const loginRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { authenticated: boolean; expiresAt: number };
    expect(loginBody.authenticated).toBe(true);
    expect(loginBody.expiresAt).toBe(Math.floor(nowMs / 1000) * 1000 + 43200 * 1000);

    const setCookie = loginRes.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain(`${ADMIN_SESSION_COOKIE_NAME}=v1.`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=43200');
    expect(setCookie).not.toContain('; Secure');

    const cookiePair = extractCookiePair(setCookie);
    const cookieVal = cookiePair.slice(cookiePair.indexOf('=') + 1);
    expect(cookieVal.split('.')).toHaveLength(4);

    // GET /admin/auth/me with cookie -> cookie mode
    const meCookie = await app.request('/admin/auth/me', {
      headers: { Cookie: cookiePair },
    });
    expect(meCookie.status).toBe(200);
    expect(await meCookie.json()).toEqual({ authenticated: true, authMode: 'cookie' });

    // GET /admin/auth/me with Bearer -> bearer mode
    const meBearer = await app.request('/admin/auth/me', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(meBearer.status).toBe(200);
    expect(await meBearer.json()).toEqual({ authenticated: true, authMode: 'bearer' });

    // Tampered cookie -> 401
    const tampered = `${cookieVal.slice(0, -1)}${cookieVal.endsWith('0') ? '1' : '0'}`;
    const meTampered = await app.request('/admin/auth/me', {
      headers: { Cookie: `${ADMIN_SESSION_COOKIE_NAME}=${tampered}` },
    });
    expect(meTampered.status).toBe(401);

    // Expired cookie -> 401
    nowMs += 43201 * 1000;
    const meExpired = await app.request('/admin/auth/me', {
      headers: { Cookie: cookiePair },
    });
    expect(meExpired.status).toBe(401);

    // Refresh cookie and test logout CSRF enforcement.
    const freshCookie = signAdminSessionCookie(ADMIN_KEY, nowMs).cookieValue;
    const logoutNoCsrf = await app.request('/admin/auth/logout', {
      method: 'POST',
      headers: { Cookie: `${ADMIN_SESSION_COOKIE_NAME}=${freshCookie}` },
    });
    expect(logoutNoCsrf.status).toBe(403);

    const logoutOk = await app.request('/admin/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `${ADMIN_SESSION_COOKIE_NAME}=${freshCookie}`,
        'X-Requested-With': 'fetch',
      },
    });
    expect(logoutOk.status).toBe(200);
    expect(await logoutOk.json()).toEqual({ ok: true });
    expect(logoutOk.headers.get('set-cookie')).toContain('Max-Age=0');

    const logs = logLines.join('\n');
    expect(logs).not.toContain(ADMIN_KEY);
    expect(logs).not.toContain(cookieVal);
  });

  it('sets Secure cookie flag when COOKIE_SECURE=true or X-Forwarded-Proto: https', async () => {
    const httpApp = setup({ cookieSecure: false }).app;
    const viaProxyRes = await httpApp.request('/admin/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https, http',
      },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(viaProxyRes.status).toBe(200);
    expect(viaProxyRes.headers.get('set-cookie')).toContain('; Secure');

    const secureFlagApp = setup({ cookieSecure: true }).app;
    const forcedSecureRes = await secureFlagApp.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(forcedSecureRes.status).toBe(200);
    expect(forcedSecureRes.headers.get('set-cookie')).toContain('; Secure');
  });

  it('rate-limits failed logins to 10 attempts per 5 minutes per IP with 429 Retry-After', async () => {
    let nowMs = 2_000_000;
    const { app } = setup({ trustProxy: true, now: () => nowMs });

    for (let i = 0; i < 10; i += 1) {
      const res = await app.request('/admin/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ key: 'wrong-key' }),
      });
      expect(res.status).toBe(401);
    }

    // 11th attempt from same IP -> 429 with Retry-After header.
    const blockedRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(blockedRes.status).toBe(429);
    const retryAfter = Number(blockedRes.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(300);

    // Separate IP is unaffected.
    const otherIpRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.20',
      },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(otherIpRes.status).toBe(200);

    // Advance past 5-minute window -> IP unblocked.
    nowMs += 5 * 60 * 1000 + 1;
    const unblockedRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.10',
      },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(unblockedRes.status).toBe(200);
  });

  it('enforces X-Requested-With: fetch for cookie-authenticated mutations while allowing Bearer without it', async () => {
    const { app } = setup();

    const loginRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    const cookiePair = extractCookiePair(loginRes.headers.get('set-cookie'));

    // Cookie GET allowed without CSRF header.
    const getWithCookie = await app.request('/admin/presets', {
      headers: { Cookie: cookiePair },
    });
    expect(getWithCookie.status).toBe(200);

    // Cookie POST without X-Requested-With -> 403.
    const postNoCsrf = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'blocked' }),
    });
    expect(postNoCsrf.status).toBe(403);

    // Cookie POST with wrong X-Requested-With -> 403.
    const postWrongCsrf = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'blocked' }),
    });
    expect(postWrongCsrf.status).toBe(403);

    // Cookie POST with X-Requested-With: fetch -> 201.
    const postWithCsrf = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'cookie-created' }),
    });
    expect(postWithCsrf.status).toBe(201);
    const created = (await postWithCsrf.json()) as { id: string };

    // Cookie DELETE without CSRF header -> 403.
    const delNoCsrf = await app.request(`/admin/virtual-keys/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookiePair },
    });
    expect(delNoCsrf.status).toBe(403);

    // Cookie DELETE with CSRF header -> 200.
    const delOk = await app.request(`/admin/virtual-keys/${created.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: cookiePair,
        'X-Requested-With': 'fetch',
      },
    });
    expect(delOk.status).toBe(200);

    // Explicit invalid Authorization header does NOT fall back to a valid cookie.
    const badBearerWithGoodCookie = await app.request('/admin/presets', {
      headers: {
        Authorization: 'Bearer invalid-token',
        Cookie: cookiePair,
      },
    });
    expect(badBearerWithGoodCookie.status).toBe(401);

    // Bearer mutation works without X-Requested-With.
    const bearerPost = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'bearer-created' }),
    });
    expect(bearerPost.status).toBe(201);
  });
});
