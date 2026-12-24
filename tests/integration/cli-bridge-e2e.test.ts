import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../../packages/cli-bridge/src/config/loader.js';
import { createBridgeLogger } from '../../packages/cli-bridge/src/core/types.js';
import { type BridgeServerHandle, startBridgeServer } from '../../packages/cli-bridge/src/index.js';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/schema.js';
import { KeyPool } from '../../src/core/key-pool.js';
import { PricingService, seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

const FAKE_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/cli-bridge/tests/fixtures/fake-cli.mjs',
);

const ADMIN_KEY = 'admin-master-key-for-cli-bridge-e2e-32+';
const BRIDGE_KEY = 'cli-bridge-e2e-secret-key-123456';

interface MockServerHandle {
  url: string;
  server: Server;
  close: () => Promise<void>;
}

async function startMockBackup(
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

describe('full ai-gateway + cli-bridge E2E integration', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];
  const mockServers: MockServerHandle[] = [];
  const bridgeHandles: BridgeServerHandle[] = [];

  async function bootBridge(extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
    const missing = path.join(tmpdir(), 'missing-cli-gateway-e2e-xyz');
    const bridgeConfig = loadBridgeConfig({
      env: {
        CLI_BRIDGE_HOST: '127.0.0.1',
        CLI_BRIDGE_PORT: '8790',
        CLI_BRIDGE_API_KEY: BRIDGE_KEY,
        CLI_BRIDGE_LOG_LEVEL: 'error',
        CLI_BRIDGE_MAX_CONCURRENCY: '1',
        CLI_BRIDGE_MAX_QUEUE_SIZE: '0',
        CLI_BRIDGE_AGY_BIN: FAKE_CLI_PATH,
        CLI_BRIDGE_CLAUDE_BIN: missing,
        CLI_BRIDGE_GEMINI_BIN: missing,
        CLI_BRIDGE_CODEX_BIN: missing,
        CLI_BRIDGE_OPENCODE_BIN: missing,
      },
    });
    bridgeConfig.server.port = 0;

    const tempRoot = mkdtempSync(path.join(tmpdir(), 'gw-cli-bridge-root-'));
    tempDirs.push(tempRoot);
    const handle = await startBridgeServer({
      config: bridgeConfig,
      baseEnv: { ...process.env, ...extraEnv },
      registerSignalHandlers: false,
      logger: createBridgeLogger('error', [], () => {}),
      tempRootDir: tempRoot,
    });
    bridgeHandles.push(handle);
    const info = await handle.ready;
    return `http://127.0.0.1:${info.port}/v1`;
  }

  async function setupGateway(bridgeUrl: string, backupUrl: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-cli-e2e-'));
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
        PORT: 0,
        HOST: '127.0.0.1',
        LOG_LEVEL: 'error',
        DATABASE_PATH: dbPath,
        CONFIG_PATH: './config/gateway.example.yaml',
        ADMIN_MASTER_KEY: ADMIN_KEY,
        ENCRYPTION_MASTER_KEY: undefined,
      },
      gateway: {
        server: {
          requestTimeoutMs: 15000,
          connectTimeoutMs: 10000,
          defaultMaxTokens: 4096,
        },
        resilience: {
          rateLimitCooldownMs: 30000,
          maxCooldownMs: 300000,
          consecutiveErrorsToTrip: 3,
          circuitOpenMs: 30000,
        },
        providers: {
          'host-cli-bridge': {
            type: 'openai_compat',
            baseUrl: bridgeUrl,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'bridge-local', apiKey: BRIDGE_KEY }],
          },
          backup: {
            type: 'openai_compat',
            baseUrl: backupUrl,
            supportsStreamIncludeUsage: true,
            keys: [{ label: 'backup-key-1', apiKey: 'sk-backup-e2e-secret' }],
          },
        },
        aliases: {
          'cli-primary': {
            targets: [
              { provider: 'host-cli-bridge', model: 'agy/gemini-2.5-pro' },
              { provider: 'backup', model: 'gpt-4.1-mini' },
            ],
          },
          'cli-missing-fallback': {
            targets: [
              { provider: 'host-cli-bridge', model: 'claude/sonnet' },
              { provider: 'backup', model: 'gpt-4.1-mini' },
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

    const vkey = createVirtualKey(conn.db, {
      name: 'cli-e2e-key',
      allowedModels: null,
    });

    return { app, conn, usageQueue, vkey };
  }

  afterEach(async () => {
    for (const h of bridgeHandles.splice(0)) {
      await h.shutdown('manual');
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
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('routes non-stream and SSE requests through cli-bridge, persists usage, and falls back on 503', async () => {
    let backupHits = 0;
    const backup = await startMockBackup((_req, res) => {
      backupHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup',
          object: 'chat.completion',
          created: 1734000010,
          model: 'gpt-4.1-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'from-backup' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
        }),
      );
    });
    mockServers.push(backup);

    const bridgeUrl = await bootBridge({ FAKE_CLI_MODE: 'agy-ndjson', FAKE_CLI_SPLIT_UTF8: '1' });
    const { app, conn, usageQueue, vkey } = await setupGateway(bridgeUrl, backup.url);

    // Non-stream via cli-bridge
    const nsRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'cli-primary',
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      }),
    });
    expect(nsRes.status).toBe(200);
    expect(nsRes.headers.get('X-Gateway-Provider')).toBe('host-cli-bridge');
    expect(nsRes.headers.get('X-Gateway-Fallback-Count')).toBe('0');
    const nsBody = (await nsRes.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(nsBody.choices[0]?.message.content).toBe('Xin chào từ agy!');
    expect(nsBody.usage.prompt_tokens).toBe(12);
    expect(nsBody.usage.completion_tokens).toBe(8);

    // Streaming SSE via cli-bridge
    const sRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'cli-primary',
        messages: [{ role: 'user', content: 'hello stream' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    expect(sRes.status).toBe(200);
    expect(sRes.headers.get('X-Gateway-Provider')).toBe('host-cli-bridge');
    const sseText = await sRes.text();
    expect(sseText).toContain('data: [DONE]');
    expect(sseText).toContain('Xin chào ');
    expect(sseText).toContain('từ agy!');

    // Missing driver (503 from cli-bridge) triggers automatic fallback to backup
    const fbRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vkey.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'cli-missing-fallback',
        messages: [{ role: 'user', content: 'need fallback' }],
      }),
    });
    expect(fbRes.status).toBe(200);
    expect(fbRes.headers.get('X-Gateway-Provider')).toBe('backup');
    expect(fbRes.headers.get('X-Gateway-Fallback-Count')).toBe('1');
    const fbBody = (await fbRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(fbBody.choices[0]?.message.content).toBe('from-backup');
    expect(backupHits).toBe(1);

    usageQueue.flushNow();
    const rows = conn.db.select().from(usageLogs).where(eq(usageLogs.virtualKeyId, vkey.id)).all();
    expect(rows.length).toBe(3);
    expect(rows.some((r) => r.resolvedProvider === 'host-cli-bridge' && r.inputTokens === 12)).toBe(
      true,
    );
    expect(rows.some((r) => r.resolvedProvider === 'backup' && r.fallbackCount === 1)).toBe(true);
  }, 15000);

  it('falls back to backup when cli-bridge returns 429 due to concurrency limit', async () => {
    const backup = await startMockBackup((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup-rl',
          object: 'chat.completion',
          created: 1734000010,
          model: 'gpt-4.1-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'backup-after-429' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
      );
    });
    mockServers.push(backup);

    const bridgeUrl = await bootBridge({ FAKE_CLI_MODE: 'slow', FAKE_CLI_DELAY_MS: '350' });
    const { app, vkey } = await setupGateway(bridgeUrl, backup.url);

    const [r1, r2] = await Promise.all([
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${vkey.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'cli-primary',
          messages: [{ role: 'user', content: 'first' }],
        }),
      }),
      app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${vkey.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'cli-primary',
          messages: [{ role: 'user', content: 'second' }],
        }),
      }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const providers = [
      r1.headers.get('X-Gateway-Provider'),
      r2.headers.get('X-Gateway-Provider'),
    ].sort();
    expect(providers).toEqual(['backup', 'host-cli-bridge']);

    const fallbackRes = r1.headers.get('X-Gateway-Provider') === 'backup' ? r1 : r2;
    expect(fallbackRes.headers.get('X-Gateway-Fallback-Count')).toBe('1');
  });
});
