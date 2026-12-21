import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOpenAISseReadableStream,
  serializeOpenAIChatStream,
} from '../../src/adapters/inbound/openai-chat.js';
import { ANTHROPIC_VERSION } from '../../src/adapters/upstream/anthropic.js';
import { createDefaultUpstreamRegistry } from '../../src/adapters/upstream/registry.js';
import { createApp } from '../../src/app.js';
import { runCli } from '../../src/cli/index.js';
import type { AppConfig } from '../../src/config/schema.js';
import { GatewayExecutor } from '../../src/core/executor.js';
import { KeyPool } from '../../src/core/key-pool.js';
import { PricingService, seedDefaultPricing } from '../../src/core/pricing.js';
import { GatewayRouter } from '../../src/core/router.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey, revokeVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const FIXTURES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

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

    const { app, conn, usageQueue, fullKey } = await setupGateway(primary.url, backup.url);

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

    const rows = conn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, fullKey.id))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resolvedProvider: 'primary',
      resolvedModel: 'gpt-4.1',
      isStream: 1,
      statusCode: 502,
      errorCode: 'stream_reset',
      fallbackCount: 0,
    });
    expect(rows[0]?.ttftMs).not.toBeNull();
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

  it('performs cross-provider fallback Anthropic 429 -> Gemini 503 -> OpenAI 200 and serves direct Anthropic/Gemini with usage & cost', async () => {
    const anthropicTextFixture = readFileSync(
      path.join(FIXTURES_ROOT, 'anthropic/non-stream-text.json'),
      'utf8',
    );
    const anthropicSseFixture = readFileSync(
      path.join(FIXTURES_ROOT, 'anthropic/stream-text.sse'),
      'utf8',
    );
    const geminiTextFixture = readFileSync(
      path.join(FIXTURES_ROOT, 'gemini/non-stream-text.json'),
      'utf8',
    );
    const geminiSseFixture = readFileSync(
      path.join(FIXTURES_ROOT, 'gemini/stream-text.sse'),
      'utf8',
    );

    let failAnthropic = true;
    let failGemini = true;
    const seenAnthropicHeaders: Array<{ apiKey: string; version: string }> = [];
    const seenGeminiUrls: string[] = [];
    const seenGeminiKeys: string[] = [];
    let openAiHits = 0;

    const anthropicServer = await startMockUpstream((req, res, body) => {
      seenAnthropicHeaders.push({
        apiKey: String(req.headers['x-api-key'] ?? ''),
        version: String(req.headers['anthropic-version'] ?? ''),
      });
      if (failAnthropic) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'limited' },
          }),
        );
        return;
      }
      const parsed = JSON.parse(body) as { stream?: boolean };
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(anthropicSseFixture);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(anthropicTextFixture);
    });

    const geminiServer = await startMockUpstream((req, res) => {
      seenGeminiUrls.push(req.url ?? '');
      seenGeminiKeys.push(String(req.headers['x-goog-api-key'] ?? ''));
      if (failGemini) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { code: 503, message: 'unavailable', status: 'UNAVAILABLE' } }),
        );
        return;
      }
      if ((req.url ?? '').includes(':streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(geminiSseFixture);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(geminiTextFixture);
    });

    const openAiServer = await startMockUpstream((_req, res, body) => {
      openAiHits += 1;
      const parsed = JSON.parse(body) as { stream?: boolean; model: string };
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(makeSseBody(parsed.model, 'OpenAI fallback SSE'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeCompletionJson(parsed.model, 'OpenAI fallback OK'));
    });

    mockServers.push(anthropicServer, geminiServer, openAiServer);

    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-cross-provider-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logger = createLogger('warn', () => {});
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
          anthropic: {
            type: 'anthropic',
            baseUrl: anthropicServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'ant-1', apiKey: 'sk-ant-cross-secret-1' }],
          },
          gemini: {
            type: 'gemini',
            baseUrl: geminiServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'gem-1', apiKey: 'AIzaSyCrossSecretKey1234567890' }],
          },
          openai: {
            type: 'openai',
            baseUrl: openAiServer.url,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'oai-1', apiKey: 'sk-oai-cross-secret-1' }],
          },
        },
        aliases: {
          smart: {
            targets: [
              { provider: 'anthropic', model: 'claude-sonnet-4-5' },
              { provider: 'gemini', model: 'gemini-2.5-pro' },
              { provider: 'openai', model: 'gpt-4.1' },
            ],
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
    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      keyPool,
      pricing: new PricingService({ db: conn.db }),
      usageQueue,
    });
    const vkey = createVirtualKey(conn.db, { name: 'cross-app', allowedModels: null });

    // Cross-provider non-stream fallback: Anthropic 429 -> Gemini 503 -> OpenAI 200
    const fallbackRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'fallback across all three' }],
      }),
    });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get('X-Gateway-Provider')).toBe('openai');
    expect(fallbackRes.headers.get('X-Gateway-Model')).toBe('gpt-4.1');
    expect(fallbackRes.headers.get('X-Gateway-Fallback-Count')).toBe('2');
    expect(seenAnthropicHeaders[0]).toEqual({
      apiKey: 'sk-ant-cross-secret-1',
      version: ANTHROPIC_VERSION,
    });
    expect(seenGeminiKeys[0]).toBe('AIzaSyCrossSecretKey1234567890');
    expect(seenGeminiUrls[0]).not.toContain('AIzaSyCrossSecretKey1234567890');
    expect(openAiHits).toBe(1);

    // Direct Anthropic & Gemini (reset cooldowns by recording success)
    failAnthropic = false;
    failGemini = false;
    keyPool.recordSuccess('anthropic', 'ant-1');
    keyPool.recordSuccess('gemini', 'gem-1');

    const antRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi claude' }],
      }),
    });
    expect(antRes.status).toBe(200);
    expect(antRes.headers.get('X-Gateway-Provider')).toBe('anthropic');
    const antBody = (await antRes.json()) as {
      choices: Array<{ message: { content: string; reasoning_content: string } }>;
    };
    expect(antBody.choices[0]?.message.content).toContain('Claude');
    expect(antBody.choices[0]?.message.reasoning_content).toContain('Vietnamese greeting');

    const antStreamRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-5',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'stream claude' }],
      }),
    });
    expect(antStreamRes.status).toBe(200);
    const antSseText = await antStreamRes.text();
    expect(antSseText).toContain('Xin chào ');
    expect(antSseText).toContain('thế giới 🚀!');
    expect(antSseText).not.toContain('"reasoning_content":""');
    expect(antSseText).toContain('data: [DONE]');

    const gemRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini/gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi gemini' }],
      }),
    });
    expect(gemRes.status).toBe(200);
    expect(gemRes.headers.get('X-Gateway-Provider')).toBe('gemini');
    const gemBody = (await gemRes.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { completion_tokens_details: { reasoning_tokens: number } };
    };
    expect(gemBody.choices[0]?.message.content).toContain('Gemini');
    expect(gemBody.usage.completion_tokens_details.reasoning_tokens).toBe(18);

    const gemStreamRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini/gemini-2.5-pro',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'stream gemini' }],
      }),
    });
    expect(gemStreamRes.status).toBe(200);
    const gemSseText = await gemStreamRes.text();
    expect(gemSseText).toContain('Đang suy luận...');
    expect(gemSseText).toContain('data: [DONE]');

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(5);

    const fallbackLog = rows.find((r) => r.resolvedProvider === 'openai');
    expect(fallbackLog?.fallbackCount).toBe(2);

    const antNonStreamLog = rows.find(
      (r) => r.resolvedProvider === 'anthropic' && r.isStream === 0,
    );
    expect(antNonStreamLog?.cacheReadTokens).toBe(80);
    expect(antNonStreamLog?.cacheWriteTokens).toBe(200);
    expect(antNonStreamLog?.costUsd).toBeGreaterThan(0);

    // Gemini non-stream: input 140 (50 cached -> 90 * 1.25 + 50 * 0.3125), output 32 + thoughts 18 = 50 * 10
    const gemNonStreamLog = rows.find((r) => r.resolvedProvider === 'gemini' && r.isStream === 0);
    expect(gemNonStreamLog?.cacheReadTokens).toBe(50);
    expect(gemNonStreamLog?.costUsd).toBeCloseTo(0.000628125, 9);
  });

  it('falls back on 401 and 403 and marks keys cooldown with auth_error', async () => {
    for (const statusCode of [401, 403]) {
      let backupHits = 0;
      const primary = await startMockUpstream((_req, res) => {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'auth denied' } }));
      });
      const backup = await startMockUpstream((_req, res) => {
        backupHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(makeCompletionJson('gpt-4.1-mini', `recovered-${statusCode}`));
      });
      mockServers.push(primary, backup);

      const { app, keyPool, fullKey } = await setupGateway(primary.url, backup.url);
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fullKey.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'smart',
          messages: [{ role: 'user', content: 'test auth fallback' }],
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Gateway-Provider')).toBe('backup');
      expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('1');
      expect(backupHits).toBe(1);

      const primaryStatus = keyPool.getProvidersStatus().find((p) => p.providerId === 'primary');
      expect(primaryStatus?.keys.every((k) => k.status === 'cooldown')).toBe(true);
      expect(primaryStatus?.keys.every((k) => k.lastFailureReason === 'auth_error')).toBe(true);
    }
  });

  it('does NOT fallback on 413 or 422 client errors', async () => {
    for (const statusCode of [413, 422]) {
      let primaryHits = 0;
      let backupHits = 0;
      const primary = await startMockUpstream((_req, res) => {
        primaryHits += 1;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `client error ${statusCode}` } }));
      });
      const backup = await startMockUpstream((_req, res) => {
        backupHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(makeCompletionJson('gpt-4.1-mini', 'should not run'));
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
          messages: [{ role: 'user', content: 'too large or unprocessable' }],
        }),
      });

      expect(res.status).toBe(statusCode);
      expect(primaryHits).toBe(1);
      expect(backupHits).toBe(0);
    }
  });

  it('records usage_logs with status 499 and emits no fake [DONE] on pre-first-byte abort and cancel before first pull', async () => {
    let backupHits = 0;
    const primary = await startMockUpstream((req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(makeSseBody('gpt-4.1', 'Too late'));
        }
      }, 2000);
      req.on('close', () => clearTimeout(timer));
    });
    const backup = await startMockUpstream((_req, res) => {
      backupHits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    mockServers.push(primary, backup);

    const { conn, usageQueue, fullKey } = await setupGateway(primary.url, backup.url);
    const config: AppConfig['gateway'] = {
      server: { requestTimeoutMs: 5000, connectTimeoutMs: 2000, defaultMaxTokens: 4096 },
      resilience: {
        rateLimitCooldownMs: 30000,
        maxCooldownMs: 300000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
      providers: {
        primary: {
          type: 'openai',
          baseUrl: primary.url,
          keys: [{ label: 'p1', apiKey: 'sk-p1' }],
        },
        backup: {
          type: 'openai_compat',
          baseUrl: backup.url,
          keys: [{ label: 'b1', apiKey: 'sk-b1' }],
        },
      },
      aliases: {
        smart: {
          targets: [
            { provider: 'primary', model: 'gpt-4.1' },
            { provider: 'backup', model: 'gpt-4.1-mini' },
          ],
        },
      },
      allowDirectProviderPrefix: true,
    };

    const executor = new GatewayExecutor({
      config,
      router: new GatewayRouter(config),
      keyPool: new KeyPool({ providers: config.providers, resilience: config.resilience }),
      registry: createDefaultUpstreamRegistry(),
      pricing: new PricingService({ db: conn.db }),
      usageQueue,
      logger: createLogger('warn', () => {}),
    });

    // 1. Pre-first-byte client abort must throw client_abort, never fallback, and record usage_logs
    const preAbortController = new AbortController();
    preAbortController.abort(new Error('already cancelled'));
    await expect(
      executor.executeStream({
        canonicalRequest: {
          requestId: 'req-pre-abort',
          model: 'smart',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          stream: true,
        },
        requestedModel: 'smart',
        virtualKey: {
          id: fullKey.id,
          name: fullKey.name,
          keyPrefix: fullKey.keyPrefix,
          allowedModels: fullKey.allowedModels,
          rateLimitRpm: fullKey.rateLimitRpm,
          monthlyBudgetUsd: fullKey.monthlyBudgetUsd,
        },
        signal: preAbortController.signal,
      }),
    ).rejects.toMatchObject({ failureKind: 'client_abort' });
    expect(backupHits).toBe(0);

    // 2. Cancel BEFORE first pull() on SSE ReadableStream must cancel upstream and record 499 usage_logs
    const liveController = new AbortController();
    const fastServer = await startMockUpstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(makeSseBody('gpt-4.1', 'Never pulled'));
    });
    mockServers.push(fastServer);

    const fastConfig: AppConfig['gateway'] = {
      ...config,
      providers: {
        primary: {
          type: 'openai',
          baseUrl: fastServer.url,
          keys: [{ label: 'p1', apiKey: 'sk-p1' }],
        },
      },
      aliases: {
        smart: { targets: [{ provider: 'primary', model: 'gpt-4.1' }] },
      },
    };
    const fastExecutor = new GatewayExecutor({
      config: fastConfig,
      router: new GatewayRouter(fastConfig),
      keyPool: new KeyPool({ providers: fastConfig.providers, resilience: fastConfig.resilience }),
      registry: createDefaultUpstreamRegistry(),
      pricing: new PricingService({ db: conn.db }),
      usageQueue,
      logger: createLogger('warn', () => {}),
    });

    const streamResult = await fastExecutor.executeStream({
      canonicalRequest: {
        requestId: 'req-cancel-before-pull',
        model: 'smart',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      requestedModel: 'smart',
      virtualKey: {
        id: fullKey.id,
        name: fullKey.name,
        keyPrefix: fullKey.keyPrefix,
        allowedModels: fullKey.allowedModels,
        rateLimitRpm: fullKey.rateLimitRpm,
        monthlyBudgetUsd: fullKey.monthlyBudgetUsd,
      },
      signal: liveController.signal,
    });

    const sseStream = createOpenAISseReadableStream(streamResult.stream, {
      requestId: 'req-cancel-before-pull',
      model: 'smart',
      includeUsage: true,
      signal: liveController.signal,
    });
    await sseStream.cancel('client closed before pull');

    // 3. Direct serializer abort must NOT emit finish_reason: stop or data: [DONE]
    const midAbortController = new AbortController();
    const serialized: string[] = [];
    for await (const chunk of serializeOpenAIChatStream(
      (async function* () {
        yield { type: 'text_delta' as const, text: 'Hello' };
        midAbortController.abort();
        yield { type: 'text_delta' as const, text: 'Should not appear' };
      })(),
      {
        requestId: 'req-mid-abort',
        model: 'smart',
        includeUsage: true,
        signal: midAbortController.signal,
      },
    )) {
      serialized.push(chunk);
    }
    const joined = serialized.join('');
    expect(joined).toContain('Hello');
    expect(joined).not.toContain('Should not appear');
    expect(joined).not.toContain('"finish_reason":"stop"');
    expect(joined).not.toContain('data: [DONE]');

    usageQueue.flushNow();
    const rows = conn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, fullKey.id))
      .all();

    const preAbortRow = rows.find((r) => r.requestId === 'req-pre-abort');
    expect(preAbortRow).toMatchObject({
      statusCode: 499,
      errorCode: 'client_aborted',
      ttftMs: null,
      credentialLabel: null,
    });

    const cancelBeforePullRow = rows.find((r) => r.requestId === 'req-cancel-before-pull');
    expect(cancelBeforePullRow).toMatchObject({
      statusCode: 499,
      errorCode: 'client_aborted',
      ttftMs: null,
    });
  });

  it('resets lastCredentialLabel to null when fallback target has no available keys', async () => {
    const primary = await startMockUpstream((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'primary down' } }));
    });
    mockServers.push(primary);

    const { app, conn, usageQueue, keyPool, fullKey } = await setupGateway(
      primary.url,
      primary.url,
    );
    // Exhaust backup's only key so acquireKey('backup') returns null
    keyPool.recordAuthError('backup', 'backup-key-1', 401);

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fullKey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'all targets fail' }],
      }),
    });

    expect(res.status).toBe(503);
    usageQueue.flushNow();
    const rows = conn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, fullKey.id))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resolvedProvider: 'backup',
      resolvedModel: 'gpt-4.1-mini',
      credentialLabel: null,
      statusCode: 503,
    });
  });

  it('performs cross-provider streaming fallback Anthropic 429 -> Gemini SSE 200 with usage & cost', async () => {
    const geminiSseFixture = readFileSync(
      path.join(FIXTURES_ROOT, 'gemini/stream-text.sse'),
      'utf8',
    );
    let anthropicHits = 0;
    let geminiHits = 0;

    const anthropicServer = await startMockUpstream((_req, res) => {
      anthropicHits += 1;
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'rate limited' },
        }),
      );
    });
    const geminiServer = await startMockUpstream((_req, res) => {
      geminiHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(geminiSseFixture);
    });
    mockServers.push(anthropicServer, geminiServer);

    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-stream-fallback-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logger = createLogger('warn', () => {});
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
        server: { requestTimeoutMs: 5000, connectTimeoutMs: 2000, defaultMaxTokens: 4096 },
        resilience: {
          rateLimitCooldownMs: 30000,
          maxCooldownMs: 300000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30000,
        },
        providers: {
          anthropic: {
            type: 'anthropic',
            baseUrl: anthropicServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'ant-1', apiKey: 'sk-ant-stream-fallback-1' }],
          },
          gemini: {
            type: 'gemini',
            baseUrl: geminiServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'gem-1', apiKey: 'AIzaSyStreamFallbackKey1234567890' }],
          },
        },
        aliases: {
          smart: {
            targets: [
              { provider: 'anthropic', model: 'claude-sonnet-4-5' },
              { provider: 'gemini', model: 'gemini-2.5-pro' },
            ],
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
    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      keyPool,
      pricing: new PricingService({ db: conn.db }),
      usageQueue,
    });
    const vkey = createVirtualKey(conn.db, { name: 'stream-fallback-app', allowedModels: null });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'stream fallback test' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Gateway-Provider')).toBe('gemini');
    expect(res.headers.get('X-Gateway-Model')).toBe('gemini-2.5-pro');
    expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('1');
    expect(anthropicHits).toBe(1);
    expect(geminiHits).toBe(1);

    const sseText = await res.text();
    expect(sseText).toContain('Đang suy luận...');
    expect(sseText).toContain('Xin chào ');
    expect(sseText).toContain('thế giới 🚀!');
    expect(sseText).toContain('"choices":[]');
    expect(sseText).toContain('data: [DONE]');

    const antStatus = keyPool.getProvidersStatus().find((p) => p.providerId === 'anthropic');
    expect(antStatus?.keys[0]?.status).toBe('cooldown');

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resolvedProvider: 'gemini',
      resolvedModel: 'gemini-2.5-pro',
      isStream: 1,
      statusCode: 200,
      fallbackCount: 1,
    });
    expect(rows[0]?.costUsd).toBeGreaterThan(0);
  });

  it('supports end-to-end multi-turn tool calling via /v1/chat/completions for Anthropic and Gemini', async () => {
    const antTurn1 = readFileSync(
      path.join(FIXTURES_ROOT, 'anthropic/tool-calling-turn1.json'),
      'utf8',
    );
    const antTurn2 = readFileSync(
      path.join(FIXTURES_ROOT, 'anthropic/tool-calling-turn2.json'),
      'utf8',
    );
    const gemTurn1 = readFileSync(
      path.join(FIXTURES_ROOT, 'gemini/tool-calling-turn1.json'),
      'utf8',
    );
    const gemTurn2 = readFileSync(
      path.join(FIXTURES_ROOT, 'gemini/tool-calling-turn2.json'),
      'utf8',
    );

    const antBodies: Array<Record<string, unknown>> = [];
    const gemBodies: Array<Record<string, unknown>> = [];

    const anthropicServer = await startMockUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      antBodies.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(antBodies.length === 1 ? antTurn1 : antTurn2);
    });
    const geminiServer = await startMockUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      gemBodies.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(gemBodies.length === 1 ? gemTurn1 : gemTurn2);
    });
    mockServers.push(anthropicServer, geminiServer);

    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-e2e-tools-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logger = createLogger('warn', () => {});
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
        server: { requestTimeoutMs: 5000, connectTimeoutMs: 2000, defaultMaxTokens: 4096 },
        resilience: {
          rateLimitCooldownMs: 30000,
          maxCooldownMs: 300000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30000,
        },
        providers: {
          anthropic: {
            type: 'anthropic',
            baseUrl: anthropicServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'ant-1', apiKey: 'sk-ant-tools-1' }],
          },
          gemini: {
            type: 'gemini',
            baseUrl: geminiServer.url.replace(/\/v1$/, ''),
            keys: [{ label: 'gem-1', apiKey: 'AIzaSyToolsKey1234567890' }],
          },
        },
        aliases: {},
        allowDirectProviderPrefix: true,
      },
    };

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      pricing: new PricingService({ db: conn.db }),
      usageQueue,
    });
    const vkey = createVirtualKey(conn.db, { name: 'tools-app', allowedModels: null });

    const tools = [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get weather',
          parameters: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            additionalProperties: false,
            properties: {
              city: { type: 'string' },
              unit: { type: 'string' },
            },
            required: ['city'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_time',
          description: 'Get time',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              timezone: { type: 'string' },
            },
            required: ['timezone'],
          },
        },
      },
    ];

    type ToolCallPayload = {
      id: string;
      type: string;
      function: { name: string; arguments: string };
    };
    type CompletionPayload = {
      choices: Array<{
        finish_reason: string;
        message: { role: string; content: string | null; tool_calls?: ToolCallPayload[] };
      }>;
    };

    // Anthropic Turn 1 -> Turn 2
    const antRes1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Weather in Hanoi and local time?' }],
        tools,
      }),
    });
    expect(antRes1.status).toBe(200);
    const antBody1 = (await antRes1.json()) as CompletionPayload;
    expect(antBody1.choices[0]?.finish_reason).toBe('tool_calls');
    const antCalls = antBody1.choices[0]?.message.tool_calls ?? [];
    expect(antCalls).toHaveLength(2);

    const antRes2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-5',
        messages: [
          { role: 'user', content: 'Weather in Hanoi and local time?' },
          {
            role: 'assistant',
            content: antBody1.choices[0]?.message.content ?? null,
            tool_calls: antCalls,
          },
          { role: 'tool', tool_call_id: antCalls[0]?.id ?? '', content: '{"tempC":28}' },
          { role: 'tool', tool_call_id: antCalls[1]?.id ?? '', content: '{"time":"14:30"}' },
        ],
        tools,
      }),
    });
    expect(antRes2.status).toBe(200);
    const antBody2 = (await antRes2.json()) as CompletionPayload;
    expect(antBody2.choices[0]?.finish_reason).toBe('stop');
    expect(antBody2.choices[0]?.message.content).toContain('28°C');

    const antTurn2Messages = antBodies[1]?.messages as Array<{
      role: string;
      content: Array<{ type: string; tool_use_id?: string }>;
    }>;
    expect(antTurn2Messages[2]?.role).toBe('user');
    expect(antTurn2Messages[2]?.content.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);

    // Gemini Turn 1 -> Turn 2 (without tool.name on role: 'tool' messages)
    const gemRes1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini/gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Weather in Hanoi and local time?' }],
        tools,
      }),
    });
    expect(gemRes1.status).toBe(200);
    const gemBody1 = (await gemRes1.json()) as CompletionPayload;
    expect(gemBody1.choices[0]?.finish_reason).toBe('tool_calls');
    const gemCalls = gemBody1.choices[0]?.message.tool_calls ?? [];
    expect(gemCalls).toHaveLength(2);
    expect(gemCalls[0]?.id).toBe('call_existing_1');
    expect(gemCalls[1]?.id.startsWith('call_gemini_')).toBe(true);

    const gemTurn1Tools = gemBodies[0]?.tools as Array<{
      functionDeclarations: Array<{ parameters?: Record<string, unknown> }>;
    }>;
    expect(gemTurn1Tools[0]?.functionDeclarations[0]?.parameters).not.toHaveProperty('$schema');
    expect(gemTurn1Tools[0]?.functionDeclarations[0]?.parameters).not.toHaveProperty(
      'additionalProperties',
    );

    const gemRes2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini/gemini-2.5-pro',
        messages: [
          { role: 'user', content: 'Weather in Hanoi and local time?' },
          {
            role: 'assistant',
            content: gemBody1.choices[0]?.message.content ?? null,
            tool_calls: gemCalls,
          },
          { role: 'tool', tool_call_id: gemCalls[0]?.id ?? '', content: '{"tempC":28}' },
          { role: 'tool', tool_call_id: gemCalls[1]?.id ?? '', content: '{"time":"14:30"}' },
        ],
        tools,
      }),
    });
    expect(gemRes2.status).toBe(200);
    const gemBody2 = (await gemRes2.json()) as CompletionPayload;
    expect(gemBody2.choices[0]?.finish_reason).toBe('stop');
    expect(gemBody2.choices[0]?.message.content).toContain('14:30');

    const gemTurn2Contents = gemBodies[1]?.contents as Array<{
      role: string;
      parts: Array<{ functionResponse?: { name: string } }>;
    }>;
    expect(gemTurn2Contents[2]?.role).toBe('user');
    expect(gemTurn2Contents[2]?.parts.map((p) => p.functionResponse?.name)).toEqual([
      'get_weather',
      'get_time',
    ]);
  });
});
