import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs, virtualKeys } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-pr6-nit-tests-32+';

describe('PR 6 reviewer nit regression tests', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup(fetchImpl: typeof fetch) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-pr6-nits-'));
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
      },
      gateway: {
        server: {
          requestTimeoutMs: 5000,
          connectTimeoutMs: 2000,
          defaultMaxTokens: 1024,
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
            baseUrl: 'https://api.anthropic.com',
            keys: [{ label: 'k1', apiKey: 'sk-ant-test-key-1234567890' }],
          },
        },
        aliases: {
          claude: {
            targets: [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }],
          },
        },
        allowDirectProviderPrefix: true,
      },
    };

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      usageQueue,
      fetchImpl,
      webDistDir: path.join(dir, 'no-web-dist'),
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

  it('Nit 1: caches finalizePromise in Fast-Path SSE so concurrent abort and cancel await upstream teardown and record usage once', async () => {
    let resolveUpstreamCancel!: () => void;
    let cancelCallCount = 0;
    let markCancelStarted!: () => void;
    const upstreamCancelStarted = new Promise<void>((resolve) => {
      markCancelStarted = resolve;
    });

    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":12}}}\n\n',
          ),
        );
      },
      cancel() {
        cancelCallCount += 1;
        markCancelStarted();
        return new Promise<void>((resolve) => {
          resolveUpstreamCancel = resolve;
        });
      },
    });

    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(upstreamStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup(fetchMock);
    const vkey = createVirtualKey(conn.db, { name: 'nit1-key' });
    const abortController = new AbortController();

    const response = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': vkey.apiKey,
      },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: abortController.signal,
    });

    expect(response.status).toBe(200);
    if (!response.body) {
      throw new Error('Expected response body');
    }
    const reader = response.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    // Trigger abort first (starts finalizePromise), then call reader.cancel() concurrently.
    abortController.abort();
    await upstreamCancelStarted;

    let cancelResolved = false;
    const cancelPromise = reader.cancel().then(() => {
      cancelResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    // reader.cancel() must wait on the cached finalizePromise until upstream cancel resolves.
    expect(cancelResolved).toBe(false);
    expect(cancelCallCount).toBe(1);

    resolveUpstreamCancel();
    await cancelPromise;
    expect(cancelResolved).toBe(true);

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.statusCode).toBe(499);
    expect(rows[0]?.errorCode).toBe('client_aborted');
  });

  it('Nit 2: parses upstream JSON body only once in non-stream Fast-Path while recording usage and cost', async () => {
    const rawUpstreamPayload = JSON.stringify({
      id: 'msg_once',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'Parsed once!' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      },
    });

    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(rawUpstreamPayload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app, conn, usageQueue } = setup(fetchMock);
    const vkey = createVirtualKey(conn.db, { name: 'nit2-key' });

    const originalJsonParse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      return originalJsonParse(text, reviver);
    });

    const response = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': vkey.apiKey,
      },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 64,
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(rawUpstreamPayload);

    const upstreamParseCalls = parseSpy.mock.calls.filter(([arg]) => arg === rawUpstreamPayload);
    expect(upstreamParseCalls).toHaveLength(1);

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.inputTokens).toBe(100);
    expect(rows[0]?.outputTokens).toBe(50);
    expect(rows[0]?.cacheReadTokens).toBe(20);
    expect(rows[0]?.cacheWriteTokens).toBe(10);
    expect(rows[0]?.costUsd).toBeGreaterThan(0);
  });

  it('Nit 3: checks monthlyBudgetUsd before rateLimiter.consume so budget-blocked requests do not consume an RPM slot', async () => {
    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          id: 'msg_ok',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Allowed after budget increase' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn } = setup(fetchMock);
    const vkey = createVirtualKey(conn.db, {
      name: 'nit3-key',
      rateLimitRpm: 1,
      monthlyBudgetUsd: 0,
    });

    // First call is rejected due to monthly budget = 0
    const blocked = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': vkey.apiKey,
      },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'blocked' }],
      }),
    });
    expect(blocked.status).toBe(429);
    const blockedJson = (await blocked.json()) as { error: { message: string } };
    expect(blockedJson.error.message).toContain('monthly USD budget');

    // Raise monthly budget within the same minute; RPM slot must still be free!
    conn.db
      .update(virtualKeys)
      .set({ monthlyBudgetUsd: 10 })
      .where(eq(virtualKeys.id, vkey.id))
      .run();

    const allowed = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': vkey.apiKey,
      },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'allowed' }],
      }),
    });
    expect(allowed.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
