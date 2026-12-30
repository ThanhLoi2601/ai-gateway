import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import {
  OpenAIResponsesSseUsageTap,
  parseOpenAIResponsesUsageFields,
} from '../../src/core/openai-responses-passthrough.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { providers, usageLogs } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey, revokeVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-responses-tests-32-chars+';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeByteSplitStream(text: string, chunkSizes: number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const size = chunkSizes[idx % chunkSizes.length] ?? 7;
      idx += 1;
      const slice = bytes.subarray(offset, offset + size);
      offset += slice.byteLength;
      controller.enqueue(slice);
    },
  });
}

describe('POST /v1/responses pass-through endpoint', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup(options?: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    configOverrides?: Partial<AppConfig['gateway']>;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-responses-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logLines: string[] = [];
    const logger = createLogger('info', (line) => logLines.push(line));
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
        LOG_LEVEL: 'info',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: path.join(dir, 'missing.yaml'),
        ADMIN_MASTER_KEY: ADMIN_KEY,
        ENCRYPTION_MASTER_KEY: ENC_KEY,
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
          openai: {
            type: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            supportsStreamIncludeUsage: true,
            keys: [
              { label: 'oai-1', apiKey: 'sk-openai-primary-secret-123456' },
              { label: 'oai-2', apiKey: 'sk-openai-backup-secret-654321' },
            ],
          },
          'openai-backup': {
            type: 'openai_compat',
            baseUrl: 'https://backup.openai.example/v1',
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'bkp-1', apiKey: 'sk-backup-secret-999999' }],
          },
          anthropic: {
            type: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            keys: [{ label: 'ant-1', apiKey: 'sk-ant-secret-123456' }],
          },
          gemini: {
            type: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com',
            keys: [{ label: 'gem-1', apiKey: 'AIzaGeminiSecret1234567890' }],
          },
          'host-cli-bridge': {
            type: 'openai_compat',
            baseUrl: 'http://127.0.0.1:8790/v1',
            supportsStreamIncludeUsage: true,
            timeoutMs: 120000,
            keys: [{ label: 'bridge', apiKey: 'bridge-local-token' }],
          },
        },
        aliases: {
          'resp-primary': {
            targets: [
              { provider: 'openai', model: 'gpt-6-luna' },
              { provider: 'openai-backup', model: 'gpt-6.1-sol' },
            ],
          },
          'mixed-fallback': {
            targets: [
              { provider: 'anthropic', model: 'claude-sonnet-4-5' },
              { provider: 'openai', model: 'gpt-6-luna' },
            ],
          },
          'unsupported-only': {
            targets: [
              { provider: 'anthropic', model: 'claude-sonnet-4-5' },
              { provider: 'gemini', model: 'gemini-2.5-pro' },
            ],
          },
        },
        allowDirectProviderPrefix: true,
        ...options?.configOverrides,
      },
    };

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      usageQueue,
      fetchImpl: options?.fetchImpl,
      now: options?.now,
    });

    return { app, conn, usageQueue, logLines };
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

  it('enforces virtual key auth (401), allowedModels (403), unknown model (404), and body validation (400) with OpenAI error envelope', async () => {
    const { app, conn } = setup();
    const scopedKey = createVirtualKey(conn.db, {
      name: 'responses-scoped',
      allowedModels: ['resp-primary'],
    });
    const revokedKey = createVirtualKey(conn.db, { name: 'responses-revoked' });
    revokeVirtualKey(conn.db, revokedKey.id);

    // 401 missing key
    const missingAuth = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'resp-primary', input: 'hi' }),
    });
    expect(missingAuth.status).toBe(401);
    const missingJson = (await missingAuth.json()) as { error: { type: string; code: string } };
    expect(missingJson.error.type).toBe('authentication_error');

    // 401 revoked key
    const revokedAuth = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${revokedKey.apiKey}`,
      },
      body: JSON.stringify({ model: 'resp-primary', input: 'hi' }),
    });
    expect(revokedAuth.status).toBe(401);

    // 403 disallowed model
    const forbidden = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${scopedKey.apiKey}`,
      },
      body: JSON.stringify({ model: 'openai/gpt-6-luna', input: 'hi' }),
    });
    expect(forbidden.status).toBe(403);
    const forbiddenJson = (await forbidden.json()) as { error: { type: string; code: string } };
    expect(forbiddenJson.error.type).toBe('permission_error');

    // 404 unknown model
    const unrestrictedKey = createVirtualKey(conn.db, { name: 'responses-full' });
    const unknownModel = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${unrestrictedKey.apiKey}`,
      },
      body: JSON.stringify({ model: 'does-not-exist', input: 'hi' }),
    });
    expect(unknownModel.status).toBe(404);
    const unknownJson = (await unknownModel.json()) as { error: { type: string; code: string } };
    expect(unknownJson.error.type).toBe('not_found_error');

    // 400 missing model
    const badBody = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${unrestrictedKey.apiKey}`,
      },
      body: JSON.stringify({ input: 'hi' }),
    });
    expect(badBody.status).toBe(400);
    const badJson = (await badBody.json()) as { error: { type: string; param: string | null } };
    expect(badJson.error.type).toBe('invalid_request_error');
    expect(badJson.error.param).toBe('model');
  });

  it('passes through non-stream 200 JSON verbatim, records usage to Async Usage Queue, and never logs secrets or prompts', async () => {
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};

    const upstreamResponsePayload = {
      id: 'resp_001',
      object: 'response',
      status: 'completed',
      model: 'gpt-6-luna',
      output: [
        {
          id: 'msg_001',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello from Responses API!' }],
        },
      ],
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 200 },
        output_tokens: 300,
        output_tokens_details: { reasoning_tokens: 120 },
        total_tokens: 1300,
      },
    };

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify(upstreamResponsePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app, conn, usageQueue, logLines } = setup({ fetchImpl: mockFetch });
    const vkey = createVirtualKey(conn.db, { name: 'opencode-client' });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey.apiKey}`,
      },
      body: JSON.stringify({
        model: 'resp-primary',
        instructions: 'TOP-SECRET-PROMPT-DO-NOT-LOG',
        input: 'Say hello',
        reasoning: { effort: 'medium' },
        tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-gateway-provider')).toBe('openai');
    expect(res.headers.get('x-gateway-model')).toBe('gpt-6-luna');
    expect(res.headers.get('x-gateway-fallback-count')).toBe('0');

    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    expect(capturedHeaders.get('authorization')).toBe('Bearer sk-openai-primary-secret-123456');
    expect(capturedBody.model).toBe('gpt-6-luna');
    expect(capturedBody.reasoning).toEqual({ effort: 'medium' });
    expect(capturedBody.instructions).toBe('TOP-SECRET-PROMPT-DO-NOT-LOG');

    const bodyJson = (await res.json()) as typeof upstreamResponsePayload;
    expect(bodyJson).toEqual(upstreamResponsePayload);

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestedModel: 'resp-primary',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-6-luna',
      isStream: 0,
      statusCode: 200,
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      fallbackCount: 0,
    });
    expect(rows[0]?.costUsd).toBeGreaterThan(0);

    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain('sk-openai-primary-secret-123456');
    expect(joinedLogs).not.toContain(vkey.apiKey);
    expect(joinedLogs).not.toContain('TOP-SECRET-PROMPT-DO-NOT-LOG');
  });

  it('streams SSE bytes verbatim and taps response.completed usage into Async Usage Queue', async () => {
    const ssePayload = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_stream_1","status":"in_progress","model":"gpt-6-luna"}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"Xin chào "}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"thế giới 🚀"}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_stream_1","status":"completed","usage":{"input_tokens":500,"input_tokens_details":{"cached_tokens":100},"output_tokens":80,"output_tokens_details":{"reasoning_tokens":30},"total_tokens":580}}}',
      '',
    ].join('\n');

    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(makeByteSplitStream(ssePayload, [3, 5, 11, 2]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });
    const vkey = createVirtualKey(conn.db, { name: 'responses-stream-client' });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey.apiKey}`,
      },
      body: JSON.stringify({
        model: 'resp-primary',
        input: 'Stream Vietnamese',
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-gateway-provider')).toBe('openai');
    expect(res.headers.get('x-gateway-model')).toBe('gpt-6-luna');

    const receivedText = await res.text();
    expect(receivedText).toBe(ssePayload);

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      isStream: 1,
      statusCode: 200,
      inputTokens: 500,
      outputTokens: 80,
      cacheReadTokens: 100,
    });
    expect(rows[0]?.costUsd).toBeGreaterThan(0);
  });

  it('performs pre-first-byte fallback on 429 and 500, and does NOT fallback on 400 client error', async () => {
    const calledUrls: string[] = [];
    let mode: '429' | '500' | '400' = '429';

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.startsWith('https://api.openai.com/v1')) {
        if (mode === '429') {
          return new Response(
            JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '10' } },
          );
        }
        if (mode === '500') {
          return new Response(
            JSON.stringify({ error: { message: 'internal error', type: 'api_error' } }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            error: { message: 'invalid input param', type: 'invalid_request_error' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'resp_backup_ok',
          object: 'response',
          status: 'completed',
          model: 'gpt-6.1-sol',
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn } = setup({ fetchImpl: mockFetch });
    const vkey = createVirtualKey(conn.db, { name: 'fallback-client' });

    // 429 on primary keys -> fallback to openai-backup
    mode = '429';
    const res429 = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey.apiKey}`,
      },
      body: JSON.stringify({ model: 'resp-primary', input: 'hi' }),
    });
    expect(res429.status).toBe(200);
    expect(res429.headers.get('x-gateway-provider')).toBe('openai-backup');
    expect(res429.headers.get('x-gateway-fallback-count')).toBe('1');

    // Fresh app for 500 fallback test
    calledUrls.length = 0;
    mode = '500';
    const setup500 = setup({ fetchImpl: mockFetch });
    const vkey500 = createVirtualKey(setup500.conn.db, { name: 'fallback-500' });
    const res500 = await setup500.app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey500.apiKey}`,
      },
      body: JSON.stringify({ model: 'resp-primary', input: 'hi' }),
    });
    expect(res500.status).toBe(200);
    expect(res500.headers.get('x-gateway-provider')).toBe('openai-backup');
    expect(res500.headers.get('x-gateway-fallback-count')).toBe('1');

    // Fresh app for 400 non-retryable client error (must NOT hit backup)
    calledUrls.length = 0;
    mode = '400';
    const setup400 = setup({ fetchImpl: mockFetch });
    const vkey400 = createVirtualKey(setup400.conn.db, { name: 'no-fallback-400' });
    const res400 = await setup400.app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey400.apiKey}`,
      },
      body: JSON.stringify({ model: 'resp-primary', input: 'hi' }),
    });
    expect(res400.status).toBe(400);
    expect(calledUrls).toEqual(['https://api.openai.com/v1/responses']);
  });

  it('cancels upstream stream promptly on client abort and records status 499', async () => {
    let upstreamCancelled = false;
    const encoder = new TextEncoder();

    const mockFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_abort"}}\n\n',
            ),
          );
        },
        cancel() {
          upstreamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });
    const vkey = createVirtualKey(conn.db, { name: 'abort-client' });
    const abortController = new AbortController();

    const res = await app.request(
      new Request('http://localhost/v1/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vkey.apiKey}`,
        },
        body: JSON.stringify({ model: 'resp-primary', input: 'hang', stream: true }),
        signal: abortController.signal,
      }),
    );

    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const first = await reader?.read();
    expect(first?.done).toBe(false);

    abortController.abort(new Error('client closed connection'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(upstreamCancelled).toBe(true);
    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      statusCode: 499,
      errorCode: 'client_aborted',
      isStream: 1,
    });
  });

  it('returns 400 for unsupported providers (anthropic, gemini, host-cli-bridge) and falls back pre-first-byte when a supported target follows', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          id: 'resp_fallback_ok',
          object: 'response',
          status: 'completed',
          model: 'gpt-6-luna',
          usage: { input_tokens: 20, output_tokens: 10 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn } = setup({ fetchImpl: mockFetch });
    const vkey = createVirtualKey(conn.db, { name: 'unsupported-test' });

    // Direct anthropic, gemini, host-cli-bridge, and unsupported-only alias -> 400
    for (const model of [
      'anthropic/claude-sonnet-4-5',
      'gemini/gemini-2.5-pro',
      'host-cli-bridge/codex',
      'unsupported-only',
    ]) {
      const res = await app.request('/v1/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vkey.apiKey}`,
        },
        body: JSON.stringify({ model, input: 'hi' }),
      });
      expect(res.status).toBe(400);
      const errJson = (await res.json()) as { error: { type: string; code: string } };
      expect(errJson.error.type).toBe('invalid_request_error');
      expect(errJson.error.code).toBe('unsupported_provider_for_responses');
    }
    expect(mockFetch).not.toHaveBeenCalled();

    // Alias with [anthropic, openai] skips unsupported anthropic pre-first-byte and succeeds on openai
    const mixedRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey.apiKey}`,
      },
      body: JSON.stringify({ model: 'mixed-fallback', input: 'hi' }),
    });
    expect(mixedRes.status).toBe(200);
    expect(mixedRes.headers.get('x-gateway-provider')).toBe('openai');
    expect(mixedRes.headers.get('x-gateway-fallback-count')).toBe('1');

    // Also verify DB provider created from host-cli-bridge preset under custom id is rejected with 400
    const now = Date.now();
    const setup2 = setup({ fetchImpl: mockFetch });
    setup2.conn.db
      .insert(providers)
      .values({
        id: 'my-cli-bridge',
        displayName: 'Custom CLI Bridge',
        type: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8790/v1',
        presetId: 'host-cli-bridge',
        timeoutMs: 120000,
        supportsStreamIncludeUsage: 1,
        isActive: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const appWithDbPreset = createApp({
      db: setup2.conn.db,
      sqlite: setup2.conn.sqlite,
      config: {
        env: {
          PORT: 8787,
          HOST: '127.0.0.1',
          LOG_LEVEL: 'info',
          DATABASE_PATH: ':memory:',
          CONFIG_PATH: './missing.yaml',
          ADMIN_MASTER_KEY: ADMIN_KEY,
          ENCRYPTION_MASTER_KEY: ENC_KEY,
        },
        gateway: {
          server: { requestTimeoutMs: 5000, connectTimeoutMs: 2000, defaultMaxTokens: 4096 },
          resilience: {
            rateLimitCooldownMs: 30000,
            maxCooldownMs: 300000,
            consecutiveErrorsToTrip: 3,
            circuitOpenMs: 30000,
          },
          providers: {},
          aliases: {},
          allowDirectProviderPrefix: true,
        },
      },
      fetchImpl: mockFetch,
    });
    const vkey2 = createVirtualKey(setup2.conn.db, { name: 'preset-check' });
    const bridgePresetRes = await appWithDbPreset.request('/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vkey2.apiKey}`,
      },
      body: JSON.stringify({ model: 'my-cli-bridge/codex', input: 'hi' }),
    });
    expect(bridgePresetRes.status).toBe(400);
    const bridgeErr = (await bridgePresetRes.json()) as { error: { code: string } };
    expect(bridgeErr.error.code).toBe('unsupported_provider_for_responses');
  });

  it('parses input/output/cached/reasoning usage fields from response.completed and response.incomplete events', () => {
    expect(
      parseOpenAIResponsesUsageFields({
        input_tokens: 120,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 55,
        output_tokens_details: { reasoning_tokens: 25 },
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 55,
      cacheReadTokens: 40,
      reasoningTokens: 25,
    });

    const tap = new OpenAIResponsesSseUsageTap();
    const incompleteSse =
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","usage":{"input_tokens":300,"input_tokens_details":{"cached_tokens":50},"output_tokens":90,"output_tokens_details":{"reasoning_tokens":70}}}}\n\n';
    tap.feed(new TextEncoder().encode(incompleteSse), 1000);
    tap.finish(1000);

    expect(tap.sawError).toBe(false);
    expect(tap.usage).toEqual({
      inputTokens: 300,
      outputTokens: 90,
      cacheReadTokens: 50,
      reasoningTokens: 70,
    });
  });
});
