import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { BudgetGuard } from '../../src/core/budget-guard.js';
import { SlidingWindowRateLimiter } from '../../src/core/rate-limiter.js';
import { GatewayRuntime } from '../../src/core/runtime.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { resolveMigrationsFolder, runMigrations } from '../../src/db/migrate.js';
import { LogRetentionService } from '../../src/db/retention.js';
import { modelPricing, usageLogs, virtualKeys } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-v15-integration-tests-32+';

describe('v1.5 Backend Integration: Migrations, RPM/Budget Guards, Trace/Privacy, Retention, Dynamic Pricing', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];
  const limiters: SlidingWindowRateLimiter[] = [];
  const retentions: LogRetentionService[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (retentions.length > 0) {
      retentions.pop()?.stop();
    }
    while (limiters.length > 0) {
      limiters.pop()?.stop();
    }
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

  function setupGateway(options: {
    fetchImpl: typeof fetch;
    now?: () => number;
    envRetentionDays?: number;
    yamlRetentionDays?: number;
    batchPauseMs?: number;
  }) {
    const dir = createTempDir('ai-gateway-v15-int-');
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);

    const logger = createLogger('error', () => {});
    const now = options.now ?? (() => Date.now());
    const usageQueue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      logger,
      batchSize: 50,
      flushIntervalMs: 60_000,
    });
    queues.push(usageQueue);

    const vkeyRateLimiter = new SlidingWindowRateLimiter({
      now,
      enableCleanupTimer: false,
    });
    limiters.push(vkeyRateLimiter);

    const budgetGuard = new BudgetGuard({
      db: conn.db,
      usageQueue,
      now,
    });

    const logRetention = new LogRetentionService({
      db: conn.db,
      sqlite: conn.sqlite,
      envRetentionDays: options.envRetentionDays,
      yamlRetentionDays: options.yamlRetentionDays,
      logger,
      now,
      batchPauseMs: options.batchPauseMs ?? 0,
      onPruned: () => {
        budgetGuard.invalidateAll();
      },
    });
    retentions.push(logRetention);

    const config: AppConfig = {
      env: {
        PORT: 8787,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'error',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: path.join(dir, 'missing.yaml'),
        ADMIN_MASTER_KEY: ADMIN_KEY,
        LOG_RETENTION_DAYS: options.envRetentionDays,
      },
      gateway: {
        server: {
          requestTimeoutMs: 5000,
          connectTimeoutMs: 2000,
          defaultMaxTokens: 1024,
        },
        resilience: {
          rateLimitCooldownMs: 60_000,
          maxCooldownMs: 300_000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30_000,
        },
        ...(options.yamlRetentionDays !== undefined
          ? { logs: { retentionDays: options.yamlRetentionDays } }
          : {}),
        providers: {
          openai: {
            type: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            supportsStreamIncludeUsage: true,
            keys: [
              { label: 'oai-k1', apiKey: 'sk-openai-key-1-secret-sentinel' },
              { label: 'oai-k2', apiKey: 'sk-openai-key-2-secret-sentinel' },
            ],
          },
          anthropic: {
            type: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            keys: [{ label: 'ant-k1', apiKey: 'sk-ant-key-1-secret-sentinel' }],
          },
        },
        aliases: {
          smart: {
            targets: [
              { provider: 'openai', model: 'gpt-4.1' },
              { provider: 'anthropic', model: 'claude-sonnet-4-5' },
            ],
          },
          claude: {
            targets: [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }],
          },
        },
        allowDirectProviderPrefix: true,
      },
    };

    const runtime = new GatewayRuntime({
      db: conn.db,
      yamlBaseline: config.gateway,
      logger,
      now,
    });

    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config,
      logger,
      runtime,
      usageQueue,
      vkeyRateLimiter,
      budgetGuard,
      logRetention,
      fetchImpl: options.fetchImpl,
      webDistDir: path.join(dir, 'no-web-dist'),
      now,
    });

    return { app, conn, runtime, usageQueue, vkeyRateLimiter, budgetGuard, logRetention };
  }

  it('upgrades a v1.4 DB to v1.5 idempotently without losing virtual_keys, usage_logs, or model_pricing rows', () => {
    const dir = createTempDir('ai-gateway-v14-to-v15-');
    const v14Folder = path.join(dir, 'v14-drizzle');
    const v14MetaFolder = path.join(v14Folder, 'meta');
    const fullMigrationsFolder = resolveMigrationsFolder();

    mkdirSync(v14MetaFolder, { recursive: true });
    const journal = JSON.parse(
      readFileSync(path.join(fullMigrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as {
      version: string;
      dialect: string;
      entries: Array<{ idx: number; tag: string }>;
    };
    const v14Entries = journal.entries.filter((entry) => entry.idx <= 3);
    for (const entry of v14Entries) {
      copyFileSync(
        path.join(fullMigrationsFolder, `${entry.tag}.sql`),
        path.join(v14Folder, `${entry.tag}.sql`),
      );
    }
    writeFileSync(
      path.join(v14MetaFolder, '_journal.json'),
      JSON.stringify({ ...journal, entries: v14Entries }, null, 2),
      'utf8',
    );

    const conn = createDatabase(path.join(dir, 'v14.sqlite'));
    openConns.push(conn);
    migrate(conn.db, { migrationsFolder: v14Folder });

    const now = 1_736_000_000_000;
    conn.sqlite
      .prepare(
        'INSERT INTO virtual_keys (id, name, key_prefix, key_hash, rate_limit_rpm, monthly_budget_usd, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('vk-v14', 'v14-client', 'vkey_v140000', 'hash-v14-0001', 30, 12.5, 1, now);
    conn.sqlite
      .prepare(
        'INSERT INTO usage_logs (id, request_id, virtual_key_id, requested_model, resolved_provider, resolved_model, is_stream, status_code, fallback_count, latency_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'ul-v14',
        'req-v14',
        'vk-v14',
        'smart',
        'openai',
        'gpt-4.1',
        0,
        200,
        0,
        45,
        100,
        50,
        0,
        0,
        0.005,
        'api',
        now,
      );
    conn.sqlite
      .prepare(
        'INSERT INTO model_pricing (id, provider_type, model_pattern, input_per_1m_usd, output_per_1m_usd, cache_read_per_1m_usd, cache_write_per_1m_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('mp-v14', 'openai', 'gpt-custom-v14', 4.5, 9.5, 0.5, 0, now);

    // Upgrade to v1.5 twice (idempotent)
    runMigrations(conn.db);
    runMigrations(conn.db);

    const vk = conn.db.select().from(virtualKeys).where(eq(virtualKeys.id, 'vk-v14')).get();
    expect(vk).toMatchObject({
      id: 'vk-v14',
      rpmLimit: 30,
      maxUsdPerDay: null,
      maxUsdPerMonth: 12.5,
    });

    const log = conn.db.select().from(usageLogs).where(eq(usageLogs.id, 'ul-v14')).get();
    expect(log).toMatchObject({
      id: 'ul-v14',
      traceJson: null,
    });

    const pricing = conn.db.select().from(modelPricing).where(eq(modelPricing.id, 'mp-v14')).get();
    expect(pricing).toMatchObject({
      id: 'mp-v14',
      providerPattern: 'openai',
      modelPattern: 'gpt-custom-v14',
      inputPer1m: 4.5,
      outputPer1m: 9.5,
      isActive: 1,
    });
  });

  it('enforces RPM sliding window & UTC daily/monthly budget guards across OpenAI and Anthropic routes with PATCH Unlimited reset', async () => {
    let nowMs = Date.UTC(2026, 5, 15, 23, 50, 0);
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/v1/messages/count_tokens')) {
        return new Response(JSON.stringify({ input_tokens: 42 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/messages')) {
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 100_000, output_tokens: 50_000 }, // $0.30 + $0.75 = $1.05
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          created: 1734000100,
          model: 'gpt-4.1',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100_000, completion_tokens: 50_000, total_tokens: 150_000 }, // $0.20 + $0.40 = $0.60
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn, runtime, usageQueue } = setupGateway({
      fetchImpl: fetchMock,
      now: () => nowMs,
    });

    // 1. Create key with rpmLimit = 2 via Admin API
    const createRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'guarded-key',
        rpmLimit: 2,
        maxUsdPerDay: 1.0,
        maxUsdPerMonth: 2.0,
      }),
    });
    expect(createRes.status).toBe(201);
    const key = (await createRes.json()) as { id: string; apiKey: string };

    // Request 1 (OpenAI) succeeds -> costs $0.60
    const oai1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(oai1.status).toBe(200);
    expect(oai1.headers.get('X-RateLimit-Limit-Requests')).toBe('2');
    expect(oai1.headers.get('X-RateLimit-Remaining-Requests')).toBe('1');

    // Request 2 (Anthropic count_tokens) consumes 2nd RPM slot
    const ct = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'x-api-key': key.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'count' }] }),
    });
    expect(ct.status).toBe(200);
    expect(ct.headers.get('X-RateLimit-Remaining-Requests')).toBe('0');

    // Request 3 (OpenAI) blocked by RPM 429 (before upstream!)
    const rpmBlockedOai = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'blocked' }] }),
    });
    expect(rpmBlockedOai.status).toBe(429);
    expect(Number(rpmBlockedOai.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(rpmBlockedOai.headers.get('X-RateLimit-Remaining-Requests')).toBe('0');
    const rpmOaiBody = (await rpmBlockedOai.json()) as {
      error: { type: string; code: string };
    };
    expect(rpmOaiBody.error.type).toBe('rate_limit_error');
    expect(rpmOaiBody.error.code).toBe('rate_limit_exceeded');

    // Request 4 (Anthropic) blocked by RPM 429 with Anthropic envelope
    const rpmBlockedAnt = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'blocked' }],
      }),
    });
    expect(rpmBlockedAnt.status).toBe(429);
    const rpmAntBody = (await rpmBlockedAnt.json()) as {
      type: string;
      error: { type: string };
    };
    expect(rpmAntBody.type).toBe('error');
    expect(rpmAntBody.error.type).toBe('rate_limit_error');

    // Verify KeyPool has zero cooldowns from RPM rejections
    const statusBefore = runtime.getSnapshot().keyPool.getProvidersStatus();
    for (const p of statusBefore) {
      for (const k of p.keys) {
        expect(k.status).toBe('healthy');
      }
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Advance 61s so RPM window re-opens; send Anthropic message ($1.05 -> total $1.65 >= $1.00 daily!)
    nowMs += 61_000;
    const ant2 = await app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'spend' }],
      }),
    });
    expect(ant2.status).toBe(200);

    // Without flushing UsageQueue, next request is IMMEDIATELY blocked by daily budget!
    const dailyBlockedOai = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'over-day' }] }),
    });
    expect(dailyBlockedOai.status).toBe(429);
    expect(dailyBlockedOai.headers.get('X-Gateway-Budget-Exceeded')).toBe('daily');
    const dailyBody = (await dailyBlockedOai.json()) as {
      error: { type: string; code: string; message: string };
    };
    expect(dailyBody.error.type).toBe('insufficient_quota');
    expect(dailyBody.error.code).toBe('budget_exceeded');
    expect(dailyBody.error.message).toContain('daily USD budget exceeded');

    // GET /admin/virtual-keys includes usage summary
    const listRes = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: Array<{
        id: string;
        usage: { spentTodayUsd: number; spentMonthUsd: number; currentRpm: number };
      }>;
    };
    expect(listJson.data[0]?.usage.spentTodayUsd).toBeCloseTo(1.65, 2);
    expect(listJson.data[0]?.usage.spentMonthUsd).toBeCloseTo(1.65, 2);
    // Sliding window at +61s: prevCount(2) * (59/60) + currCount(1) = 2.966 -> ceil = 3
    expect(listJson.data[0]?.usage.currentRpm).toBe(3);

    // PATCH /admin/virtual-keys/:id with null clears limits to Unlimited immediately!
    const patchRes = await app.request(`/admin/virtual-keys/${key.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        rpmLimit: null,
        maxUsdPerDay: null,
        maxUsdPerMonth: null,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      rpmLimit: number | null;
      maxUsdPerDay: number | null;
      maxUsdPerMonth: number | null;
    };
    expect(patched.rpmLimit).toBeNull();
    expect(patched.maxUsdPerDay).toBeNull();
    expect(patched.maxUsdPerMonth).toBeNull();

    // Immediately allowed after setting Unlimited
    const allowedAfterPatch = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'unlimited' }] }),
    });
    expect(allowedAfterPatch.status).toBe(200);

    // Verify guard rejections were logged to usage_logs with cost_usd = 0
    usageQueue.flushNow();
    const guardLogs = conn.db
      .select()
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, key.id))
      .all()
      .filter((row) => row.statusCode === 429);
    expect(guardLogs.length).toBeGreaterThanOrEqual(3);
    for (const row of guardLogs) {
      expect(row.costUsd).toBe(0);
      expect(['rate_limit_exceeded', 'budget_exceeded']).toContain(row.errorCode);
    }
  });

  it('records multi-attempt fallback trace_json readable via GET /admin/logs/:id with zero prompt/completion/args/secret leakage', async () => {
    const PROMPT_SENTINEL = 'SUPER_SECRET_PROMPT_SENTINEL_12345';
    const COMPLETION_SENTINEL = 'SUPER_SECRET_COMPLETION_SENTINEL_67890';
    const TOOL_ARGS_SENTINEL = 'SUPER_SECRET_TOOL_ARG_SENTINEL_55555';
    let callCount = 0;

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      callCount += 1;
      const url = String(input);
      if (url.includes('api.openai.com') && callCount === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        });
      }
      if (url.includes('api.openai.com') && callCount === 2) {
        return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Fallback to Anthropic succeeds with tool_use + text
      return new Response(
        JSON.stringify({
          id: 'msg_fallback_ok',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: COMPLETION_SENTINEL },
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'fetch_metrics',
              input: { query: TOOL_ARGS_SENTINEL },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 50, output_tokens: 25 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn, usageQueue } = setupGateway({ fetchImpl: fetchMock });
    const vkey = createVirtualKey(conn.db, { name: 'trace-audit-key' });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vkey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'smart',
        messages: [{ role: 'user', content: PROMPT_SENTINEL }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'fetch_metrics',
              description: PROMPT_SENTINEL,
              parameters: { type: 'object', properties: { query: { type: 'string' } } },
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    usageQueue.flushNow();

    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows).toHaveLength(1);
    const logRow = rows[0];
    if (!logRow) {
      throw new Error('Expected usage log row');
    }

    // Privacy audit on raw trace_json
    const rawTrace = logRow.traceJson ?? '';
    expect(rawTrace.length).toBeGreaterThan(0);
    for (const forbidden of [
      PROMPT_SENTINEL,
      COMPLETION_SENTINEL,
      TOOL_ARGS_SENTINEL,
      vkey.apiKey,
      'sk-openai-key-1-secret-sentinel',
      'sk-openai-key-2-secret-sentinel',
      'sk-ant-key-1-secret-sentinel',
    ]) {
      expect(rawTrace).not.toContain(forbidden);
    }

    // Verify GET /admin/logs/:id
    const detailRes = await app.request(`/admin/logs/${logRow.id}`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      id: string;
      virtualKeyName: string | null;
      trace: {
        endpoint: string;
        requestedAlias?: string;
        toolNames?: string[];
        attempts: Array<{ provider: string; statusCode: number | null; outcome: string }>;
      } | null;
    };
    expect(detail.virtualKeyName).toBe('trace-audit-key');
    expect(detail.trace?.endpoint).toBe('/v1/chat/completions');
    expect(detail.trace?.requestedAlias).toBe('smart');
    expect(detail.trace?.toolNames).toEqual(['fetch_metrics']);
    expect(detail.trace?.attempts.length).toBe(3);
    expect(detail.trace?.attempts[0]).toMatchObject({
      provider: 'openai',
      statusCode: 429,
      outcome: 'rotated_key',
    });
    expect(detail.trace?.attempts[1]).toMatchObject({
      provider: 'openai',
      statusCode: 503,
      outcome: 'fallback_next',
    });
    expect(detail.trace?.attempts[2]).toMatchObject({
      provider: 'anthropic',
      statusCode: 200,
      outcome: 'success',
    });

    // Legacy log with trace_json = NULL returns trace: null cleanly
    conn.db
      .insert(usageLogs)
      .values({
        id: 'legacy-null-trace',
        requestId: 'req-legacy-null',
        virtualKeyId: vkey.id,
        requestedModel: 'smart',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4.1',
        isStream: 0,
        statusCode: 200,
        latencyMs: 10,
        traceJson: null,
        createdAt: Date.now(),
      })
      .run();

    const legacyRes = await app.request('/admin/logs/legacy-null-trace', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(legacyRes.status).toBe(200);
    expect(((await legacyRes.json()) as { trace: unknown }).trace).toBeNull();

    // Missing log returns 404
    const missingRes = await app.request('/admin/logs/does-not-exist', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(missingRes.status).toBe(404);
  });

  it('prunes 2,500 old logs in batches of 1,000, supports dryRun, retentionDays=0, and 409 concurrency lock', async () => {
    const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0);
    const { app, conn, logRetention } = setupGateway({
      fetchImpl: vi.fn(),
      now: () => nowMs,
      batchPauseMs: 5,
    });

    const vkey = createVirtualKey(conn.db, { name: 'prune-key' });

    // Seed 2,500 old rows (40 days old) + 50 recent rows (1 day old)
    const oldTs = nowMs - 40 * 86_400_000;
    const recentTs = nowMs - 1 * 86_400_000;
    const insertStmt = conn.sqlite.prepare(
      `INSERT INTO usage_logs (id, request_id, virtual_key_id, requested_model, resolved_provider, resolved_model, is_stream, status_code, fallback_count, latency_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, source, created_at)
       VALUES (?, ?, ?, 'smart', 'openai', 'gpt-4.1', 0, 200, 0, 10, 10, 10, 0, 0, 0.001, 'api', ?)`,
    );
    const seedTx = conn.sqlite.transaction(() => {
      for (let i = 0; i < 2500; i += 1) {
        insertStmt.run(`old-${i}`, `req-old-${i}`, vkey.id, oldTs + i);
      }
      for (let i = 0; i < 50; i += 1) {
        insertStmt.run(`new-${i}`, `req-new-${i}`, vkey.id, recentTs + i);
      }
    });
    seedTx();

    // 1. Default retention status is 30 days from default
    const statusRes = await app.request('/admin/logs/retention', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ retentionDays: 30, source: 'default' });

    // 2. dryRun counts 2,500 without deleting
    const dryRes = await app.request('/admin/logs/prune', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    expect(await dryRes.json()).toMatchObject({ deletedCount: 2500, dryRun: true });
    expect(conn.db.select().from(usageLogs).all()).toHaveLength(2550);

    // 3. Concurrent prune check: start real prune and fire a second prune immediately -> 409
    const firstPrunePromise = logRetention.prune({ retentionDays: 30, dryRun: false });
    const concurrentRes = await app.request('/admin/logs/prune', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(concurrentRes.status).toBe(409);
    const concurrentBody = (await concurrentRes.json()) as { error: { code: string } };
    expect(concurrentBody.error.code).toBe('prune_in_progress');

    const pruneResult = await firstPrunePromise;
    expect(pruneResult.deletedCount).toBe(2500);
    expect(conn.db.select().from(usageLogs).all()).toHaveLength(50);

    // 4. PATCH retentionDays = 0 disables auto prune
    const disableRes = await app.request('/admin/logs/retention', {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ retentionDays: 0 }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toMatchObject({ retentionDays: 0, source: 'db' });

    const disabledPruneRes = await app.request('/admin/logs/prune', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(disabledPruneRes.status).toBe(200);
    expect(await disabledPruneRes.json()).toMatchObject({ deletedCount: 0, cutoffIso: null });
  });

  it('hot-reloads dynamic pricing via /admin/pricing CRUD without resetting existing KeyPool 429 cooldowns', async () => {
    let callIdx = 0;
    const fetchMock: typeof fetch = vi.fn(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        // Put oai-k1 into 429 cooldown!
        return new Response(JSON.stringify({ error: { message: 'rate limit k1' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
        });
      }
      return new Response(
        JSON.stringify({
          id: `chatcmpl_${callIdx}`,
          object: 'chat.completion',
          created: 1734000100,
          model: 'gpt-4.1',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { app, conn, runtime, usageQueue } = setupGateway({ fetchImpl: fetchMock });
    const vkey = createVirtualKey(conn.db, { name: 'pricing-hotreload-key' });

    // Request 1: oai-k1 gets 429 cooldown, oai-k2 succeeds at built-in rate ($2.00 / 1M input)
    const r1 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vkey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-4.1', messages: [{ role: 'user', content: '1' }] }),
    });
    expect(r1.status).toBe(200);

    const k1Before = runtime
      .getSnapshot()
      .keyPool.getProvidersStatus()
      .find((p) => p.providerId === 'openai')
      ?.keys.find((k) => k.label === 'oai-k1');
    expect(k1Before?.status).toBe('cooldown');

    // Create custom override via POST /admin/pricing ($100 / 1M input)
    const createPricingRes = await app.request('/admin/pricing', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        providerPattern: 'openai',
        modelPattern: 'gpt-4.1',
        inputPer1m: 100,
        outputPer1m: 200,
      }),
    });
    expect(createPricingRes.status).toBe(201);
    const createdRule = (await createPricingRes.json()) as { id: string; source: string };
    expect(createdRule.source).toBe('override');

    // Duplicate pattern returns 409
    const dupRes = await app.request('/admin/pricing', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        providerPattern: 'openai',
        modelPattern: 'gpt-4.1',
        inputPer1m: 50,
        outputPer1m: 50,
      }),
    });
    expect(dupRes.status).toBe(409);

    // Key 1 cooldown MUST still be preserved after pricing hot-reload!
    const k1AfterCreate = runtime
      .getSnapshot()
      .keyPool.getProvidersStatus()
      .find((p) => p.providerId === 'openai')
      ?.keys.find((k) => k.label === 'oai-k1');
    expect(k1AfterCreate?.status).toBe('cooldown');
    expect(k1AfterCreate?.cooldownUntil).toBe(k1Before?.cooldownUntil);

    // Request 2 uses new $100 / 1M price immediately
    const r2 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vkey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-4.1', messages: [{ role: 'user', content: '2' }] }),
    });
    expect(r2.status).toBe(200);

    // PATCH pricing to $50 / 1M -> Request 3 uses $50 / 1M
    const patchRes = await app.request(`/admin/pricing/${createdRule.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ inputPer1m: 50 }),
    });
    expect(patchRes.status).toBe(200);

    const r3 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vkey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-4.1', messages: [{ role: 'user', content: '3' }] }),
    });
    expect(r3.status).toBe(200);

    // DELETE override -> restores built-in $2.00 / 1M while still preserving oai-k1 cooldown!
    const delRes = await app.request(`/admin/pricing/${createdRule.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(delRes.status).toBe(200);

    const k1AfterDelete = runtime
      .getSnapshot()
      .keyPool.getProvidersStatus()
      .find((p) => p.providerId === 'openai')
      ?.keys.find((k) => k.label === 'oai-k1');
    expect(k1AfterDelete?.status).toBe('cooldown');

    const r4 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vkey.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-4.1', messages: [{ role: 'user', content: '4' }] }),
    });
    expect(r4.status).toBe(200);

    usageQueue.flushNow();
    const costs = conn.db
      .select({ costUsd: usageLogs.costUsd })
      .from(usageLogs)
      .where(eq(usageLogs.virtualKeyId, vkey.id))
      .all()
      .map((row) => row.costUsd);
    expect(costs).toEqual([2, 100, 50, 2]);
  });
});
