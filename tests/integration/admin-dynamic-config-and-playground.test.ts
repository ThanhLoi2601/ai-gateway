import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { runCli } from '../../src/cli/index.js';
import { createDefaultGatewayConfig } from '../../src/config/schema.js';
import { seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import {
  ADMIN_PLAYGROUND_KEY_HASH,
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
} from '../../src/db/virtual-keys.js';
import * as cryptoModule from '../../src/security/crypto.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-dynamic-api-tests-32-chars';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function adminHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${ADMIN_KEY}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function makeOpenAICompletionJson(model: string, text: string): string {
  return JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion',
    created: 1735000000,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text, reasoning_content: 'thinking-step' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
  });
}

function makeOpenAISseBody(model: string, text: string): string {
  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl-sse-1',
      object: 'chat.completion.chunk',
      created: 1735000001,
      model,
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', reasoning_content: 'plan ' },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-sse-1',
      object: 'chat.completion.chunk',
      created: 1735000001,
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-sse-1',
      object: 'chat.completion.chunk',
      created: 1735000001,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-sse-1',
      object: 'chat.completion.chunk',
      created: 1735000001,
      model,
      choices: [],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const frame of raw.split('\n\n')) {
    const trimmed = frame.trim();
    if (!trimmed) {
      continue;
    }
    let eventName = 'message';
    let dataStr = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataStr += line.slice(5).trim();
      }
    }
    events.push({ event: eventName, data: dataStr ? JSON.parse(dataStr) : null });
  }
  return events;
}

describe('PR 5 dynamic Admin APIs, credential probing, logs pagination, and playground', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup(options?: {
    fetchImpl?: typeof fetch;
    credentialTestTimeoutMs?: number;
  }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-pr5-admin-'));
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

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config: {
        env: {
          PORT: 8787,
          HOST: '127.0.0.1',
          LOG_LEVEL: 'error',
          DATABASE_PATH: dbPath,
          CONFIG_PATH: path.join(dir, 'missing.yaml'),
          ADMIN_MASTER_KEY: ADMIN_KEY,
          ENCRYPTION_MASTER_KEY: ENC_KEY,
        },
        gateway: createDefaultGatewayConfig(),
      },
      logger,
      usageQueue,
      fetchImpl: options?.fetchImpl,
      credentialTestTimeoutMs: options?.credentialTestTimeoutMs,
    });

    return { app, conn, dbPath, usageQueue, logLines };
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

  it('returns all 10 required provider presets from GET /admin/presets', async () => {
    const { app } = setup();
    const res = await app.request('/admin/presets', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{
        id: string;
        type: string;
        baseUrl: string;
        supportsStreamIncludeUsage: boolean;
      }>;
    };
    expect(body.data.map((p) => p.id)).toEqual([
      'anthropic',
      'gemini',
      'openai',
      'opencode-zen',
      'opencode-go',
      'openrouter',
      'ollama-local',
      'external-bridge-openai',
      'external-bridge-anthropic',
      'host-cli-bridge',
    ]);
    const bridgePreset = body.data.find((p) => p.id === 'host-cli-bridge');
    expect(bridgePreset).toMatchObject({
      type: 'openai_compat',
      baseUrl: 'http://127.0.0.1:8790/v1',
      supportsStreamIncludeUsage: true,
    });
  });

  it('supports zero-YAML dynamic CRUD -> live /v1/chat/completions without restart, 409 alias guard, and zero-decrypt GET /credentials', async () => {
    const secretKey = 'custom-provider-very-secret-token-9988';
    const seenAuth: string[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get('authorization') ?? '');
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (String(url).endsWith('/chat/completions')) {
        return new Response(makeOpenAICompletionJson(body.model, 'Hot-reloaded OK'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'gpt-4.1-mini' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app, conn, dbPath, usageQueue, logLines } = setup({ fetchImpl: mockFetch });

    // 1. Create provider dynamically.
    const createProviderRes = await app.request('/admin/providers', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        id: 'dyn-openai',
        displayName: 'Dynamic OpenAI',
        type: 'openai',
        baseUrl: 'https://dyn.example.com/v1',
        supportsStreamIncludeUsage: true,
      }),
    });
    expect(createProviderRes.status).toBe(201);
    const createdProvider = (await createProviderRes.json()) as {
      id: string;
      source: string;
      isActive: boolean;
    };
    expect(createdProvider).toMatchObject({ id: 'dyn-openai', source: 'db', isActive: true });

    // /healthz reflects live hot-reloaded provider count.
    const healthJson = (await (await app.request('/healthz')).json()) as {
      providersLoaded: number;
    };
    expect(healthJson.providersLoaded).toBe(1);

    // 2. Store encrypted credential.
    const createCredRes = await app.request('/admin/credentials', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        providerId: 'dyn-openai',
        label: 'primary',
        apiKey: secretKey,
      }),
    });
    expect(createCredRes.status).toBe(201);
    const credBody = (await createCredRes.json()) as {
      id: string;
      keyHint: string;
      source: string;
      healthy: boolean;
    };
    expect(credBody.keyHint).toBe('custom...9988');
    expect(credBody.source).toBe('db');
    expect(credBody.healthy).toBe(true);
    expect(JSON.stringify(credBody)).not.toContain(secretKey);

    // GET /admin/credentials must NEVER call decryptSecret.
    const decryptSpy = vi.spyOn(cryptoModule, 'decryptSecret');
    const listCredsRes = await app.request('/admin/credentials?providerId=dyn-openai', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listCredsRes.status).toBe(200);
    const listCredsText = await listCredsRes.text();
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(listCredsText).not.toContain(secretKey);
    expect(listCredsText).not.toContain('encryptedSecret');
    expect(JSON.parse(listCredsText).data[0].keyHint).toBe('custom...9988');

    // 3. Reject alias pointing to unknown provider.
    const badAliasRes = await app.request('/admin/aliases', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        alias: 'bad-alias',
        targets: [{ provider: 'missing-provider', model: 'gpt-4.1' }],
      }),
    });
    expect(badAliasRes.status).toBe(400);

    // 4. Create valid alias.
    const aliasRes = await app.request('/admin/aliases', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        alias: 'smart',
        description: 'primary dynamic alias',
        targets: [{ provider: 'dyn-openai', model: 'gpt-4.1' }],
      }),
    });
    expect(aliasRes.status).toBe(201);
    expect((await aliasRes.json()).source).toBe('db');

    // 5. Create virtual key and call /v1/chat/completions immediately (zero restart!).
    const vkRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ name: 'hot-client' }),
    });
    const vk = (await vkRes.json()) as { id: string; apiKey: string };

    const chatRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vk.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: 'hello live reload' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = (await chatRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(chatBody.choices[0]?.message.content).toBe('Hot-reloaded OK');
    expect(seenAuth).toEqual([`Bearer ${secretKey}`]);

    // 6. __admin_playground__ is hidden from GET /admin/virtual-keys & CLI key list, cannot be revoked, and rejected on /v1/*.
    const vkListBody = (await (
      await app.request('/admin/virtual-keys', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { data: Array<{ id: string }> };
    expect(vkListBody.data.map((k) => k.id)).toEqual([vk.id]);

    let cliOut = '';
    const cliCode = await runCli(['key', 'list', '--json', '--db', dbPath], {
      stdout: (t) => {
        cliOut += t;
      },
      stderr: () => {},
      env: {},
    });
    expect(cliCode).toBe(0);
    expect((JSON.parse(cliOut) as { data: Array<{ id: string }> }).data.map((k) => k.id)).toEqual([
      vk.id,
    ]);

    const revokePgRes = await app.request(
      `/admin/virtual-keys/${ADMIN_PLAYGROUND_VIRTUAL_KEY_ID}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      },
    );
    expect(revokePgRes.status).toBe(404);

    const authPgRes = await app.request('/v1/models', {
      headers: { Authorization: `Bearer ${ADMIN_PLAYGROUND_KEY_HASH}` },
    });
    expect(authPgRes.status).toBe(401);

    // 7. DELETE /admin/providers/:id returns 409 Conflict with dependentAliases unless ?force=true.
    const conflictRes = await app.request('/admin/providers/dyn-openai', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { dependentAliases: string[] };
    expect(conflictBody.dependentAliases).toEqual(['smart']);

    const forceRes = await app.request('/admin/providers/dyn-openai?force=true', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(forceRes.status).toBe(200);
    expect(await forceRes.json()).toEqual({
      id: 'dyn-openai',
      deleted: true,
      restoredFromYaml: false,
    });

    usageQueue.flushNow();
    const apiLogs = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vk.id)).all();
    expect(apiLogs[0]?.source).toBe('api');

    const logsText = logLines.join('\n');
    expect(logsText).not.toContain(secretKey);
    expect(logsText).not.toContain(ADMIN_KEY);
    expect(logsText).not.toContain(vk.apiKey);
  });

  it('probes credentials across anthropic/gemini/openai with 200, 401, timeout, and secret redaction', async () => {
    const customSecret = 'my-super-rare-provider-token-ZXCVB12345';
    let mode: 'ok' | 'err401' | 'timeout' = 'ok';

    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (mode === 'timeout') {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      if (mode === 'err401') {
        return new Response(
          JSON.stringify({
            error: { message: `Invalid credential supplied: ${customSecret}` },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const headers = new Headers(init?.headers);
      if (String(url).includes('/v1beta/models')) {
        expect(headers.get('x-goog-api-key')).toBe(customSecret);
        return new Response(JSON.stringify({ models: [{ name: 'g1' }, { name: 'g2' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (String(url).includes('/v1/models') && headers.get('x-api-key')) {
        expect(headers.get('x-api-key')).toBe(customSecret);
        expect(headers.get('anthropic-version')).toBe('2023-06-01');
        return new Response(JSON.stringify({ data: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      expect(headers.get('authorization')).toBe(`Bearer ${customSecret}`);
      return new Response(JSON.stringify({ data: [{ id: 'o1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app } = setup({ fetchImpl: mockFetch, credentialTestTimeoutMs: 50 });

    const createAndGetCredId = async (id: string, type: string, baseUrl: string) => {
      await app.request('/admin/providers', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ id, displayName: id, type, baseUrl }),
      });
      const res = await app.request('/admin/credentials', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ providerId: id, label: 'k1', apiKey: customSecret }),
      });
      return ((await res.json()) as { id: string }).id;
    };

    const antId = await createAndGetCredId('ant-test', 'anthropic', 'https://api.anthropic.com');
    const gemId = await createAndGetCredId(
      'gem-test',
      'gemini',
      'https://generativelanguage.googleapis.com',
    );
    const oaiId = await createAndGetCredId('oai-test', 'openai', 'https://api.openai.com/v1');

    // 200 probes
    const antProbe = (await (
      await app.request(`/admin/credentials/${antId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { ok: boolean; statusCode: number; modelsCount: number; latencyMs: number };
    expect(antProbe).toMatchObject({ ok: true, statusCode: 200, modelsCount: 3 });

    const gemProbe = (await (
      await app.request(`/admin/credentials/${gemId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { ok: boolean; statusCode: number; modelsCount: number };
    expect(gemProbe).toMatchObject({ ok: true, statusCode: 200, modelsCount: 2 });

    const oaiProbe = (await (
      await app.request(`/admin/credentials/${oaiId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { ok: boolean; statusCode: number; modelsCount: number };
    expect(oaiProbe).toMatchObject({ ok: true, statusCode: 200, modelsCount: 1 });

    // 401 probe with secret echoed by upstream -> redacted!
    mode = 'err401';
    const err401Probe = (await (
      await app.request(`/admin/credentials/${oaiId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { ok: boolean; statusCode: number; message: string };
    expect(err401Probe.ok).toBe(false);
    expect(err401Probe.statusCode).toBe(401);
    expect(err401Probe.message).toContain('[REDACTED]');
    expect(err401Probe.message).not.toContain(customSecret);

    // Timeout probe -> 504
    mode = 'timeout';
    const timeoutProbe = (await (
      await app.request(`/admin/credentials/${oaiId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { ok: boolean; statusCode: number; message: string };
    expect(timeoutProbe.ok).toBe(false);
    expect(timeoutProbe.statusCode).toBe(504);
    expect(timeoutProbe.message).toContain('timed out');
  });

  it('supports POST /admin/playground/chat non-stream + SSE (delta, meta, error, done) and GET /admin/logs filtering & pagination', async () => {
    let streamErrorMode = false;
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; model: string };
      if (body.stream && streamErrorMode) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: 'chatcmpl-err',
                  object: 'chat.completion.chunk',
                  created: 1735000002,
                  model: body.model,
                  choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
                })}\n\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: error\ndata: {"error":{"message":"stream failed mid-way","code":"mid_error"}}\n\n',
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
      if (body.stream) {
        return new Response(makeOpenAISseBody(body.model, 'SSE Playground Reply'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(makeOpenAICompletionJson(body.model, 'JSON Playground Reply'), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app, conn, usageQueue } = setup({ fetchImpl: mockFetch });

    await app.request('/admin/providers', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        id: 'pg-openai',
        displayName: 'PG OpenAI',
        type: 'openai',
        baseUrl: 'https://pg.example.com/v1',
      }),
    });
    await app.request('/admin/credentials', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        providerId: 'pg-openai',
        label: 'k1',
        apiKey: 'sk-pg-secret-key-00012345',
      }),
    });
    await app.request('/admin/aliases', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        alias: 'pg-smart',
        targets: [{ provider: 'pg-openai', model: 'gpt-4.1' }],
      }),
    });

    // Non-stream playground chat
    const nsRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-smart',
        system: 'PRIVATE_PROMPT_SYSTEM_DO_NOT_LOG',
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT_USER_DO_NOT_LOG' }],
      }),
    });
    expect(nsRes.status).toBe(200);
    const nsBody = (await nsRes.json()) as {
      content: string;
      reasoning: string;
      meta: { provider: string; resolvedModel: string; costUsd: number };
    };
    expect(nsBody.content).toBe('JSON Playground Reply');
    expect(nsBody.reasoning).toBe('thinking-step');
    expect(nsBody.meta.provider).toBe('pg-openai');
    expect(nsBody.meta.resolvedModel).toBe('gpt-4.1');
    expect(nsBody.meta.costUsd).toBeGreaterThan(0);

    // Streaming playground chat (success)
    const sseRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-smart',
        stream: true,
        messages: [{ role: 'user', content: 'stream test' }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseEvents = parseSseEvents(await sseRes.text());
    expect(sseEvents.some((e) => e.event === 'delta')).toBe(true);
    expect(sseEvents.some((e) => e.event === 'meta')).toBe(true);
    expect(sseEvents.some((e) => e.event === 'done')).toBe(true);
    const metaEvent = sseEvents.find((e) => e.event === 'meta')?.data as {
      provider: string;
      resolvedModel: string;
      costUsd: number;
    };
    expect(metaEvent.provider).toBe('pg-openai');
    expect(metaEvent.resolvedModel).toBe('gpt-4.1');
    expect(metaEvent.costUsd).toBeGreaterThan(0);

    // Streaming playground chat (mid-stream error)
    streamErrorMode = true;
    const sseErrRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-smart',
        stream: true,
        messages: [{ role: 'user', content: 'error test' }],
      }),
    });
    expect(sseErrRes.status).toBe(200);
    const sseErrEvents = parseSseEvents(await sseErrRes.text());
    expect(sseErrEvents.some((e) => e.event === 'delta')).toBe(true);
    expect(sseErrEvents.some((e) => e.event === 'error')).toBe(true);
    expect(sseErrEvents.some((e) => e.event === 'done')).toBe(false);

    // Flush playground logs & seed one API log for filter testing.
    usageQueue.flushNow();

    const apiKeyRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ name: 'filter-key' }),
    });
    const apiKey = (await apiKeyRes.json()) as { id: string };
    const tsBase = Date.now() - 10_000;
    conn.db
      .insert(usageLogs)
      .values({
        id: 'api-log-1',
        requestId: 'req-api-1',
        virtualKeyId: apiKey.id,
        requestedModel: 'fast',
        resolvedProvider: 'other-provider',
        resolvedModel: 'gpt-4.1-mini',
        isStream: 0,
        statusCode: 200,
        fallbackCount: 0,
        latencyMs: 50,
        inputTokens: 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.001,
        source: 'api',
        createdAt: tsBase,
      })
      .run();

    // Verify GET /admin/logs clamping pageSize <= 100 and all filters.
    const clampedRes = (await (
      await app.request('/admin/logs?page=1&pageSize=500', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { items: Array<{ source: string }>; total: number; pageSize: number };
    expect(clampedRes.pageSize).toBe(100);
    expect(clampedRes.total).toBe(4);
    expect(JSON.stringify(clampedRes)).not.toContain('PRIVATE_PROMPT_');
    expect(JSON.stringify(clampedRes)).not.toContain('sk-pg-secret-key');

    const pgLogs = (await (
      await app.request(
        `/admin/logs?source=playground&virtualKeyId=${ADMIN_PLAYGROUND_VIRTUAL_KEY_ID}&provider=pg-openai&model=gpt-4.1&status=ok&page=1&pageSize=1`,
        { headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
      )
    ).json()) as {
      items: Array<{ virtualKeyId: string; source: string; statusCode: number }>;
      total: number;
      page: number;
      pageSize: number;
    };
    expect(pgLogs.total).toBe(2);
    expect(pgLogs.items).toHaveLength(1);
    expect(pgLogs.items[0]).toMatchObject({
      virtualKeyId: ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
      source: 'playground',
      statusCode: 200,
    });

    const errLogs = (await (
      await app.request('/admin/logs?source=playground&status=error', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { total: number; items: Array<{ statusCode: number }> };
    expect(errLogs.total).toBe(1);
    expect(errLogs.items[0]?.statusCode).toBe(502);

    const timeFiltered = (await (
      await app.request(`/admin/logs?from=${tsBase - 1000}&to=${tsBase + 1000}&source=api`, {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    ).json()) as { total: number; items: Array<{ id: string }> };
    expect(timeFiltered.total).toBe(1);
    expect(timeFiltered.items[0]?.id).toBe('api-log-1');
  });

  it('omits temperature in upstream request when playground omits it, and forwards explicit temperature when set', async () => {
    const upstreamBodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      upstreamBodies.push(body);
      const model = typeof body.model === 'string' ? body.model : 'gpt-4.1';
      if (body.stream === true) {
        return new Response(makeOpenAISseBody(model, 'stream ok'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(makeOpenAICompletionJson(model, 'non-stream ok'), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app } = setup({ fetchImpl: mockFetch });

    await app.request('/admin/providers', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        id: 'pg-temp-openai',
        displayName: 'PG Temp OpenAI',
        type: 'openai',
        baseUrl: 'https://pg-temp.example.com/v1',
      }),
    });
    await app.request('/admin/credentials', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        providerId: 'pg-temp-openai',
        label: 'k1',
        apiKey: 'sk-pg-temp-secret-00012345',
      }),
    });
    await app.request('/admin/aliases', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        alias: 'pg-temp-model',
        targets: [{ provider: 'pg-temp-openai', model: 'gpt-5' }],
      }),
    });

    // 1. Default (no temperature sent) -> non-stream upstream body must NOT contain temperature
    const defaultNsRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-temp-model',
        messages: [{ role: 'user', content: 'default temperature non-stream' }],
      }),
    });
    expect(defaultNsRes.status).toBe(200);

    // 2. Default (no temperature sent) -> stream upstream body must NOT contain temperature
    const defaultStreamRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-temp-model',
        stream: true,
        messages: [{ role: 'user', content: 'default temperature stream' }],
      }),
    });
    expect(defaultStreamRes.status).toBe(200);
    await defaultStreamRes.text();

    // 3. Explicit temperature >= 1 -> forwarded verbatim to upstream
    const explicitRes = await app.request('/admin/playground/chat', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        model: 'pg-temp-model',
        temperature: 1.3,
        messages: [{ role: 'user', content: 'explicit temperature' }],
      }),
    });
    expect(explicitRes.status).toBe(200);

    expect(upstreamBodies).toHaveLength(3);
    expect('temperature' in (upstreamBodies[0] ?? {})).toBe(false);
    expect('temperature' in (upstreamBodies[1] ?? {})).toBe(false);
    expect(upstreamBodies[2]?.temperature).toBe(1.3);
  });
});
