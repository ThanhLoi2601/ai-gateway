import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { providerCredentials, usageLogs } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import {
  ADMIN_PLAYGROUND_KEY_HASH,
  createVirtualKey,
  revokeVirtualKey,
} from '../../src/db/virtual-keys.js';
import { LoginRateLimiter } from '../../src/security/admin-session.js';
import { encryptSecret } from '../../src/security/crypto.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-pr6-integration-tests-32+';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WRONG_ENC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const INBOUND_FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/anthropic-inbound',
);
const GEMINI_FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/gemini',
);
const OPENAI_FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/openai',
);

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed) {
      continue;
    }
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    frames.push({
      event,
      data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
    });
  }
  return frames;
}

function assertStrictAnthropicSseSequence(
  frames: Array<{ event: string; data: Record<string, unknown> }>,
): void {
  expect(frames[0]?.event).toBe('message_start');
  expect(frames[frames.length - 2]?.event).toBe('message_delta');
  expect(frames[frames.length - 1]?.event).toBe('message_stop');

  let openIdx: number | null = null;
  let nextIdx = 0;
  for (const frame of frames) {
    if (frame.event === 'content_block_start') {
      expect(openIdx).toBeNull();
      expect(frame.data.index).toBe(nextIdx);
      openIdx = nextIdx;
      nextIdx += 1;
    } else if (frame.event === 'content_block_delta') {
      expect(frame.data.index).toBe(openIdx);
    } else if (frame.event === 'content_block_stop') {
      expect(frame.data.index).toBe(openIdx);
      openIdx = null;
    } else if (frame.event === 'message_delta') {
      expect(openIdx).toBeNull();
    }
  }
}

describe('PR 6 Inbound Anthropic Messages API & PR 5 Nit Regressions', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup(options?: {
    fetchImpl?: typeof fetch;
    encryptionMasterKey?: string;
    trustProxy?: boolean;
    now?: () => number;
    rateLimiter?: LoginRateLimiter;
    withYamlProviders?: boolean;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-pr6-test-'));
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

    const withYaml = options?.withYamlProviders ?? true;
    const config: AppConfig = {
      env: {
        PORT: 8787,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'info',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: path.join(dir, 'missing.yaml'),
        ADMIN_MASTER_KEY: ADMIN_KEY,
        TRUST_PROXY: options?.trustProxy,
        ENCRYPTION_MASTER_KEY: options?.encryptionMasterKey ?? ENC_KEY,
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
        providers: withYaml
          ? {
              anthropic: {
                type: 'anthropic',
                baseUrl: 'https://api.anthropic.com',
                keys: [
                  { label: 'ant-1', apiKey: 'sk-ant-upstream-key-1' },
                  { label: 'ant-2', apiKey: 'sk-ant-upstream-key-2' },
                ],
              },
              gemini: {
                type: 'gemini',
                baseUrl: 'https://generativelanguage.googleapis.com',
                keys: [{ label: 'gem-1', apiKey: 'AIzaGeminiUpstreamKey1234567890' }],
              },
              openai: {
                type: 'openai',
                baseUrl: 'https://api.openai.com/v1',
                supportsStreamIncludeUsage: true,
                keys: [{ label: 'oai-1', apiKey: 'sk-openai-upstream-key-12345678' }],
              },
            }
          : {},
        aliases: withYaml
          ? {
              'claude-smart': {
                targets: [
                  { provider: 'anthropic', model: 'claude-sonnet-4-5' },
                  { provider: 'gemini', model: 'gemini-2.5-pro' },
                ],
              },
              'gem-only': {
                targets: [{ provider: 'gemini', model: 'gemini-2.5-pro' }],
              },
              'oai-only': {
                targets: [{ provider: 'openai', model: 'gpt-4.1' }],
              },
            }
          : {},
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
      now: options?.now,
      rateLimiter: options?.rateLimiter,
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

  it('supports x-api-key and Bearer auth and returns Anthropic error envelopes for 401/403/404/400/429/503', async () => {
    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      if (body.model === 'overloaded') {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: 'Upstream overloaded' },
          }),
          { status: 529, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'msg_ok',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1000, output_tokens: 1000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch, now: () => nowMs });
    const fullKey = createVirtualKey(conn.db, {
      name: 'claude-code',
      allowedModels: ['claude-smart', 'anthropic/overloaded'],
    });
    const rpmKey = createVirtualKey(conn.db, { name: 'rpm-limited', rateLimitRpm: 1 });
    const budgetKey = createVirtualKey(conn.db, { name: 'budget-limited', monthlyBudgetUsd: 0.01 });
    const revokedKey = createVirtualKey(conn.db, { name: 'revoked' });
    revokeVirtualKey(conn.db, revokedKey.id);

    // Missing key -> 401 Anthropic envelope
    const missingRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(missingRes.status).toBe(401);
    expect(await missingRes.json()).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: expect.any(String) },
    });

    // __admin_playground__ hash blocked
    const pgRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ADMIN_PLAYGROUND_KEY_HASH,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(pgRes.status).toBe(401);
    expect((await pgRes.json()).error.type).toBe('authentication_error');

    // Revoked key blocked
    const revRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': revokedKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(revRes.status).toBe(401);
    expect((await revRes.json()).error.type).toBe('authentication_error');

    // x-api-key works
    const xApiKeyOk = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': fullKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(xApiKeyOk.status).toBe(200);

    // Bearer works
    const bearerOk = await app.request('/v1/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fullKey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(bearerOk.status).toBe(200);

    // 403 permission_error for disallowed model
    const forbiddenRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': fullKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gem-only',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(forbiddenRes.status).toBe(403);
    expect((await forbiddenRes.json()).error.type).toBe('permission_error');

    // 404 not_found_error for unknown model (use rpmKey before checking limit? Use unlimited key)
    const unlimitedKey = createVirtualKey(conn.db, { name: 'unlimited' });
    const notFoundRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': unlimitedKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'does-not-exist',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(notFoundRes.status).toBe(404);
    expect((await notFoundRes.json()).error.type).toBe('not_found_error');

    // 400 invalid JSON & invalid schema
    const badJsonRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': unlimitedKey.apiKey, 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    expect(badJsonRes.status).toBe(400);
    expect((await badJsonRes.json()).error.type).toBe('invalid_request_error');

    // 503 overloaded_error from upstream 529
    const overloadedRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': fullKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'anthropic/overloaded',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(overloadedRes.status).toBe(503);
    expect((await overloadedRes.json()).error.type).toBe('overloaded_error');

    // 429 rate_limit_rpm with Retry-After
    const rpm1 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': rpmKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(rpm1.status).toBe(200);
    const rpm2 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': rpmKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(rpm2.status).toBe(429);
    expect(Number(rpm2.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await rpm2.json()).error.type).toBe('rate_limit_error');

    // 429 monthly_budget_usd enforced via pending + persisted usage
    const b1 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': budgetKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(b1.status).toBe(200);
    // 1000 in ($0.003) + 1000 out ($0.015) = $0.018 > $0.01 budget
    const b2 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': budgetKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(b2.status).toBe(429);
    expect((await b2.json()).error.type).toBe('rate_limit_error');

    // Also verify after flushing to SQLite
    usageQueue.flushNow();
    const b3 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': budgetKey.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(b3.status).toBe(429);
    nowMs += 60_000;
  });

  it('runs Fast-Path Pass-Through preserving anthropic-beta, cache_control, thinking+signature, stripping client auth, rotating keys on 429, no fallback on 400, and capturing cache tokens', async () => {
    const sseFixture = readFileSync(
      path.join(INBOUND_FIXTURES_DIR, 'passthrough-thinking-cache.sse'),
      'utf8',
    );
    const seenCalls: Array<{
      url: string;
      headers: Headers;
      body: Record<string, unknown>;
    }> = [];
    let attempt = 0;

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenCalls.push({ url: String(url), headers, body });

      if (body.model === 'bad-400') {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'bad param' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'rate limited key 1' },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(sseFixture, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue, logLines } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'cc-passthrough' });

    const res = await app.request('/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': vk.apiKey,
        authorization: 'Bearer client-should-be-stripped',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'interleaved-thinking-2025-05-14,prompt-caching-2024-07-31',
        'x-unwhitelisted-client-header': 'drop-me',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 1024,
        stream: true,
        system: [
          { type: 'text', text: 'PRIVATE_SYSTEM_PROMPT', cache_control: { type: 'ephemeral' } },
        ],
        thinking: { type: 'enabled', budget_tokens: 512 },
        metadata: { user_id: 'u1' },
        messages: [{ role: 'user', content: 'PRIVATE_USER_PROMPT' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Gateway-Provider')).toBe('anthropic');
    expect(res.headers.get('X-Gateway-Model')).toBe('claude-sonnet-4-5');
    expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('0');

    const bodyText = await res.text();
    // Exact verbatim pass-through of SSE payload.
    expect(bodyText).toBe(sseFixture);

    // Attempt 1 used ant-1, hit 429; attempt 2 rotated to ant-2.
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]?.headers.get('x-api-key')).toBe('sk-ant-upstream-key-1');
    expect(seenCalls[1]?.headers.get('x-api-key')).toBe('sk-ant-upstream-key-2');
    for (const call of seenCalls) {
      expect(call.url).toBe('https://api.anthropic.com/v1/messages');
      expect(call.headers.get('authorization')).toBeNull();
      expect(call.headers.get('x-unwhitelisted-client-header')).toBeNull();
      expect(call.headers.get('anthropic-version')).toBe('2023-06-01');
      expect(call.headers.get('anthropic-beta')).toBe(
        'interleaved-thinking-2025-05-14,prompt-caching-2024-07-31',
      );
      expect(call.body.model).toBe('claude-sonnet-4-5');
      expect(call.body.thinking).toEqual({ type: 'enabled', budget_tokens: 512 });
      expect(call.body.metadata).toEqual({ user_id: 'u1' });
      expect(call.body.system).toEqual([
        { type: 'text', text: 'PRIVATE_SYSTEM_PROMPT', cache_control: { type: 'ephemeral' } },
      ]);
    }

    usageQueue.flushNow();
    const logs = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vk.id)).all();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      resolvedProvider: 'anthropic',
      resolvedModel: 'claude-sonnet-4-5',
      credentialLabel: 'ant-2',
      statusCode: 200,
      fallbackCount: 0,
      inputTokens: 140,
      outputTokens: 42,
      cacheWriteTokens: 320,
      cacheReadTokens: 95,
    });
    expect(logs[0]?.ttftMs).not.toBeNull();

    // 400 from upstream must NOT rotate or fallback.
    const callsBefore400 = seenCalls.length;
    const err400 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'anthropic/bad-400',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'bad' }],
      }),
    });
    expect(err400.status).toBe(400);
    expect(seenCalls.length).toBe(callsBefore400 + 1);
    expect((await err400.json()).error.type).toBe('invalid_request_error');

    const logsStr = logLines.join('\n');
    expect(logsStr).not.toContain(vk.apiKey);
    expect(logsStr).not.toContain('sk-ant-upstream-key-1');
    expect(logsStr).not.toContain('sk-ant-upstream-key-2');
    expect(logsStr).not.toContain('PRIVATE_SYSTEM_PROMPT');
    expect(logsStr).not.toContain('PRIVATE_USER_PROMPT');
  });

  it('translates /v1/messages to Gemini and OpenAI (streaming text + multi-turn tool calling) returning strict Anthropic SSE', async () => {
    const gemTextSse = readFileSync(path.join(GEMINI_FIXTURES_DIR, 'stream-text.sse'), 'utf8');
    const gemToolSse = readFileSync(
      path.join(GEMINI_FIXTURES_DIR, 'tool-calling-turn1.sse'),
      'utf8',
    );
    const oaiTextSse = readFileSync(path.join(OPENAI_FIXTURES_DIR, 'stream-text.sse'), 'utf8');
    const oaiToolSse = readFileSync(
      path.join(OPENAI_FIXTURES_DIR, 'tool-calling-turn1.sse'),
      'utf8',
    );

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        if (body.tools) {
          return new Response(gemToolSse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response(gemTextSse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (body.tools) {
        return new Response(oaiToolSse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(oaiTextSse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'translate-client' });

    for (const alias of ['gem-only', 'oai-only']) {
      const textRes = await app.request('/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: alias,
          max_tokens: 256,
          stream: true,
          messages: [{ role: 'user', content: 'Say hi' }],
        }),
      });
      expect(textRes.status).toBe(200);
      const textFrames = parseSseFrames(await textRes.text());
      assertStrictAnthropicSseSequence(textFrames);

      const toolRes = await app.request('/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: alias,
          max_tokens: 256,
          stream: true,
          tools: [
            {
              name: 'get_weather',
              input_schema: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          ],
          messages: [
            { role: 'user', content: 'Weather in Hanoi?' },
            {
              role: 'assistant',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_prev_1',
                  name: 'get_weather',
                  input: { city: 'Hanoi' },
                },
              ],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_prev_1', content: '30C Sunny' }],
            },
          ],
        }),
      });
      expect(toolRes.status).toBe(200);
      const toolFrames = parseSseFrames(await toolRes.text());
      assertStrictAnthropicSseSequence(toolFrames);
      const msgDelta = toolFrames.find((f) => f.event === 'message_delta');
      expect((msgDelta?.data.delta as { stop_reason: string }).stop_reason).toBe('tool_use');
    }
  });

  it('falls back from Anthropic 429 before first-byte to Gemini returning valid Anthropic SSE and fallback_count = 1', async () => {
    const gemTextSse = readFileSync(path.join(GEMINI_FIXTURES_DIR, 'stream-text.sse'), 'utf8');
    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('api.anthropic.com')) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'Quota exceeded' },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(gemTextSse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'fallback-client' });

    const res = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 256,
        stream: true,
        messages: [{ role: 'user', content: 'Hello fallback' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Gateway-Provider')).toBe('gemini');
    expect(res.headers.get('X-Gateway-Model')).toBe('gemini-2.5-pro');
    expect(res.headers.get('X-Gateway-Fallback-Count')).toBe('1');

    const frames = parseSseFrames(await res.text());
    assertStrictAnthropicSseSequence(frames);

    usageQueue.flushNow();
    const logs = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vk.id)).all();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      resolvedProvider: 'gemini',
      resolvedModel: 'gemini-2.5-pro',
      fallbackCount: 1,
      statusCode: 200,
    });
  });

  it('does NOT fallback on mid-stream errors after first-byte (both Fast-Path & Translation) and emits event: error', async () => {
    let geminiCalledForFallback = false;
    const mockFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('api.anthropic.com')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_mid","role":"assistant","model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Mid-stream failure"}}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      geminiCalledForFallback = true;
      const encoder = new TextEncoder();
      const gemStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"responseId":"gem_mid","candidates":[{"content":{"parts":[{"text":"partial"}]}}]}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode('data: {"error":{"code":500,"message":"Gemini boom"}}\n\n'),
          );
          controller.close();
        },
      });
      return new Response(gemStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'mid-error-client' });

    const fastRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-smart',
        max_tokens: 100,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(fastRes.status).toBe(200);
    const fastFrames = parseSseFrames(await fastRes.text());
    expect(fastFrames.some((f) => f.event === 'error')).toBe(true);
    expect(geminiCalledForFallback).toBe(false);

    const transRes = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gem-only',
        max_tokens: 100,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(transRes.status).toBe(200);
    const transFrames = parseSseFrames(await transRes.text());
    expect(transFrames.some((f) => f.event === 'error')).toBe(true);
    expect(transFrames.some((f) => f.event === 'message_stop')).toBe(false);

    usageQueue.flushNow();
    const logs = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vk.id)).all();
    expect(logs.every((l) => l.statusCode === 502)).toBe(true);
  });

  it('cancels upstream immediately on client abort mid-stream (Fast-Path & Translation) and records 499', async () => {
    let upstreamAbortedCount = 0;

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const encoder = new TextEncoder();
      const signal = init?.signal;
      signal?.addEventListener('abort', () => {
        upstreamAbortedCount += 1;
      });

      const isAnthropic = String(url).includes('api.anthropic.com');
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              isAnthropic
                ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_a","role":"assistant","model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":5,"output_tokens":1}}}\n\n'
                : 'data: {"responseId":"gem_a","candidates":[{"content":{"parts":[{"text":"first"}]}}]}\n\n',
            ),
          );
        },
        cancel() {
          // Stream cancelled on abort.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'abort-client' });

    for (const model of ['claude-smart', 'gem-only']) {
      const controller = new AbortController();
      const res = await app.request('/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': vk.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: 100,
          stream: true,
          messages: [{ role: 'user', content: 'abort me' }],
        }),
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect(reader).toBeDefined();
      await reader?.read();
      controller.abort();
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(upstreamAbortedCount).toBe(2);
    usageQueue.flushNow();
    const logs = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vk.id)).all();
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.statusCode === 499)).toBe(true);
  });

  it('handles POST /v1/messages/count_tokens for Anthropic forward and non-Anthropic heuristic', async () => {
    let seenHeaders = new Headers();
    let seenUrl = '';
    let seenBody: Record<string, unknown> = {};

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      seenUrl = String(url);
      seenHeaders = new Headers(init?.headers);
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ input_tokens: 345 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app, conn } = setup({ fetchImpl: mockFetch });
    const vk = createVirtualKey(conn.db, { name: 'count-client' });

    const antRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'x-api-key': vk.apiKey,
        authorization: 'Bearer strip-me',
        'anthropic-beta': 'token-counting-2024-11-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-smart',
        messages: [{ role: 'user', content: 'Count these tokens' }],
      }),
    });
    expect(antRes.status).toBe(200);
    expect(antRes.headers.get('X-Gateway-Token-Count-Mode')).toBeNull();
    expect(await antRes.json()).toEqual({ input_tokens: 345 });
    expect(seenUrl).toBe('https://api.anthropic.com/v1/messages/count_tokens');
    expect(seenHeaders.get('x-api-key')).toBe('sk-ant-upstream-key-1');
    expect(seenHeaders.get('authorization')).toBeNull();
    expect(seenHeaders.get('anthropic-beta')).toBe('token-counting-2024-11-01');
    expect(seenBody.model).toBe('claude-sonnet-4-5');

    const gemRes = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vk.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gem-only',
        messages: [{ role: 'user', content: '12345678' }],
      }),
    });
    expect(gemRes.status).toBe(200);
    expect(gemRes.headers.get('X-Gateway-Token-Count-Mode')).toBe('heuristic');
    expect(await gemRes.json()).toEqual({ input_tokens: 6 }); // ceil(8/4) + 1*4
  });

  it('covers regression tests for all 5 PR 5 reviewer nits', async () => {
    let nowMs = 1_000_000;
    const rateLimiter = new LoginRateLimiter({
      maxAttempts: 2,
      maxTrackedIps: 2,
      now: () => nowMs,
    });
    const { app, conn } = setup({
      withYamlProviders: true,
      trustProxy: false,
      now: () => nowMs,
      rateLimiter,
    });
    const adminHeaders = {
      Authorization: `Bearer ${ADMIN_KEY}`,
      'Content-Type': 'application/json',
    };

    // Nit 5: POST /admin/providers creating a DB override for YAML provider returns actual referencedByAliases
    const overrideRes = await app.request('/admin/providers', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'anthropic',
        displayName: 'Anthropic Override',
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
      }),
    });
    expect(overrideRes.status).toBe(201);
    const overrideBody = (await overrideRes.json()) as {
      source: string;
      referencedByAliases: string[];
    };
    expect(overrideBody.source).toBe('override');
    expect(overrideBody.referencedByAliases).toEqual(['claude-smart']);

    // Nit 1: active credential on disabled provider reports status: 'disabled' (not 'healthy')
    const dynProvRes = await app.request('/admin/providers', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'disabled-prov',
        displayName: 'Disabled Provider',
        type: 'openai',
        baseUrl: 'https://disabled.example.com/v1',
        isActive: false,
      }),
    });
    expect(dynProvRes.status).toBe(201);
    const dynCredRes = await app.request('/admin/credentials', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        providerId: 'disabled-prov',
        label: 'k1',
        apiKey: 'sk-disabled-key-123456',
        isActive: true,
      }),
    });
    expect(dynCredRes.status).toBe(201);
    const dynCred = (await dynCredRes.json()) as { id: string; healthy: boolean; status: string };
    expect(dynCred.healthy).toBe(false);
    expect(dynCred.status).toBe('disabled');

    // Nit 2: DELETE DB-only provider cleans up orphaned provider_credentials rows
    const delProvRes = await app.request('/admin/providers/disabled-prov', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(delProvRes.status).toBe(200);
    const remainingCreds = conn.db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.providerId, 'disabled-prov'))
      .all();
    expect(remainingCreds).toHaveLength(0);

    // Nit 4: PATCH /admin/credentials/:id with isActive: true verifies decryption before UPDATE
    conn.db
      .insert(providerCredentials)
      .values({
        id: 'bad-cipher-cred',
        providerId: 'openai',
        label: 'bad-key',
        encryptedSecret: encryptSecret('sk-old-wrong-master-key-secret', WRONG_ENC_KEY),
        keyHint: 'sk-old...cret',
        isActive: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();
    const enableBadRes = await app.request('/admin/credentials/bad-cipher-cred', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isActive: true }),
    });
    expect(enableBadRes.status).toBe(500);
    expect((await enableBadRes.json()).error.code).toBe('credential_decrypt_failed');
    const stillInactive = conn.db
      .select({ isActive: providerCredentials.isActive })
      .from(providerCredentials)
      .where(eq(providerCredentials.id, 'bad-cipher-cred'))
      .get();
    expect(stillInactive?.isActive).toBe(0);

    // Nit 3a: TRUST_PROXY=false ignores spoofed X-Forwarded-For / X-Real-IP
    const loginAttempt1 = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '1.1.1.1' },
      body: JSON.stringify({ key: 'wrong' }),
    });
    expect(loginAttempt1.status).toBe(401);
    const loginAttempt2 = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': '2.2.2.2' },
      body: JSON.stringify({ key: 'wrong' }),
    });
    expect(loginAttempt2.status).toBe(401);
    // 3rd attempt with a brand new spoofed IP is still blocked under 'unknown'
    const loginAttempt3 = await app.request('/admin/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '3.3.3.3' },
      body: JSON.stringify({ key: 'wrong' }),
    });
    expect(loginAttempt3.status).toBe(429);

    // Nit 3b: LoginRateLimiter caps tracked IPs and prunes expired entries
    rateLimiter.recordFailure('ip-a');
    rateLimiter.recordFailure('ip-b');
    expect(rateLimiter.getTrackedIpCount()).toBe(2);
    rateLimiter.recordFailure('ip-c');
    expect(rateLimiter.getTrackedIpCount()).toBe(2);
    nowMs += 6 * 60 * 1000;
    rateLimiter.recordFailure('ip-d');
    expect(rateLimiter.getTrackedIpCount()).toBe(1);
  });
});
