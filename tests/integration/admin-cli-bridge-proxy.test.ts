import { mkdtempSync, rmSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDefaultGatewayConfig } from '../../src/config/schema.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-cli-bridge-proxy-32+';
const BRIDGE_KEY = 'bridge-proxy-secret-token-123456';

function extractCookiePair(setCookie: string | null): string {
  if (!setCookie) {
    throw new Error('Expected Set-Cookie header');
  }
  const pair = setCookie.split(';')[0]?.trim();
  if (!pair) {
    throw new Error('Expected cookie pair');
  }
  return pair;
}

describe('ai-gateway thin admin proxy (/admin/cli-bridge/*)', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const servers: Server[] = [];

  async function startMockBridge(
    handler: (
      url: string,
      method: string,
      headers: Record<string, string | string[] | undefined>,
      body: string,
      res: import('node:http').ServerResponse,
    ) => void,
  ): Promise<{ baseUrl: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        handler(
          req.url ?? '/',
          req.method ?? 'GET',
          req.headers,
          Buffer.concat(chunks).toString('utf8'),
          res,
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  }

  function setupGateway(options: {
    cliBridgeUrl?: string;
    cliBridgeApiKey?: string;
    runtimeBridgeProviderBaseUrl?: string;
    runtimeBridgeProviderKey?: string;
    fetchImpl?: typeof fetch;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gw-proxy-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);

    const gateway = createDefaultGatewayConfig();
    if (options.runtimeBridgeProviderBaseUrl) {
      gateway.providers['host-cli-bridge'] = {
        type: 'openai_compat',
        baseUrl: options.runtimeBridgeProviderBaseUrl,
        supportsStreamIncludeUsage: true,
        keys: [
          {
            label: 'default',
            apiKey: options.runtimeBridgeProviderKey ?? BRIDGE_KEY,
          },
        ],
      };
    }

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config: {
        env: {
          PORT: 0,
          HOST: '127.0.0.1',
          LOG_LEVEL: 'error',
          DATABASE_PATH: dbPath,
          CONFIG_PATH: path.join(dir, 'missing.yaml'),
          ADMIN_MASTER_KEY: ADMIN_KEY,
          CLI_BRIDGE_URL: options.cliBridgeUrl,
          CLI_BRIDGE_API_KEY: options.cliBridgeApiKey,
          ENCRYPTION_MASTER_KEY: undefined,
        },
        gateway,
      },
      logger: createLogger('error', () => {}),
      fetchImpl: options.fetchImpl,
    });

    return { app };
  }

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const c of openConns.splice(0)) {
      c.close();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('enforces 401 unauthenticated, 403 CSRF on cookie mutations, and 404 for non-whitelisted / traversal paths', async () => {
    const mock = await startMockBridge((_url, _method, _headers, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const { app } = setupGateway({
      cliBridgeUrl: mock.baseUrl,
      cliBridgeApiKey: BRIDGE_KEY,
    });

    // Unauthenticated -> 401
    expect((await app.request('/admin/cli-bridge/clis')).status).toBe(401);

    // Login to get session cookie
    const loginRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    // Cookie mutation missing X-Requested-With -> 403
    const csrfBlocked = await app.request('/admin/cli-bridge/clis/refresh', {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(csrfBlocked.status).toBe(403);
    expect(((await csrfBlocked.json()) as { error: { code: string } }).error.code).toBe(
      'csrf_header_required',
    );

    // Cookie mutation with X-Requested-With: fetch -> 200
    const csrfAllowed = await app.request('/admin/cli-bridge/clis/refresh', {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Requested-With': 'fetch' },
    });
    expect(csrfAllowed.status).toBe(200);

    // Non-whitelisted routes -> 404
    const blockedRoutes = [
      '/admin/cli-bridge/v1/chat/completions',
      '/admin/cli-bridge/secret',
      '/admin/cli-bridge/clis/../../etc/passwd',
      '/admin/cli-bridge/clis/%2e%2e/install',
      '/admin/cli-bridge/accounts/acc_1%2F..%2Fsecret',
    ];
    for (const route of blockedRoutes) {
      const res = await app.request(route, {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      });
      expect(res.status).toBe(404);
    }
  });

  it('resolves host-cli-bridge from runtime (stripping /v1) and never forwards browser cookie or ADMIN_MASTER_KEY', async () => {
    const seenRequests: Array<{
      url: string;
      method: string;
      auth: string | undefined;
      cookie: string | undefined;
    }> = [];

    const mock = await startMockBridge((url, method, reqHeaders, _body, res) => {
      seenRequests.push({
        url,
        method,
        auth: typeof reqHeaders.authorization === 'string' ? reqHeaders.authorization : undefined,
        cookie: typeof reqHeaders.cookie === 'string' ? reqHeaders.cookie : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ toolsDir: '/tmp/tools', clis: [] }));
    });

    const { app } = setupGateway({
      runtimeBridgeProviderBaseUrl: `${mock.baseUrl}/v1`,
      runtimeBridgeProviderKey: BRIDGE_KEY,
    });

    const loginRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    const cookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    const res = await app.request('/admin/cli-bridge/clis', {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    expect(seenRequests[0]).toEqual({
      url: '/admin/clis',
      method: 'GET',
      auth: `Bearer ${BRIDGE_KEY}`,
      cookie: undefined,
    });

    // Also verify Bearer ADMIN_MASTER_KEY is replaced with BRIDGE_KEY, never leaked
    const bearerRes = await app.request('/admin/cli-bridge/accounts?driver=agy', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(bearerRes.status).toBe(200);
    expect(seenRequests[1]).toEqual({
      url: '/admin/accounts?driver=agy',
      method: 'GET',
      auth: `Bearer ${BRIDGE_KEY}`,
      cookie: undefined,
    });
    expect(seenRequests[1]?.auth).not.toContain(ADMIN_KEY);
  });

  it('returns 503 cli_bridge_offline when the host CLI bridge is unreachable', async () => {
    const offlineFetch: typeof fetch = async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    };
    const { app } = setupGateway({
      cliBridgeUrl: 'http://127.0.0.1:19999',
      fetchImpl: offlineFetch,
    });

    const res = await app.request('/admin/cli-bridge/clis', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      error: { code: string; targetUrl: string; hint: string };
    };
    expect(body.error.code).toBe('cli_bridge_offline');
    expect(body.error.targetUrl).toBe('http://127.0.0.1:19999');
    expect(body.error.hint).toContain('pnpm dev:bridge');
  });

  it('forwards SSE streams live and aborts upstream when client disconnects', async () => {
    let upstreamAborted = false;
    const mock = await startMockBridge((url, _method, _headers, _body, res) => {
      if (url === '/admin/clis/jobs/job_1/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write('event: log\ndata: {"line":"step 1"}\n\n');
        const timer = setInterval(() => {
          res.write('event: log\ndata: {"line":"tick"}\n\n');
        }, 50);
        res.on('close', () => {
          clearInterval(timer);
          upstreamAborted = true;
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { app } = setupGateway({
      cliBridgeUrl: mock.baseUrl,
      cliBridgeApiKey: BRIDGE_KEY,
    });

    const controller = new AbortController();
    const res = await app.request('/admin/cli-bridge/clis/jobs/job_1/stream', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain('step 1');

    controller.abort();
    await reader?.cancel().catch(() => {});

    const deadline = Date.now() + 1500;
    while (!upstreamAborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(upstreamAborted).toBe(true);
  });

  it('proxies GET /admin/cli-bridge/models to /v1/models with normalized driver/model entries and enforces admin auth', async () => {
    const seenRequests: Array<{
      url: string;
      method: string;
      auth: string | undefined;
      cookie: string | undefined;
    }> = [];

    const mock = await startMockBridge((url, method, reqHeaders, _body, res) => {
      seenRequests.push({
        url,
        method,
        auth: typeof reqHeaders.authorization === 'string' ? reqHeaders.authorization : undefined,
        cookie: typeof reqHeaders.cookie === 'string' ? reqHeaders.cookie : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'agy', object: 'model', owned_by: 'cli-bridge:agy' },
            { id: 'agy/gemini-2.5-pro', object: 'model', owned_by: 'cli-bridge:agy' },
            { id: 'claude', object: 'model', owned_by: 'cli-bridge:claude' },
            { id: 'claude/sonnet', object: 'model', owned_by: 'cli-bridge:claude' },
            {
              id: 'opencode/anthropic/claude-3-5-sonnet',
              object: 'model',
              owned_by: 'cli-bridge:opencode',
            },
            { id: 'claude/sonnet', object: 'model', owned_by: 'cli-bridge:claude' },
          ],
        }),
      );
    });

    const { app } = setupGateway({
      runtimeBridgeProviderBaseUrl: `${mock.baseUrl}/v1`,
      runtimeBridgeProviderKey: BRIDGE_KEY,
    });

    // Unauthenticated -> 401
    expect((await app.request('/admin/cli-bridge/models')).status).toBe(401);

    // Cookie-authenticated request -> proxies to /v1/models with bridge Bearer token, no cookie forwarded
    const loginRes = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ADMIN_KEY }),
    });
    const cookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    const res = await app.request('/admin/cli-bridge/models', {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(200);
    expect(seenRequests[0]).toEqual({
      url: '/v1/models',
      method: 'GET',
      auth: `Bearer ${BRIDGE_KEY}`,
      cookie: undefined,
    });

    const payload = (await res.json()) as {
      object: string;
      data: Array<{ id: string; object: string; owned_by: string }>;
      models: Array<{ id: string; driver: string; model: string | null }>;
    };
    expect(payload.object).toBe('list');
    expect(payload.data).toHaveLength(5);
    expect(payload.models).toEqual([
      { id: 'agy', driver: 'agy', model: null },
      { id: 'agy/gemini-2.5-pro', driver: 'agy', model: 'gemini-2.5-pro' },
      { id: 'claude', driver: 'claude', model: null },
      { id: 'claude/sonnet', driver: 'claude', model: 'sonnet' },
      {
        id: 'opencode/anthropic/claude-3-5-sonnet',
        driver: 'opencode',
        model: 'anthropic/claude-3-5-sonnet',
      },
    ]);
  });

  it('returns clean 503 offline and 502 upstream errors for GET /admin/cli-bridge/models', async () => {
    // 1) Offline bridge -> 503 cli_bridge_offline
    const offlineFetch: typeof fetch = async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    };
    const { app: offlineApp } = setupGateway({
      cliBridgeUrl: 'http://127.0.0.1:19999',
      fetchImpl: offlineFetch,
    });
    const offlineRes = await offlineApp.request('/admin/cli-bridge/models', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(offlineRes.status).toBe(503);
    const offlineBody = (await offlineRes.json()) as { error: { code: string } };
    expect(offlineBody.error.code).toBe('cli_bridge_offline');

    // 2) Upstream returns non-JSON 502 HTML -> clean 502 JSON error
    const htmlErrMock = await startMockBridge((_url, _method, _headers, _body, res) => {
      res.writeHead(502, { 'Content-Type': 'text/html' });
      res.end('<html><body>Bad Gateway</body></html>');
    });
    const { app: htmlErrApp } = setupGateway({
      cliBridgeUrl: htmlErrMock.baseUrl,
      cliBridgeApiKey: BRIDGE_KEY,
    });
    const htmlErrRes = await htmlErrApp.request('/admin/cli-bridge/models', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(htmlErrRes.status).toBe(502);
    const htmlErrBody = (await htmlErrRes.json()) as { error: { code: string } };
    expect(htmlErrBody.error.code).toBe('cli_bridge_upstream_error');

    // 3) Upstream returns invalid 200 JSON payload -> clean 502 JSON error
    const badJsonMock = await startMockBridge((_url, _method, _headers, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ unexpected: true }));
    });
    const { app: badJsonApp } = setupGateway({
      cliBridgeUrl: badJsonMock.baseUrl,
      cliBridgeApiKey: BRIDGE_KEY,
    });
    const badJsonRes = await badJsonApp.request('/admin/cli-bridge/models', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(badJsonRes.status).toBe(502);
    const badJsonBody = (await badJsonRes.json()) as { error: { code: string } };
    expect(badJsonBody.error.code).toBe('cli_bridge_invalid_response');
  });
});
