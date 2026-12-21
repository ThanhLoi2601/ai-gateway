import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs, virtualKeys } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { type GatewayServerHandle, startServer } from '../../src/index.js';
import { createLogger, redactLogEntry } from '../../src/security/redaction.js';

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
    url: `http://127.0.0.1:${addr.port}`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeOpenAICompletion(model: string, content: string, reasoning?: string): string {
  const message: Record<string, unknown> = { role: 'assistant', content };
  if (reasoning !== undefined) {
    message.reasoning_content = reasoning;
  }
  return JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion',
    created: 1734000100,
    model,
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  });
}

function makeOpenAISse(model: string, token: string, reasoning?: string): string {
  const chunks: string[] = [];
  if (reasoning !== undefined) {
    chunks.push(
      `data: ${JSON.stringify({
        id: `chatcmpl-sse-${model}`,
        object: 'chat.completion.chunk',
        created: 1734000101,
        model,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', reasoning_content: reasoning },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  chunks.push(
    `data: ${JSON.stringify({
      id: `chatcmpl-sse-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000101,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: token }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: `chatcmpl-sse-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000101,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: `chatcmpl-sse-${model}`,
      object: 'chat.completion.chunk',
      created: 1734000101,
      model,
      choices: [],
      usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
    })}\n\n`,
    'data: [DONE]\n\n',
  );
  return chunks.join('');
}

function makeAnthropicCompletion(text: string, thinking: string): string {
  return JSON.stringify({
    id: 'msg_hardening_200',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [
      { type: 'thinking', thinking, signature: 'sig_hardening_1' },
      { type: 'text', text },
    ],
    stop_reason: 'end_turn',
    usage: { input_tokens: 80, output_tokens: 40 },
  });
}

function makeGeminiCompletion(text: string, thinking: string): string {
  return JSON.stringify({
    responseId: 'gem_hardening_200',
    modelVersion: 'gemini-2.5-pro',
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: thinking, thought: true }, { text }],
        },
        finishReason: 'STOP',
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 35, thoughtsTokenCount: 10 },
  });
}

describe('security hardening, WAL concurrency, and graceful shutdown', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];
  const mockServers: MockServerHandle[] = [];
  const serverHandles: GatewayServerHandle[] = [];

  function createTempDbPath(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'gateway.sqlite');
  }

  afterEach(async () => {
    for (const handle of serverHandles.splice(0)) {
      await handle.shutdown('manual');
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

  it('audits log output across 200, 401, 429, 500, and unhandled 500 with zero secret or prompt leaks', async () => {
    const ADMIN_SENTINEL = 'admin-sentinel-master-key-do-not-leak-99999';
    const WRONG_ADMIN_SENTINEL = 'wrong-admin-sentinel-key-123456789012345';
    const INVALID_VKEY_SENTINEL = 'vkey_invalid_sentinel_secret_1234';
    const OPENAI_KEY_SENTINEL = 'sk-proj-OpenAISentinelSecretKey1234567890';
    const ANTHROPIC_KEY_SENTINEL = 'sk-ant-api03-AnthropicSentinelKey1234567890';
    const GEMINI_KEY_SENTINEL = 'AIzaSyGeminiSentinelSecretKey12345678901234';
    const PROMPT_SYSTEM_SENTINEL = 'PROMPT_SENTINEL_SYSTEM_ALPHA_7711';
    const PROMPT_USER_SENTINEL = 'PROMPT_SENTINEL_USER_BETA_8822';
    const COMPLETION_SENTINEL = 'COMPLETION_SENTINEL_GAMMA_9933';
    const REASONING_SENTINEL = 'REASONING_SENTINEL_DELTA_4455';

    let mode: 'ok' | 'err401' | 'err429' | 'err500' = 'ok';

    const openaiUpstream = await startMockUpstream((_req, res, body) => {
      if (mode === 'err429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '10' });
        res.end(
          JSON.stringify({
            error: {
              message: `Rate limit for Authorization: Bearer ${OPENAI_KEY_SENTINEL} ${PROMPT_USER_SENTINEL}`,
            },
          }),
        );
        return;
      }
      if (mode === 'err500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Server boom api_key=${OPENAI_KEY_SENTINEL}`,
            },
          }),
        );
        return;
      }
      const parsed = JSON.parse(body) as { stream?: boolean; model: string };
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(makeOpenAISse(parsed.model, COMPLETION_SENTINEL, REASONING_SENTINEL));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeOpenAICompletion(parsed.model, COMPLETION_SENTINEL, REASONING_SENTINEL));
    });

    const anthropicUpstream = await startMockUpstream((_req, res) => {
      if (mode === 'err401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'authentication_error',
              message: `Invalid x-api-key: ${ANTHROPIC_KEY_SENTINEL}`,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeAnthropicCompletion(COMPLETION_SENTINEL, REASONING_SENTINEL));
    });

    const geminiUpstream = await startMockUpstream((_req, res) => {
      if (mode === 'err401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 401,
              status: 'UNAUTHENTICATED',
              message: `Bad x-goog-api-key: ${GEMINI_KEY_SENTINEL}`,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeGeminiCompletion(COMPLETION_SENTINEL, REASONING_SENTINEL));
    });

    mockServers.push(openaiUpstream, anthropicUpstream, geminiUpstream);

    const dbPath = createTempDbPath('ai-gateway-redaction-audit-');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);
    seedDefaultPricing(conn.db);

    const logLines: string[] = [];
    const logger = createLogger('debug', (line) => logLines.push(line));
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
        LOG_LEVEL: 'debug',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: './config/gateway.example.yaml',
        ADMIN_MASTER_KEY: ADMIN_SENTINEL,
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
          openai: {
            type: 'openai',
            baseUrl: `${openaiUpstream.url}/v1`,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'oai-1', apiKey: OPENAI_KEY_SENTINEL }],
          },
          anthropic: {
            type: 'anthropic',
            baseUrl: anthropicUpstream.url,
            keys: [{ label: 'ant-1', apiKey: ANTHROPIC_KEY_SENTINEL }],
          },
          gemini: {
            type: 'gemini',
            baseUrl: geminiUpstream.url,
            keys: [{ label: 'gem-1', apiKey: GEMINI_KEY_SENTINEL }],
          },
        },
        aliases: {
          smart: {
            targets: [{ provider: 'openai', model: 'gpt-4.1' }],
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
    });

    // Admin create virtual key (201)
    const createKeyRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'redaction-audit', allowedModels: null }),
    });
    expect(createKeyRes.status).toBe(201);
    const createdKey = (await createKeyRes.json()) as { apiKey: string };
    const VKEY_SENTINEL = createdKey.apiKey;

    const promptMessages = [
      { role: 'system', content: PROMPT_SYSTEM_SENTINEL },
      { role: 'user', content: PROMPT_USER_SENTINEL },
    ];

    // 200: OpenAI non-stream & stream, Anthropic, Gemini, healthz, admin endpoints
    for (const model of [
      'openai/gpt-4.1',
      'anthropic/claude-sonnet-4-5',
      'gemini/gemini-2.5-pro',
    ]) {
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${VKEY_SENTINEL}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, messages: promptMessages }),
      });
      expect(res.status).toBe(200);
    }

    const sseRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VKEY_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'openai/gpt-4.1',
        stream: true,
        stream_options: { include_usage: true },
        messages: promptMessages,
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toContain(COMPLETION_SENTINEL);

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain(ADMIN_SENTINEL);
    expect(healthText).not.toContain(OPENAI_KEY_SENTINEL);
    expect(healthText).not.toContain(ANTHROPIC_KEY_SENTINEL);
    expect(healthText).not.toContain(GEMINI_KEY_SENTINEL);

    // 401: invalid virtual key & invalid admin key
    const badVkeyRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${INVALID_VKEY_SENTINEL}` },
    });
    expect(badVkeyRes.status).toBe(401);

    const badAdminRes = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${WRONG_ADMIN_SENTINEL}` },
    });
    expect(badAdminRes.status).toBe(401);

    // 401 upstream auth errors on Anthropic & Gemini (triggers provider_key_auth_failed + retry warn)
    mode = 'err401';
    const ant401Res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VKEY_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'anthropic/claude-sonnet-4-5', messages: promptMessages }),
    });
    expect(ant401Res.status).toBe(502);
    expect(await ant401Res.text()).not.toContain(ANTHROPIC_KEY_SENTINEL);

    const gem401Res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VKEY_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'gemini/gemini-2.5-pro', messages: promptMessages }),
    });
    expect(gem401Res.status).toBe(502);
    expect(await gem401Res.text()).not.toContain(GEMINI_KEY_SENTINEL);

    // 429 upstream error
    mode = 'err429';
    const err429Res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VKEY_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'smart', messages: promptMessages }),
    });
    expect(err429Res.status).toBe(429);
    expect(await err429Res.text()).not.toContain(OPENAI_KEY_SENTINEL);

    // 500 upstream error (fresh app so openai key is healthy)
    const err500App = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      usageQueue,
    });
    mode = 'err500';
    const err500Res = await err500App.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VKEY_SENTINEL}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'smart', messages: promptMessages }),
    });
    expect(err500Res.status).toBe(502);
    expect(await err500Res.text()).not.toContain(OPENAI_KEY_SENTINEL);

    // Admin list/usage/status check with zero secret leaks
    for (const adminPath of ['/admin/virtual-keys', '/admin/usage', '/admin/providers/status']) {
      const adminRes = await app.request(adminPath, {
        headers: { Authorization: `Bearer ${ADMIN_SENTINEL}` },
      });
      expect(adminRes.status).toBe(200);
      const bodyText = await adminRes.text();
      expect(bodyText).not.toContain(ADMIN_SENTINEL);
      expect(bodyText).not.toContain(VKEY_SENTINEL);
      expect(bodyText).not.toContain(OPENAI_KEY_SENTINEL);
      expect(bodyText).not.toContain(ANTHROPIC_KEY_SENTINEL);
      expect(bodyText).not.toContain(GEMINI_KEY_SENTINEL);
      expect(bodyText).not.toContain('keyHash');
    }

    // Unhandled 500 via app.onError (closing SQLite triggers real SqliteError)
    usageQueue.flushNow();
    conn.close();
    const unhandledRes = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${ADMIN_SENTINEL}` },
    });
    expect(unhandledRes.status).toBe(500);
    expect(await unhandledRes.text()).not.toContain(ADMIN_SENTINEL);

    // Also exercise direct logger error redaction with all sentinel formats & payload fields
    logger.error('synthetic_audit_error', {
      error: new Error(
        `fail Bearer ${ADMIN_SENTINEL} x-api-key: ${ANTHROPIC_KEY_SENTINEL} x-goog-api-key=${GEMINI_KEY_SENTINEL} ${VKEY_SENTINEL} ${OPENAI_KEY_SENTINEL}`,
      ),
      reasoning_content: REASONING_SENTINEL,
      tool_calls: [{ function: { name: 'secret_tool', arguments: PROMPT_USER_SENTINEL } }],
      parts: [{ text: COMPLETION_SENTINEL }],
      function_call: { name: 'f', args: PROMPT_SYSTEM_SENTINEL },
      function_response: { name: 'f', response: COMPLETION_SENTINEL },
    });

    const directRedacted = redactLogEntry({
      reasoning_content: REASONING_SENTINEL,
      arguments: PROMPT_USER_SENTINEL,
    });
    expect(directRedacted.reasoning_content).toBe('[REDACTED]');
    expect(directRedacted.arguments).toBe('[REDACTED]');

    // Verify info, warn, and error logs were actually produced
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.some((line) => line.includes('"level":"info"'))).toBe(true);
    expect(logLines.some((line) => line.includes('"level":"warn"'))).toBe(true);
    expect(logLines.some((line) => line.includes('"level":"error"'))).toBe(true);

    const combinedLogs = logLines.join('\n');
    const forbiddenSentinels = [
      ADMIN_SENTINEL,
      WRONG_ADMIN_SENTINEL,
      VKEY_SENTINEL,
      INVALID_VKEY_SENTINEL,
      OPENAI_KEY_SENTINEL,
      ANTHROPIC_KEY_SENTINEL,
      GEMINI_KEY_SENTINEL,
      PROMPT_SYSTEM_SENTINEL,
      PROMPT_USER_SENTINEL,
      COMPLETION_SENTINEL,
      REASONING_SENTINEL,
    ];
    for (const sentinel of forbiddenSentinels) {
      expect(combinedLogs).not.toContain(sentinel);
    }
  });

  it('handles 20 concurrent non-stream and SSE requests on SQLite WAL without SQLITE_BUSY', async () => {
    const upstream = await startMockUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as { stream?: boolean; model: string };
      const delayMs = 10 + Math.floor(Math.random() * 20);
      setTimeout(() => {
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(makeOpenAISse(parsed.model, 'Concurrent SSE OK'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(makeOpenAICompletion(parsed.model, 'Concurrent JSON OK'));
      }, delayMs);
    });
    mockServers.push(upstream);

    const dbPath = createTempDbPath('ai-gateway-wal-concurrency-');
    const logLines: string[] = [];
    const logger = createLogger('warn', (line) => logLines.push(line));
    const adminKey = 'admin-wal-concurrency-test-key-at-least-32';

    const config: AppConfig = {
      env: {
        PORT: 0,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'warn',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: './config/gateway.example.yaml',
        ADMIN_MASTER_KEY: adminKey,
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
          openai: {
            type: 'openai',
            baseUrl: `${upstream.url}/v1`,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'oai-conc', apiKey: 'sk-concurrency-test-secret' }],
          },
        },
        aliases: {
          smart: {
            targets: [{ provider: 'openai', model: 'gpt-4.1' }],
          },
        },
        allowDirectProviderPrefix: true,
      },
    };

    const handle = startServer({
      config,
      logger,
      usageQueueOptions: { batchSize: 5, flushIntervalMs: 25 },
    });
    serverHandles.push(handle);
    const { port } = await handle.ready;
    const baseUrl = `http://127.0.0.1:${port}`;

    expect(handle.dbConn.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(handle.dbConn.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);

    const vkey = createVirtualKey(handle.dbConn.db, { name: 'conc-client', allowedModels: null });

    const requestPromises = Array.from({ length: 20 }, async (_, index) => {
      const isStream = index % 2 === 1;
      const requestId = `conc-req-${index}`;
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${vkey.apiKey}`,
          'Content-Type': 'application/json',
          'X-Request-Id': requestId,
        },
        body: JSON.stringify({
          model: 'smart',
          stream: isStream,
          ...(isStream ? { stream_options: { include_usage: true } } : {}),
          messages: [{ role: 'user', content: `Request ${index}` }],
        }),
      });
      const text = await res.text();
      return { index, isStream, requestId, status: res.status, text };
    });

    // Interleave concurrent reads against SQLite while writes flush in batches of 5
    const readPromises = [
      fetch(`${baseUrl}/healthz`),
      fetch(`${baseUrl}/admin/usage`, {
        headers: { Authorization: `Bearer ${adminKey}` },
      }),
      fetch(`${baseUrl}/healthz`),
    ];

    const [results, reads] = await Promise.all([
      Promise.all(requestPromises),
      Promise.all(readPromises),
    ]);

    for (const readRes of reads) {
      expect(readRes.status).toBe(200);
    }

    expect(results).toHaveLength(20);
    for (const result of results) {
      expect(result.status).toBe(200);
      if (result.isStream) {
        expect(result.text).toContain('Concurrent SSE OK');
        expect(result.text).toContain('data: [DONE]');
      } else {
        expect(result.text).toContain('Concurrent JSON OK');
      }
    }

    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain('SQLITE_BUSY');
    expect(joinedLogs).not.toContain('usage_queue_flush_failed');

    handle.usageQueue.flushNow();
    expect(handle.usageQueue.getPendingCount()).toBe(0);

    const rows = handle.dbConn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, vkey.id))
      .all();
    expect(rows).toHaveLength(20);
    expect(rows.filter((r) => r.isStream === 0)).toHaveLength(10);
    expect(rows.filter((r) => r.isStream === 1)).toHaveLength(10);

    const recordedIds = new Set(rows.map((r) => r.requestId));
    for (let i = 0; i < 20; i += 1) {
      expect(recordedIds.has(`conc-req-${i}`)).toBe(true);
    }

    for (const row of rows) {
      expect(row.statusCode).toBe(200);
      expect(row.errorCode).toBeNull();
      expect(row.inputTokens).toBeGreaterThan(0);
      expect(row.outputTokens).toBeGreaterThan(0);
      expect(row.latencyMs).toBeGreaterThanOrEqual(0);
      expect(row.ttftMs).not.toBeNull();
      expect(row.ttftMs).toBeGreaterThanOrEqual(0);
      expect(row.costUsd).toBeGreaterThan(0);
    }

    const keyRow = handle.dbConn.db
      .select()
      .from(virtualKeys)
      .where(eq(virtualKeys.id, vkey.id))
      .get();
    expect(keyRow?.lastUsedAt).not.toBeNull();
  });

  it('drains pending UsageQueue records and completes in-flight SSE stream cleanly on SIGTERM', async () => {
    let releaseStreamGate!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStreamGate = resolve;
    });

    let slowChunk1Sent!: () => void;
    const slowChunk1Ready = new Promise<void>((resolve) => {
      slowChunk1Sent = resolve;
    });

    const upstream = await startMockUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as {
        stream?: boolean;
        model: string;
        messages: Array<{ content?: string }>;
      };
      const firstContent = parsed.messages[0]?.content ?? '';
      if (firstContent === 'slow-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-inflight',
            object: 'chat.completion.chunk',
            created: 1734000200,
            model: parsed.model,
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'InFlight-1 ' },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        slowChunk1Sent();
        void streamGate.then(() => {
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-inflight',
                object: 'chat.completion.chunk',
                created: 1734000200,
                model: parsed.model,
                choices: [{ index: 0, delta: { content: 'InFlight-2' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-inflight',
                object: 'chat.completion.chunk',
                created: 1734000200,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-inflight',
                object: 'chat.completion.chunk',
                created: 1734000200,
                model: parsed.model,
                choices: [],
                usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
              })}\n\n`,
            );
            res.end('data: [DONE]\n\n');
          }
        });
        return;
      }

      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(makeOpenAISse(parsed.model, 'Fast SSE'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeOpenAICompletion(parsed.model, 'Fast JSON'));
    });
    mockServers.push(upstream);

    const dbPath = createTempDbPath('ai-gateway-shutdown-drain-');
    const signalEmitter = new EventEmitter();
    const exitCodes: number[] = [];
    let exitResolve!: () => void;
    const exited = new Promise<void>((resolve) => {
      exitResolve = resolve;
    });

    const config: AppConfig = {
      env: {
        PORT: 0,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'error',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: './config/gateway.example.yaml',
        ADMIN_MASTER_KEY: 'admin-shutdown-drain-key-at-least-32-chars',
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
          openai: {
            type: 'openai',
            baseUrl: `${upstream.url}/v1`,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'oai-drain', apiKey: 'sk-shutdown-drain-secret' }],
          },
        },
        aliases: {
          smart: {
            targets: [{ provider: 'openai', model: 'gpt-4.1' }],
          },
        },
        allowDirectProviderPrefix: true,
      },
    };

    const handle = startServer({
      config,
      logger: createLogger('error', () => {}),
      usageQueueOptions: { batchSize: 50, flushIntervalMs: 60_000 },
      shutdownTimeoutMs: 5000,
      registerSignalHandlers: true,
      signalTarget: {
        once: (event, listener) => signalEmitter.once(event, listener),
        off: (event, listener) => signalEmitter.off(event, listener),
      },
      onExit: (code) => {
        exitCodes.push(code);
        exitResolve();
      },
    });
    serverHandles.push(handle);
    const { port } = await handle.ready;
    const baseUrl = `http://127.0.0.1:${port}`;
    const vkey = createVirtualKey(handle.dbConn.db, { name: 'drain-client', allowedModels: null });

    // Fire 3 completed requests (2 non-stream + 1 SSE stream) so 3 records remain buffered in RAM
    for (const req of [
      { id: 'drain-1', stream: false },
      { id: 'drain-2', stream: false },
      { id: 'drain-3', stream: true },
    ]) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${vkey.apiKey}`,
          'Content-Type': 'application/json',
          'X-Request-Id': req.id,
        },
        body: JSON.stringify({
          model: 'smart',
          stream: req.stream,
          ...(req.stream ? { stream_options: { include_usage: true } } : {}),
          messages: [{ role: 'user', content: req.id }],
        }),
      });
      expect(res.status).toBe(200);
      await res.text();
    }

    expect(handle.usageQueue.getPendingCount()).toBe(3);
    expect(handle.dbConn.db.select().from(usageLogs).all()).toHaveLength(0);

    // Start 4th in-flight SSE stream
    const inFlightRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
        'X-Request-Id': 'drain-4',
      },
      body: JSON.stringify({
        model: 'smart',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'slow-stream' }],
      }),
    });
    expect(inFlightRes.status).toBe(200);

    await slowChunk1Ready;
    const reader = inFlightRes.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let streamText = '';
    const firstChunk = await reader?.read();
    expect(firstChunk?.done).toBe(false);
    streamText += decoder.decode(firstChunk?.value, { stream: true });
    expect(streamText).toContain('InFlight-1');

    // Trigger real SIGTERM handler while the 4th stream is still in-flight
    signalEmitter.emit('SIGTERM');

    // Release upstream so the in-flight stream finishes cleanly
    releaseStreamGate();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      streamText += decoder.decode(value, { stream: true });
    }
    streamText += decoder.decode();
    expect(streamText).toContain('InFlight-2');
    expect(streamText).toContain('data: [DONE]');

    await exited;
    expect(exitCodes).toEqual([0]);
    expect(handle.usageQueue.getPendingCount()).toBe(0);
    expect(handle.server.listening).toBe(false);
    expect(handle.dbConn.sqlite.open).toBe(false);

    // Re-open SQLite file from disk and confirm zero lost records
    const verifyConn = createDatabase(dbPath);
    openConns.push(verifyConn);
    const persisted = verifyConn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, vkey.id))
      .all();
    expect(persisted).toHaveLength(4);
    expect(new Set(persisted.map((r) => r.requestId))).toEqual(
      new Set(['drain-1', 'drain-2', 'drain-3', 'drain-4']),
    );
    for (const row of persisted) {
      expect(row.statusCode).toBe(200);
      expect(row.inputTokens).toBeGreaterThan(0);
      expect(row.outputTokens).toBeGreaterThan(0);
      expect(row.latencyMs).toBeGreaterThanOrEqual(0);
      expect(row.ttftMs).not.toBeNull();
      expect(row.costUsd).toBeGreaterThan(0);
    }
  });
});
