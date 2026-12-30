import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { getProviderPreset } from '../../src/core/presets.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-timeout-tests-32-chars++';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('per-provider timeoutMs (presets, Admin CRUD, hot-reload, and executor enforcement)', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup(options?: {
    fetchImpl?: typeof fetch;
    connectTimeoutMs?: number;
    requestTimeoutMs?: number;
    providers?: AppConfig['gateway']['providers'];
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-timeout-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logger = createLogger('error', () => {});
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
        PORT: 8787,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'error',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: path.join(dir, 'missing.yaml'),
        ADMIN_MASTER_KEY: ADMIN_KEY,
        ENCRYPTION_MASTER_KEY: ENC_KEY,
      },
      gateway: {
        server: {
          requestTimeoutMs: options?.requestTimeoutMs ?? 5000,
          connectTimeoutMs: options?.connectTimeoutMs ?? 2000,
          defaultMaxTokens: 4096,
        },
        resilience: {
          rateLimitCooldownMs: 30000,
          maxCooldownMs: 300000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30000,
        },
        providers: options?.providers ?? {},
        aliases: {},
        allowDirectProviderPrefix: true,
      },
    };

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      usageQueue,
      fetchImpl: options?.fetchImpl,
    });

    return { app, conn, usageQueue };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (queues.length > 0) {
      queues.pop()?.stop();
    }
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

  it('sets default timeoutMs=120000 on host-cli-bridge preset and leaves standard API presets inheriting gateway default', async () => {
    expect(getProviderPreset('host-cli-bridge')?.timeoutMs).toBe(120000);
    expect(getProviderPreset('openai')?.timeoutMs).toBeUndefined();
    expect(getProviderPreset('anthropic')?.timeoutMs).toBeUndefined();

    const { app } = setup();
    const res = await app.request('/admin/presets', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; timeoutMs?: number }> };
    const cliBridge = body.data.find((p) => p.id === 'host-cli-bridge');
    expect(cliBridge?.timeoutMs).toBe(120000);
  });

  it('supports CRUD & validation of timeoutMs via /admin/providers with atomic hot-reload', async () => {
    const { app } = setup();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ADMIN_KEY}`,
    };

    // Invalid timeoutMs values rejected with 400
    for (const badValue of [0, -1, 500, 600001, 1500.5]) {
      const badRes = await app.request('/admin/providers', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'bad-timeout',
          displayName: 'Bad Timeout',
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          timeoutMs: badValue,
        }),
      });
      expect(badRes.status).toBe(400);
    }

    // Create provider with explicit timeoutMs=120000
    const createRes = await app.request('/admin/providers', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'bridge-custom',
        displayName: 'CLI Bridge',
        type: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8790/v1',
        presetId: 'host-cli-bridge',
        timeoutMs: 120000,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; timeoutMs: number | null };
    expect(created.timeoutMs).toBe(120000);

    // GET /admin/providers returns timeoutMs
    const listRes = await app.request('/admin/providers', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: Array<{ id: string; timeoutMs: number | null }>;
    };
    expect(listJson.data.find((p) => p.id === 'bridge-custom')?.timeoutMs).toBe(120000);

    // PATCH updates timeoutMs to 90000
    const patchRes = await app.request('/admin/providers/bridge-custom', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ timeoutMs: 90000 }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { timeoutMs: number | null }).timeoutMs).toBe(90000);

    // PATCH with timeoutMs: null clears it back to inheriting gateway default
    const clearRes = await app.request('/admin/providers/bridge-custom', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ timeoutMs: null }),
    });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { timeoutMs: number | null }).timeoutMs).toBeNull();
  });

  it('enforces provider.timeoutMs as first-byte headers timeout without cutting active streams after headers arrive', async () => {
    const delayedFetch = (headersDelayMs: number, secondChunkDelayMs?: number): typeof fetch => {
      return async (_input, init) => {
        const signal = init?.signal;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, headersDelayMs);
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('aborted'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });

        if (secondChunkDelayMs !== undefined) {
          const encoder = new TextEncoder();
          const sseStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_slow_stream"}}\n\n',
                ),
              );
              const timer = setTimeout(() => {
                controller.enqueue(
                  encoder.encode(
                    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Still streaming!"}\n\n' +
                      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_slow_stream","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n',
                  ),
                );
                controller.close();
              }, secondChunkDelayMs);
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  controller.error(signal.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            },
          });
          return new Response(sseStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        return new Response(
          JSON.stringify({
            id: 'chatcmpl-timeout-ok',
            object: 'chat.completion',
            created: 1,
            model: 'gpt-6-luna',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };
    };

    // Case 1: provider.timeoutMs (60ms) < server.connectTimeoutMs (2000ms); headers take 200ms -> 504 timeout
    const slowHeadersSetup = setup({
      connectTimeoutMs: 2000,
      requestTimeoutMs: 5000,
      providers: {
        'fast-timeout-openai': {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          timeoutMs: 60,
          keys: [{ label: 'k1', apiKey: 'sk-test-1' }],
        },
      },
      fetchImpl: delayedFetch(200),
    });
    const vkey1 = createVirtualKey(slowHeadersSetup.conn.db, { name: 'timeout-case-1' });
    const resTimeout = await slowHeadersSetup.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey1.apiKey}`,
      },
      body: JSON.stringify({
        model: 'fast-timeout-openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(resTimeout.status).toBe(504);
    const timeoutErr = (await resTimeout.json()) as { error: { code: string } };
    expect(timeoutErr.error.code).toBe('upstream_timeout');

    // Case 2: provider.timeoutMs (500ms) > server.connectTimeoutMs (40ms) AND > server.requestTimeoutMs (50ms); headers take 120ms -> 200 OK
    const longProviderTimeoutSetup = setup({
      connectTimeoutMs: 40,
      requestTimeoutMs: 50,
      providers: {
        'slow-reasoning-openai': {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          timeoutMs: 500,
          keys: [{ label: 'k1', apiKey: 'sk-test-2' }],
        },
      },
      fetchImpl: delayedFetch(120),
    });
    const vkey2 = createVirtualKey(longProviderTimeoutSetup.conn.db, { name: 'timeout-case-2' });
    const resOk = await longProviderTimeoutSetup.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey2.apiKey}`,
      },
      body: JSON.stringify({
        model: 'slow-reasoning-openai/gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(resOk.status).toBe(200);

    // Case 3: Streaming /v1/responses where headers arrive in 15ms (< timeoutMs=60ms),
    // and body continues streaming for 140ms (> timeoutMs=60ms and > requestTimeoutMs=70ms) -> must NOT be cut off!
    const streamingSetup = setup({
      connectTimeoutMs: 60,
      requestTimeoutMs: 70,
      providers: {
        'stream-openai': {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          timeoutMs: 60,
          keys: [{ label: 'k1', apiKey: 'sk-test-3' }],
        },
      },
      fetchImpl: delayedFetch(15, 140),
    });
    const vkey3 = createVirtualKey(streamingSetup.conn.db, { name: 'timeout-case-3' });
    const resStream = await streamingSetup.app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey3.apiKey}`,
      },
      body: JSON.stringify({
        model: 'stream-openai/gpt-6-luna',
        input: 'stream past timeout',
        stream: true,
      }),
    });
    expect(resStream.status).toBe(200);
    const streamBody = await resStream.text();
    expect(streamBody).toContain('Still streaming!');
    expect(streamBody).toContain('response.completed');

    // Case 4: /v1/messages also honors provider.timeoutMs (60ms < 200ms headers delay -> 504)
    const anthropicTimeoutSetup = setup({
      connectTimeoutMs: 2000,
      requestTimeoutMs: 5000,
      providers: {
        'fast-timeout-ant': {
          type: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          timeoutMs: 60,
          keys: [{ label: 'k1', apiKey: 'sk-ant-test-1' }],
        },
      },
      fetchImpl: delayedFetch(200),
    });
    const vkey4 = createVirtualKey(anthropicTimeoutSetup.conn.db, { name: 'timeout-case-4' });
    const resAntTimeout = await anthropicTimeoutSetup.app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': vkey4.apiKey,
      },
      body: JSON.stringify({
        model: 'fast-timeout-ant/claude-sonnet-4-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(resAntTimeout.status).toBe(504);
  });
});
