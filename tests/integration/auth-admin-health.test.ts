import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { runCli } from '../../src/cli/index.js';
import type { AppConfig } from '../../src/config/schema.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { findVirtualKeyByHash } from '../../src/db/virtual-keys.js';
import {
  type GatewayVariables,
  createVirtualKeyAuthMiddleware,
  isModelAllowed,
} from '../../src/middleware/virtual-key-auth.js';
import { hashVirtualKey } from '../../src/security/hash.js';
import { createLogger } from '../../src/security/redaction.js';

const ADMIN_KEY = 'admin-master-key-for-testing-at-least-32-chars';

function createTestConfig(): AppConfig {
  return {
    env: {
      PORT: 8787,
      HOST: '127.0.0.1',
      LOG_LEVEL: 'error',
      DATABASE_PATH: ':memory:',
      CONFIG_PATH: './config/gateway.example.yaml',
      ADMIN_MASTER_KEY: ADMIN_KEY,
      ENCRYPTION_MASTER_KEY: undefined,
    },
    gateway: {
      server: {
        requestTimeoutMs: 120000,
        connectTimeoutMs: 15000,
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
          keys: [{ label: 'primary', apiKey: 'sk-test-secret-not-in-healthz' }],
        },
        anthropic: {
          type: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          keys: [{ label: 'primary', apiKey: 'sk-ant-secret-not-in-healthz' }],
        },
      },
      aliases: {},
      allowDirectProviderPrefix: true,
    },
  };
}

describe('healthz, admin API, virtual key auth middleware, and CLI', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function setupApp() {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-app-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    runMigrations(conn.db);

    const logLines: string[] = [];
    const logger = createLogger('info', (line) => logLines.push(line));
    const app = createApp({
      db: conn.db,
      sqlite: conn.sqlite,
      config: createTestConfig(),
      startedAtMs: Date.now() - 5000,
      logger,
    });

    return { app, conn, dbPath, logLines };
  }

  afterEach(() => {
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

  it('serves /healthz with DB check, zero secret leaks, and 503 when DB is closed', async () => {
    const { app, conn } = setupApp();

    const okRes = await app.request('/healthz');
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as Record<string, unknown>;
    expect(Object.keys(okBody).sort()).toEqual(['db', 'providersLoaded', 'status', 'uptimeSec']);
    expect(okBody.status).toBe('ok');
    expect(okBody.db).toBe('ok');
    expect(okBody.providersLoaded).toBe(2);
    expect(typeof okBody.uptimeSec).toBe('number');
    expect(JSON.stringify(okBody)).not.toContain('secret');
    expect(JSON.stringify(okBody)).not.toContain(ADMIN_KEY);

    conn.close();

    const failRes = await app.request('/healthz');
    expect(failRes.status).toBe(503);
    const failBody = (await failRes.json()) as Record<string, unknown>;
    expect(failBody.status).toBe('degraded');
    expect(failBody.db).toBe('error');
  });

  it('protects /admin/virtual-keys against missing, malformed, and wrong keys', async () => {
    const { app } = setupApp();

    const missing = await app.request('/admin/virtual-keys');
    expect(missing.status).toBe(401);

    const badScheme = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Basic ${ADMIN_KEY}` },
    });
    expect(badScheme.status).toBe(401);

    const wrongSameLength = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${'x'.repeat(ADMIN_KEY.length)}` },
    });
    expect(wrongSameLength.status).toBe(401);

    const wrongDifferentLength = await app.request('/admin/virtual-keys', {
      headers: { Authorization: 'Bearer short' },
    });
    expect(wrongDifferentLength.status).toBe(401);

    for (const protectedPath of ['/admin/usage', '/admin/providers/status']) {
      expect((await app.request(protectedPath)).status).toBe(401);
      expect(
        (
          await app.request(protectedPath, {
            headers: { Authorization: `Basic ${ADMIN_KEY}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.request(protectedPath, {
            headers: { Authorization: `Bearer ${'z'.repeat(ADMIN_KEY.length)}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.request(protectedPath, {
            headers: { Authorization: 'Bearer short' },
          })
        ).status,
      ).toBe(401);
    }
  });

  it('runs full admin create/list/revoke lifecycle without storing plaintext or exposing keyHash', async () => {
    const { app, conn, logLines } = setupApp();

    const badJsonRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);

    const invalidBodyRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: '   ' }),
    });
    expect(invalidBodyRes.status).toBe(400);

    const createRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'cursor-laptop',
        allowedModels: ['smart', 'fast'],
        rateLimitRpm: 60,
        monthlyBudgetUsd: 25,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      name: string;
      keyPrefix: string;
      apiKey: string;
      allowedModels: string[] | null;
      rateLimitRpm: number | null;
      monthlyBudgetUsd: number | null;
      createdAt: number;
    };

    expect(created.apiKey.startsWith('vkey_')).toBe(true);
    expect(created.keyPrefix).toBe(created.apiKey.slice(0, 12));
    expect(created).not.toHaveProperty('keyHash');

    const dbRow = findVirtualKeyByHash(conn.db, hashVirtualKey(created.apiKey));
    expect(dbRow).toBeDefined();
    expect(dbRow?.keyHash).toBe(hashVirtualKey(created.apiKey));
    expect(dbRow?.keyHash).not.toBe(created.apiKey);

    const listRes = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { data: Array<Record<string, unknown>> };
    expect(listBody.data).toHaveLength(1);
    expect(listBody.data[0]?.id).toBe(created.id);
    expect(listBody.data[0]?.isActive).toBe(true);
    expect(listBody.data[0]).not.toHaveProperty('keyHash');
    expect(listBody.data[0]).not.toHaveProperty('apiKey');

    const revokeMissingRes = await app.request('/admin/virtual-keys/non-existent-id', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(revokeMissingRes.status).toBe(404);

    const revokeRes = await app.request(`/admin/virtual-keys/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(revokeRes.status).toBe(200);
    const revokedBody = (await revokeRes.json()) as {
      id: string;
      isActive: boolean;
      revokedAt: number;
    };
    expect(revokedBody.id).toBe(created.id);
    expect(revokedBody.isActive).toBe(false);
    expect(typeof revokedBody.revokedAt).toBe('number');

    const afterRevokeList = await app.request('/admin/virtual-keys', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    const afterRevokeBody = (await afterRevokeList.json()) as {
      data: Array<{ isActive: boolean; revokedAt: number | null }>;
    };
    expect(afterRevokeBody.data[0]?.isActive).toBe(false);
    expect(afterRevokeBody.data[0]?.revokedAt).not.toBeNull();

    // Ensure logs never captured admin key or plaintext virtual key.
    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain(ADMIN_KEY);
    expect(joinedLogs).not.toContain(created.apiKey);
  });

  it('enforces virtual key auth middleware, allowedModels check, and immediate soft revoke', async () => {
    const { app, conn } = setupApp();

    const createRes = await app.request('/admin/virtual-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'opencode-main',
        allowedModels: ['smart'],
      }),
    });
    const created = (await createRes.json()) as { id: string; apiKey: string };

    const protectedApp = new Hono<{ Variables: GatewayVariables }>();
    protectedApp.use('/v1/*', createVirtualKeyAuthMiddleware(conn.db));
    protectedApp.get('/v1/check', (c) => {
      const vk = c.get('virtualKey');
      return c.json({
        id: vk?.id,
        name: vk?.name,
        allowSmart: vk ? isModelAllowed(vk, 'smart') : false,
        allowFast: vk ? isModelAllowed(vk, 'fast') : false,
      });
    });

    const missingRes = await protectedApp.request('/v1/check');
    expect(missingRes.status).toBe(401);

    const unknownRes = await protectedApp.request('/v1/check', {
      headers: { Authorization: 'Bearer vkey_unknownkey12345' },
    });
    expect(unknownRes.status).toBe(401);

    const activeRes = await protectedApp.request('/v1/check', {
      headers: { Authorization: `Bearer ${created.apiKey}` },
    });
    expect(activeRes.status).toBe(200);
    expect(await activeRes.json()).toEqual({
      id: created.id,
      name: 'opencode-main',
      allowSmart: true,
      allowFast: false,
    });

    // Null allowedModels allows everything.
    expect(
      isModelAllowed(
        {
          id: 'k2',
          name: 'all',
          keyPrefix: 'vkey_all0000',
          allowedModels: null,
          rateLimitRpm: null,
          monthlyBudgetUsd: null,
        },
        'any-model',
      ),
    ).toBe(true);

    // Revoke and verify immediate 401.
    const revokeRes = await app.request(`/admin/virtual-keys/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(revokeRes.status).toBe(200);

    const revokedRes = await protectedApp.request('/v1/check', {
      headers: { Authorization: `Bearer ${created.apiKey}` },
    });
    expect(revokedRes.status).toBe(401);
  });

  it('supports CLI key create/list/revoke, --help, and missing-ID error', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-cli-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'cli-test.sqlite');

    const run = async (args: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runCli(args, {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        env: {},
      });
      return { code, stdout, stderr };
    };

    const help = await run(['--', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('key create');

    const createdRun = await run([
      'key',
      'create',
      '--name',
      'n8n-prod',
      '--models',
      'smart,fast',
      '--json',
      '--db',
      dbPath,
    ]);
    expect(createdRun.code).toBe(0);
    const created = JSON.parse(createdRun.stdout) as {
      id: string;
      apiKey: string;
      allowedModels: string[];
    };
    expect(created.apiKey.startsWith('vkey_')).toBe(true);
    expect(created.allowedModels).toEqual(['smart', 'fast']);

    const listRun = await run(['key', 'list', '--json', '--db', dbPath]);
    expect(listRun.code).toBe(0);
    const listed = JSON.parse(listRun.stdout) as { data: Array<Record<string, unknown>> };
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]?.id).toBe(created.id);
    expect(listed.data[0]).not.toHaveProperty('keyHash');
    expect(listed.data[0]).not.toHaveProperty('apiKey');

    const missingRevoke = await run(['key', 'revoke', 'missing-id', '--db', dbPath]);
    expect(missingRevoke.code).toBe(1);
    expect(missingRevoke.stderr).toContain('not found');

    const emptyBudget = await run([
      'key',
      'create',
      '--name',
      'bad-budget-empty',
      '--budget',
      '',
      '--db',
      dbPath,
    ]);
    expect(emptyBudget.code).toBe(1);
    expect(emptyBudget.stderr).toContain('--budget');

    const whitespaceBudget = await run([
      'key',
      'create',
      '--name',
      'bad-budget-space',
      '--budget',
      '   ',
      '--db',
      dbPath,
    ]);
    expect(whitespaceBudget.code).toBe(1);
    expect(whitespaceBudget.stderr).toContain('--budget');

    const tooLongName = await run(['key', 'create', '--name', 'x'.repeat(129), '--db', dbPath]);
    expect(tooLongName.code).toBe(1);
    expect(tooLongName.stderr).toContain('128');

    const maxNameRun = await run([
      'key',
      'create',
      '--name',
      'y'.repeat(128),
      '--budget',
      '0',
      '--json',
      '--db',
      dbPath,
    ]);
    expect(maxNameRun.code).toBe(0);
    const maxNameCreated = JSON.parse(maxNameRun.stdout) as {
      name: string;
      monthlyBudgetUsd: number;
    };
    expect(maxNameCreated.name).toBe('y'.repeat(128));
    expect(maxNameCreated.monthlyBudgetUsd).toBe(0);

    const revokeRun = await run(['key', 'revoke', created.id, '--json', '--db', dbPath]);
    expect(revokeRun.code).toBe(0);
    const revoked = JSON.parse(revokeRun.stdout) as { status: string; id: string };
    expect(revoked.status).toBe('revoked');
    expect(revoked.id).toBe(created.id);
  });
});
