import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadAppConfig,
  loadGatewayConfig,
  parseGatewayConfigYaml,
} from '../../src/config/loader.js';
import { createDefaultGatewayConfig } from '../../src/config/schema.js';
import { GatewayRuntime } from '../../src/core/runtime.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { modelAliases, providerCredentials, providers } from '../../src/db/schema.js';
import { encryptSecret, formatKeyHint } from '../../src/security/crypto.js';

const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const WRONG_ENC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const ADMIN_KEY = 'admin-master-key-runtime-tests-at-least-32-chars';

describe('zero-YAML boot, DB-over-YAML merge, atomic hot-reload & key hints', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function setupTempDb() {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-runtime-test-'));
    tempDirs.push(dir);
    const conn = createDatabase(path.join(dir, 'gateway.sqlite'));
    openConns.push(conn);
    runMigrations(conn.db);
    return { dir, conn };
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

  it('formats key_hint as **** when length < 14 and first6...last4 when length >= 14', () => {
    expect(formatKeyHint('')).toBe('****');
    expect(formatKeyHint('short-key')).toBe('****');
    expect(formatKeyHint('1234567890123')).toBe('****'); // 13 chars
    expect(formatKeyHint('12345678901234')).toBe('123456...1234'); // 14 chars
    expect(formatKeyHint('sk-ant-api03-abcdef9x2a')).toBe('sk-ant...9x2a');
  });

  it('boots cleanly with defaults when CONFIG_PATH is missing, empty, or comment-only', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-zero-yaml-'));
    tempDirs.push(dir);

    const missingPath = path.join(dir, 'does-not-exist.yaml');
    const defaults = createDefaultGatewayConfig();
    expect(loadGatewayConfig(missingPath, {})).toEqual(defaults);
    expect(defaults).toEqual({
      server: {
        requestTimeoutMs: 120000,
        connectTimeoutMs: 60000,
        defaultMaxTokens: 4096,
      },
      resilience: {
        rateLimitCooldownMs: 30000,
        maxCooldownMs: 300000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
      providers: {},
      aliases: {},
      allowDirectProviderPrefix: true,
    });

    const emptyPath = path.join(dir, 'empty.yaml');
    writeFileSync(emptyPath, '   \n\t\n', 'utf8');
    expect(loadGatewayConfig(emptyPath, {})).toEqual(defaults);

    const commentOnlyPath = path.join(dir, 'comments.yaml');
    writeFileSync(commentOnlyPath, '# just a comment\n# no config yet\n', 'utf8');
    expect(loadGatewayConfig(commentOnlyPath, {})).toEqual(defaults);

    const appConfig = loadAppConfig({
      ADMIN_MASTER_KEY: ADMIN_KEY,
      CONFIG_PATH: '',
      DATABASE_PATH: path.join(dir, 'unused.sqlite'),
    });
    expect(appConfig.env.CONFIG_PATH).toBe('./config/gateway.yaml');
  });

  it('fails fast on malformed YAML syntax or invalid Zod schema', () => {
    expect(() => parseGatewayConfigYaml('providers:\n  bad: [unterminated')).toThrow(ConfigError);
    expect(() =>
      parseGatewayConfigYaml(`
providers:
  openai:
    type: invalid_type
    baseUrl: https://api.openai.com/v1
    keys:
      - label: k1
        apiKey: secret
`),
    ).toThrow(ConfigError);
  });

  it('fails fast when active DB credentials exist and ENCRYPTION_MASTER_KEY is missing or wrong', () => {
    const { conn } = setupTempDb();
    const now = Date.now();
    conn.db
      .insert(providers)
      .values({
        id: 'openai',
        displayName: 'OpenAI',
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        supportsStreamIncludeUsage: 1,
        isActive: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    conn.db
      .insert(providerCredentials)
      .values({
        id: 'cred-1',
        providerId: 'openai',
        label: 'primary',
        encryptedSecret: encryptSecret('sk-real-secret-123456', ENC_KEY),
        keyHint: formatKeyHint('sk-real-secret-123456'),
        isActive: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(
      () =>
        new GatewayRuntime({
          db: conn.db,
          yamlBaseline: createDefaultGatewayConfig(),
          encryptionMasterKey: undefined,
        }),
    ).toThrow(ConfigError);

    expect(
      () =>
        new GatewayRuntime({
          db: conn.db,
          yamlBaseline: createDefaultGatewayConfig(),
          encryptionMasterKey: WRONG_ENC_KEY,
        }),
    ).toThrow(ConfigError);

    // Succeeds when ENCRYPTION_MASTER_KEY matches.
    const runtime = new GatewayRuntime({
      db: conn.db,
      yamlBaseline: createDefaultGatewayConfig(),
      encryptionMasterKey: ENC_KEY,
    });
    expect(runtime.getSnapshot().keyPool.acquireKey('openai')?.apiKey).toBe(
      'sk-real-secret-123456',
    );
  });

  it('merges DB over YAML with source tags, suppresses YAML keys on inactive DB override, and restores YAML on delete', () => {
    const { conn } = setupTempDb();
    const yamlBaseline = parseGatewayConfigYaml(`
providers:
  openai:
    type: openai
    baseUrl: https://yaml.openai.example/v1
    keys:
      - label: k1
        apiKey: yaml-secret-key-0001
      - label: k2
        apiKey: yaml-secret-key-0002
aliases:
  smart:
    targets:
      - provider: openai
        model: yaml-model
`);

    const runtime = new GatewayRuntime({
      db: conn.db,
      yamlBaseline,
      encryptionMasterKey: ENC_KEY,
    });

    const s1 = runtime.getSnapshot();
    expect(s1.allProviders.get('openai')?.source).toBe('yaml');
    expect(s1.allAliases.get('smart')?.source).toBe('yaml');
    expect(s1.router.resolveRoute('smart').targets[0]?.model).toBe('yaml-model');

    const now = Date.now();
    // Add DB-only provider, DB override of YAML provider, DB override of YAML alias,
    // DB override rotating k1, and inactive DB override suppressing k2.
    conn.db
      .insert(providers)
      .values([
        {
          id: 'openai',
          displayName: 'OpenAI Override',
          type: 'openai',
          baseUrl: 'https://db.openai.example/v1',
          supportsStreamIncludeUsage: 1,
          isActive: 1,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'custom-p',
          displayName: 'Custom Provider',
          type: 'openai_compat',
          baseUrl: 'http://localhost:9000/v1',
          supportsStreamIncludeUsage: 0,
          isActive: 1,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    conn.db
      .insert(providerCredentials)
      .values([
        {
          id: 'cred-k1-override',
          providerId: 'openai',
          label: 'k1',
          encryptedSecret: encryptSecret('db-secret-key-override-1', ENC_KEY),
          keyHint: formatKeyHint('db-secret-key-override-1'),
          isActive: 1,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'cred-k2-suppress',
          providerId: 'openai',
          label: 'k2',
          encryptedSecret: encryptSecret('unused-suppressed-secret', ENC_KEY),
          keyHint: formatKeyHint('unused-suppressed-secret'),
          isActive: 0,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    conn.db
      .insert(modelAliases)
      .values({
        alias: 'smart',
        targetsJson: JSON.stringify([{ provider: 'custom-p', model: 'db-model' }]),
        description: 'override',
        isActive: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const s2 = runtime.reloadFromDb();
    expect(s2.version).toBe(s1.version + 1);
    expect(s2.allProviders.get('openai')?.source).toBe('override');
    expect(s2.allProviders.get('openai')?.baseUrl).toBe('https://db.openai.example/v1');
    expect(s2.allProviders.get('custom-p')?.source).toBe('db');
    expect(s2.allAliases.get('smart')?.source).toBe('override');
    expect(s2.router.resolveRoute('smart').targets[0]).toMatchObject({
      providerId: 'custom-p',
      model: 'db-model',
    });

    // Only overridden k1 is in pool; k2 is suppressed by is_active = 0.
    const poolKeys = s2.keyPool.getProviderCredentialHealth('openai');
    expect(poolKeys).toHaveLength(1);
    expect(poolKeys[0]?.runtimeId).toBe('db:cred-k1-override');
    expect(s2.keyPool.acquireKey('openai')?.apiKey).toBe('db-secret-key-override-1');

    // Delete DB overrides -> YAML baseline restored cleanly.
    conn.db.delete(providers).where(eq(providers.id, 'openai')).run();
    conn.db.delete(providerCredentials).where(eq(providerCredentials.providerId, 'openai')).run();
    conn.db.delete(modelAliases).where(eq(modelAliases.alias, 'smart')).run();

    const s3 = runtime.reloadFromDb();
    expect(s3.allProviders.get('openai')?.source).toBe('yaml');
    expect(s3.allProviders.get('openai')?.baseUrl).toBe('https://yaml.openai.example/v1');
    expect(s3.allAliases.get('smart')?.source).toBe('yaml');
    expect(s3.router.resolveRoute('smart').targets[0]?.model).toBe('yaml-model');
    expect(s3.keyPool.getProviderCredentialHealth('openai')).toHaveLength(2);
  });

  it('preserves cooldown/circuit state of untouched keys on reload and resets cooldown when secret rotates', () => {
    const { conn } = setupTempDb();
    let nowMs = 1_000_000;
    const now = () => nowMs;

    conn.db
      .insert(providers)
      .values({
        id: 'openai',
        displayName: 'OpenAI',
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        supportsStreamIncludeUsage: 1,
        isActive: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();

    conn.db
      .insert(providerCredentials)
      .values([
        {
          id: 'key-a',
          providerId: 'openai',
          label: 'alpha',
          encryptedSecret: encryptSecret('sk-alpha-secret-v1-1234', ENC_KEY),
          keyHint: formatKeyHint('sk-alpha-secret-v1-1234'),
          isActive: 1,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
        {
          id: 'key-b',
          providerId: 'openai',
          label: 'beta',
          encryptedSecret: encryptSecret('sk-beta-secret-v1-12345', ENC_KEY),
          keyHint: formatKeyHint('sk-beta-secret-v1-12345'),
          isActive: 1,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      ])
      .run();

    const runtime = new GatewayRuntime({
      db: conn.db,
      yamlBaseline: createDefaultGatewayConfig(),
      encryptionMasterKey: ENC_KEY,
      now,
    });

    const snap1 = runtime.getSnapshot();
    // Put key-a in 429 cooldown and open circuit on key-b.
    snap1.keyPool.recordRateLimit('openai', 'alpha', 60_000);
    snap1.keyPool.recordServerError('openai', 'beta', 503);
    snap1.keyPool.recordServerError('openai', 'beta', 503);
    snap1.keyPool.recordServerError('openai', 'beta', 503);

    expect(snap1.keyPool.getCredentialHealth('openai', 'db:key-a')?.status).toBe('cooldown');
    expect(snap1.keyPool.getCredentialHealth('openai', 'db:key-b')?.status).toBe('circuit_open');

    // Add key-c -> reload must preserve cooldown of key-a and circuit-open of key-b.
    nowMs += 5_000;
    conn.db
      .insert(providerCredentials)
      .values({
        id: 'key-c',
        providerId: 'openai',
        label: 'gamma',
        encryptedSecret: encryptSecret('sk-gamma-secret-v1-1234', ENC_KEY),
        keyHint: formatKeyHint('sk-gamma-secret-v1-1234'),
        isActive: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run();

    const snap2 = runtime.reloadFromDb();
    const alphaAfterAdd = snap2.keyPool.getCredentialHealth('openai', 'db:key-a');
    const betaAfterAdd = snap2.keyPool.getCredentialHealth('openai', 'db:key-b');
    const gammaAfterAdd = snap2.keyPool.getCredentialHealth('openai', 'db:key-c');

    expect(alphaAfterAdd?.status).toBe('cooldown');
    expect(alphaAfterAdd?.cooldownUntil).toBe(1_000_000 + 60_000);
    expect(betaAfterAdd?.status).toBe('circuit_open');
    expect(betaAfterAdd?.consecutiveErrors).toBe(3);
    expect(betaAfterAdd?.circuitOpenUntil).toBe(1_000_000 + 30_000);
    expect(gammaAfterAdd?.status).toBe('healthy');

    // Old snapshot remains untouched and immutable.
    expect(snap1.keyPool.getProviderCredentialHealth('openai')).toHaveLength(2);

    // Rotate key-a secret -> key-a cooldown resets; key-b circuit state stays preserved.
    conn.db
      .update(providerCredentials)
      .set({
        encryptedSecret: encryptSecret('sk-alpha-secret-v2-9999', ENC_KEY),
        keyHint: formatKeyHint('sk-alpha-secret-v2-9999'),
        updatedAt: nowMs,
      })
      .where(eq(providerCredentials.id, 'key-a'))
      .run();

    const snap3 = runtime.reloadFromDb();
    const alphaAfterRotate = snap3.keyPool.getCredentialHealth('openai', 'db:key-a');
    const betaAfterRotate = snap3.keyPool.getCredentialHealth('openai', 'db:key-b');

    expect(alphaAfterRotate?.healthy).toBe(true);
    expect(alphaAfterRotate?.status).toBe('healthy');
    expect(alphaAfterRotate?.cooldownUntil).toBeNull();
    expect(alphaAfterRotate?.lastFailureReason).toBeNull();
    expect(betaAfterRotate?.status).toBe('circuit_open');
    expect(betaAfterRotate?.consecutiveErrors).toBe(3);
  });
});
