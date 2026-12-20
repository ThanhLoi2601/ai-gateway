import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runCli } from '../../src/cli/index.js';
import type { AppConfig } from '../../src/config/schema.js';
import { KeyPool } from '../../src/core/key-pool.js';
import { PricingService, seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey, revokeVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-v1-integration-tests-32+';

interface MockServerHandle {
  url: string;
  server: Server;
  close: () => Promise<void>;
}

async function startMockUpstream(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<MockServerHandle> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeCompletionJson(model: string, content: string) {
  return JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion',
    created: 1734000010,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  });
}

function makeSseBody(model: string, token: string): string {
  return [
    `data: ${JSON.stringify({
      id: `chatcmpl-stream-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000011,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: token }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: `chatcmpl-stream-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000011,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: `chatcmpl-stream-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000011,
      model,
      choices: [],
      usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
}

describe('v1 gateway integration (mock HTTP upstream)', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];
  const mockServers: MockServerHandle[] = [];
  const httpServers: Array<{ close: (cb: () => void) => void }> = [];

  async function setupGateway(primaryUrl: string, backupUrl: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-v1-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logLines: string[] = [];
    const logger = createLogger('warn', (line) => logLines.push(line));
    const usageQueue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      logger,
      batchSize: 50,
      flushIntervalMs: 5000,
    });
    queues.push(usageQueue);

    const config: AppConfig = {
      env: {
        PORT: 0,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'warn',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: './config/gateway.example.yaml',
        ADMIN_MASTER_KEY: ADMIN_KEY,
        ENCRYPTION_MASTER_KEY: undefined,
      },
      gateway: {
        server: {
          requestTimeoutMs: 5000,
          connectTimeoutMs: 2000,
          defaultMaxTokens: 4096,
        },
        resilience: {
          rateLimitCooldownMs: 30000,
          maxCooldownMs: 300000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30000,
        },
        providers: {
          primary: {
            type: 'openai',
            baseUrl: primaryUrl,
            supportsStreamIncludeUsage: true,
            keys: [
              { label: 'primary-key-1', apiKey: 'sk-primary-secret-key-1' },
              { label: 'primary-key-2', apiKey: 'sk-primary-secret-key-2' },
              { label: 'primary-key-3', apiKey: 'sk-primary-secret-key-3' },
            ],
          },
          backup: {
            type: 'openai_compat',
            baseUrl: backupUrl,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'backup-key-1', apiKey: 'sk-backup-secret-key-1' }],
          },
        },
        aliases: {
          smart: {
            targets: [
              { provider: 'primary', model: 'gpt-4.1' },
              { provider: 'backup', model: 'gpt-4.1-mini' },
            ],
          },
          fast: {
            targets: [{ provider: 'backup', model: 'gpt-4.1-mini' }],
          },
        },
        allowDirectProviderPrefix: true,
      },
    };

    const keyPool = new KeyPool({
      providers: config.gateway.providers,
      resilience: config.gateway.resilience,
      logger,
    });
    const pricing = new PricingService({ db: conn.db });

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      keyPool,
      pricing,
      usageQueue,
    });

    const restrictedKey = createVirtualKey(conn.db, {
      name: 'restricted-app',
      allowedModels: ['fast'],
    });
    const fullKey = createVirtualKey(conn.db, {
      name: 'full-app',
      allowedModels: null,
    });

    return { app, conn, dbPath, usageQueue, keyPool, restrictedKey, fullKey, logLines };
  }

  afterEach(async () => {
    for (const s of httpServers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const m of mockServers.splice(0)) {
      await m.close();
    }
    for (const q of queues.splice(0)) {
      q.stop();
    }
    for (const c of openConns.splice(0)) {
      c.close();
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('filters GET /v1/models by allowedModels and rejects unauthorized/revoked keys', async () => {
    const primary = await startMockUpstream((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    mockServers.push(primary);

    const { app, conn, restrictedKey, fullKey } = await setupGateway(primary.url, primary.url);

    const unauth = await app.request('/v1/models');
    expect(unauth.status).toBe(401);

    const restrictedRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${restrictedKey.apiKey}` },
    });
    expect(restrictedRes.status).toBe(200);
    const restrictedBody = (await restrictedRes.json()) as {
      object: string;
      data: Array<{ id: string }>;
    };
    expect(restrictedBody.object).toBe('list');
    expect(restrictedBody.data.map((m) => m.id)).toEqual(['fast']);

    const fullRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${fullKey.apiKey}` },
    });
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as { data: Array<{ id: string }> };
    expect(fullBody.data.map((m) => m.id)).toContain('smart');
    expect(fullBody.data.map((m) => m.id)).toContain('primary/gpt-4.1');

    revokeVirtualKey(conn.db, restrictedKey.id);
    const revokedRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${restrictedKey.apiKey}` },
    });
    expect(revokedRes.status).toBe(401);
  });

  it('serves non-stream & SSE /v1/chat/completions, sets gateway headers, persists usage, and supports /admin/usage & CLI usage', async () => {
    const primary = await startMockUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as { stream?: boolean; model: string };
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(makeSseBody(parsed.model, 'Hello SSE'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeCompletionJson(parsed.model, 'Hello JSON'));
    });
    mockServers.push(primary);

    const { app, dbPath, usageQueue, fullKey } = await setupGateway(primary.url, primary.url);

    // Non-stream
    const nonStreamRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(nonStreamRes.status).toBe(200);
    expect(nonStreamRes.headers.get('X-Request-Id')).toBeTruthy();
    expect(nonStreamRes.headers.get('X-Gateway-Provider')).toBe('primary');
    expect(nonStreamRes.headers.get('X-Gateway-Model')).toBe('gpt-4.1');
    expect(nonStreamRes.headers.get('X-Gateway-Fallback-Count')).toBe('0');
    const nonStreamBody = (await nonStreamRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(nonStreamBody.choices[0]?.message.content).toBe('Hello JSON');

    // Stream
    const streamRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'stream hi' }],
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('X-Gateway-Provider')).toBe('primary');
    expect(streamRes.headers.get('X-Gateway-Model')).toBe('gpt-4.1');
    expect(streamRes.headers.get('X-Gateway-Fallback-Count')).toBe('0');
    const sseText = await streamRes.text();
    expect(sseText).toContain('Hello SSE');
    expect(sseText).toContain('"choices":[]');
    expect(sseText).toContain('data: [DONE]');

    usageQueue.flushNow();

    const usageRes = await app.request(
      `/admin/usage?virtualKeyId=${encodeURIComponent(fullKey.id)}&provider=primary`,
      {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      },
    );
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as {
      totals: {
        requests: number;
        successRequests: number;
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
      };
      byModel: Array<{ provider: string; model: string; requests: number }>;
      byVirtualKey: Array<{ virtualKeyId: string; virtualKeyName: string }>;
    };
    expect(usageBody.totals.requests).toBe(2);
    expect(usageBody.totals.successRequests).toBe(2);
    expect(usageBody.totals.inputTokens).toBe(150);
    expect(usageBody.totals.outputTokens).toBe(75);
    expect(usageBody.totals.costUsd).toBeGreaterThan(0);
    expect(usageBody.byModel[0]).toMatchObject({
      provider: 'primary',
      model: 'gpt-4.1',
      requests: 2,
    });
    expect(usageBody.byVirtualKey[0]).toMatchObject({
      virtualKeyId: fullKey.id,
      virtualKeyName: 'full-app',
    });

    // CLI usage command
    let cliOut = '';
    const cliCode = await runCli(['usage', '--days', '7', '--json', '--db', dbPath], {
      stdout: (text) => {
        cliOut += text;
      },
      stderr: () => {},
      env: {},
    });
    expect(cliCode).toBe(0);
    const cliParsed = JSON.parse(cliOut) as { days: number; totals: { requests: number } };
    expect(cliParsed.days).toBe(7);
    expect(cliParsed.totals.requests).toBe(2);
  });

  it('rotates keys on 429 and exposes sanitized status in /admin/providers/status', async () => {
    const seenAuthHeaders: string[] = [];
    const primary = await startMockUpstream((req, res) => {
      const auth = String(req.headers.authorization ?? '');
      seenAuthHeaders.push(auth);
      if (auth.includes('sk-primary-secret-key-1')) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '45' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeCompletionJson('gpt-4.1', 'Recovered with key 2'));
    });
    mockServers.push(primary);

    const { app, fullKey } = await setupGateway(primary.url, primary.url);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'rotate please' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Gateway-Provider')).toBe('primary');
    expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('0');
    expect(seenAuthHeaders).toEqual([
      'Bearer sk-primary-secret-key-1',
      'Bearer sk-primary-secret-key-2',
    ]);

    const statusRes = await app.request('/admin/providers/status', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain('sk-primary-secret-key');
    expect(statusText).not.toContain('sk-backup-secret-key');
    const statusJson = JSON.parse(statusText) as {
      providers: Array<{
        providerId: string;
        keys: Array<{ label: string; status: string; cooldownUntil: number | null }>;
      }>;
    };
    const primaryStatus = statusJson.providers.find((p) => p.providerId === 'primary');
    const key1 = primaryStatus?.keys.find((k) => k.label === 'primary-key-1');
    const key2 = primaryStatus?.keys.find((k) => k.label === 'primary-key-2');
    expect(key1?.status).toBe('cooldown');
    expect(key1?.cooldownUntil).not.toBeNull();
    expect(key2?.status).toBe('healthy');
  });

  it('falls back to target 2 on 503 before first-byte (max 1 same-provider retry) and records fallback_count=1', async () => {
    let primaryHits = 0;
    let backupHits = 0;

    const primary = await startMockUpstream((_req, res) => {
      primaryHits += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'service unavailable' } }));
    });
    const backup = await startMockUpstream((_req, res, body) => {
      backupHits += 1;
      const parsed = JSON.parse(body) as { stream?: boolean; model: string };
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(makeSseBody(parsed.model, 'Backup SSE'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeCompletionJson(parsed.model, 'Backup OK'));
    });
    mockServers.push(primary, backup);

    const { app, fullKey } = await setupGateway(primary.url, backup.url);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        messages: [{ role: 'user', content: 'fallback please' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Gateway-Provider')).toBe('backup');
    expect(res.headers.get('X-Gateway-Model')).toBe('gpt-4.1-mini');
    expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('1');
    // primary has 3 keys, max 1 same-provider retry on 5xx => exactly 2 hits before falling back
    expect(primaryHits).toBe(2);
    expect(backupHits).toBe(1);
    expect(await res.text()).toContain('Backup SSE');
  });

  it('does NOT fallback on 400 client error', async () => {
    let primaryHits = 0;
    let backupHits = 0;

    const primary = await startMockUpstream((_req, res) => {
      primaryHits += 1;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad prompt', code: 'invalid_value' } }));
    });
    const backup = await startMockUpstream((_req, res) => {
      backupHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeCompletionJson('gpt-4.1-mini', 'Should never happen'));
    });
    mockServers.push(primary, backup);

    const { app, fullKey } = await setupGateway(primary.url, backup.url);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'bad' }],
      }),
    });

    expect(res.status).toBe(400);
    expect(primaryHits).toBe(1);
    expect(backupHits).toBe(0);
  });

  it('does NOT fallback after first SSE byte; emits clean SSE error event and closes stream', async () => {
    let backupHits = 0;

    const primary = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-mid-err',
          object: 'chat.completion.chunk',
          created: 1734000012,
          model: 'gpt-4.1',
          choices: [{ index: 0, delta: { content: 'Partial ' }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => {
        res.write(
          'event: error\ndata: {"error":{"message":"upstream dropped","type":"server_error","code":"stream_reset"}}\n\n',
        );
        res.end();
      }, 15);
    });
    const backup = await startMockUpstream((_req, res) => {
      backupHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(makeSseBody('gpt-4.1-mini', 'Should NOT see backup'));
    });
    mockServers.push(primary, backup);

    const { app, usageQueue, fullKey } = await setupGateway(primary.url, backup.url);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        messages: [{ role: 'user', content: 'drop mid-stream' }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Partial ');
    expect(body).toContain('event: error');
    expect(body).toContain('upstream dropped');
    expect(body).not.toContain('data: [DONE]');
    expect(backupHits).toBe(0);

    usageQueue.flushNow();
  });

  it('propagates client AbortSignal end-to-end and cancels upstream request promptly without fallback', async () => {
    let backupHits = 0;
    let upstreamClosedResolve!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      upstreamClosedResolve = resolve;
    });

    const primary = await startMockUpstream((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-abort-live',
          object: 'chat.completion.chunk',
          created: 1734000013,
          model: 'gpt-4.1',
          choices: [{ index: 0, delta: { content: 'Chunk1' }, finish_reason: null }],
        })}\n\n`,
      );
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': ping\n\n');
        }
      }, 100);
      req.on('close', () => {
        clearInterval(keepAlive);
        upstreamClosedResolve();
      });
    });
    const backup = await startMockUpstream((_req, res) => {
      backupHits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    mockServers.push(primary, backup);

    const { app, fullKey } = await setupGateway(primary.url, backup.url);

    const server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
    });
    httpServers.push(server);
    await new Promise<void>((resolve) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const clientController = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        messages: [{ role: 'user', content: 'abort me' }],
      }),
      signal: clientController.signal,
    });

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const firstChunk = await reader?.read();
    expect(new TextDecoder().decode(firstChunk?.value)).toContain('Chunk1');

    clientController.abort();
    await reader?.cancel().catch(() => {});

    // Ensure upstream closes promptly (within 1.5s)
    await Promise.race([
      upstreamClosed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Upstream was not aborted promptly')), 1500),
      ),
    ]);
    expect(backupHits).toBe(0);
  });
});
