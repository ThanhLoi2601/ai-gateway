import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { resolveMigrationsFolder, runMigrations } from '../../src/db/migrate.js';
import {
  modelAliases,
  providerCredentials,
  providers,
  usageLogs,
  virtualKeys,
} from '../../src/db/schema.js';
import {
  ADMIN_PLAYGROUND_KEY_HASH,
  ADMIN_PLAYGROUND_KEY_PREFIX,
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
  listVirtualKeys,
} from '../../src/db/virtual-keys.js';

describe('v1.0 -> v1.1 SQLite migrations and reserved playground key', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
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

  it('applies all migrations cleanly on a fresh DB and seeds __admin_playground__ idempotently', () => {
    const dir = createTempDir('ai-gateway-mig-fresh-');
    const conn = createDatabase(path.join(dir, 'fresh.sqlite'));
    openConns.push(conn);

    runMigrations(conn.db);
    runMigrations(conn.db);

    const tables = (
      conn.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    expect(tables).toContain('providers');
    expect(tables).toContain('model_aliases');
    expect(tables).toContain('provider_credentials');
    expect(tables).toContain('usage_logs');
    expect(tables).toContain('virtual_keys');
    expect(tables).toContain('model_pricing');

    const credCols = (
      conn.sqlite.prepare('PRAGMA table_info(provider_credentials)').all() as Array<{
        name: string;
        dflt_value: string | null;
      }>
    ).map((c) => c.name);
    expect(credCols).toContain('key_hint');

    const usageCols = (
      conn.sqlite.prepare('PRAGMA table_info(usage_logs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(usageCols).toContain('source');

    const playgroundRow = conn.db
      .select()
      .from(virtualKeys)
      .where(eq(virtualKeys.id, ADMIN_PLAYGROUND_VIRTUAL_KEY_ID))
      .get();
    expect(playgroundRow).toMatchObject({
      id: '__admin_playground__',
      name: 'Admin Playground',
      keyPrefix: ADMIN_PLAYGROUND_KEY_PREFIX,
      keyHash: ADMIN_PLAYGROUND_KEY_HASH,
      isActive: 0,
    });

    // Hidden from listVirtualKeys.
    expect(listVirtualKeys(conn.db)).toEqual([]);

    // Can insert providers and model_aliases rows cleanly.
    const now = Date.now();
    conn.db
      .insert(providers)
      .values({
        id: 'local-ollama',
        displayName: 'Ollama',
        type: 'openai_compat',
        baseUrl: 'http://localhost:11434/v1',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    conn.db
      .insert(modelAliases)
      .values({
        alias: 'local-fast',
        targetsJson: JSON.stringify([{ provider: 'local-ollama', model: 'llama3' }]),
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(conn.db.select().from(providers).all()).toHaveLength(1);
    expect(conn.db.select().from(modelAliases).all()).toHaveLength(1);
  });

  it('upgrades an existing v1.0 DB preserving existing rows with default key_hint and source', () => {
    const dir = createTempDir('ai-gateway-mig-upgrade-');
    const v1Folder = path.join(dir, 'v1-drizzle');
    const v1MetaFolder = path.join(v1Folder, 'meta');
    const fullMigrationsFolder = resolveMigrationsFolder();

    // Build a temporary migrations folder containing only v1.0 migrations (0000 and 0001).
    const fsPromises = import('node:fs');
    return fsPromises.then(({ mkdirSync, writeFileSync }) => {
      mkdirSync(v1MetaFolder, { recursive: true });
      const journal = JSON.parse(
        readFileSync(path.join(fullMigrationsFolder, 'meta', '_journal.json'), 'utf8'),
      ) as {
        version: string;
        dialect: string;
        entries: Array<{ idx: number; tag: string }>;
      };
      const v1Entries = journal.entries.filter((entry) => entry.idx <= 1);
      for (const entry of v1Entries) {
        copyFileSync(
          path.join(fullMigrationsFolder, `${entry.tag}.sql`),
          path.join(v1Folder, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        path.join(v1MetaFolder, '_journal.json'),
        JSON.stringify({ ...journal, entries: v1Entries }, null, 2),
        'utf8',
      );

      const conn = createDatabase(path.join(dir, 'v1.sqlite'));
      openConns.push(conn);

      migrate(conn.db, { migrationsFolder: v1Folder });

      const now = 1_735_000_000_000;
      // Seed v1.0 rows directly using raw SQL matching v1.0 schema.
      conn.sqlite
        .prepare(
          'INSERT INTO virtual_keys (id, name, key_prefix, key_hash, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('vk-legacy', 'legacy-client', 'vkey_legacy0', 'hash-legacy-0001', 1, now);
      conn.sqlite
        .prepare(
          'INSERT INTO provider_credentials (id, provider_id, label, encrypted_secret, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('pc-legacy', 'openai', 'primary', 'v1:iv:tag:ct', 1, now, now);
      conn.sqlite
        .prepare(
          'INSERT INTO usage_logs (id, request_id, virtual_key_id, requested_model, resolved_provider, resolved_model, is_stream, status_code, fallback_count, latency_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'ul-legacy',
          'req-legacy',
          'vk-legacy',
          'smart',
          'openai',
          'gpt-4.1',
          0,
          200,
          0,
          42,
          10,
          20,
          0,
          0,
          0.001,
          now,
        );

      // Now upgrade to v1.1.
      runMigrations(conn.db);

      const legacyCred = conn.db
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.id, 'pc-legacy'))
        .get();
      expect(legacyCred).toMatchObject({
        id: 'pc-legacy',
        providerId: 'openai',
        label: 'primary',
        encryptedSecret: 'v1:iv:tag:ct',
        keyHint: '',
      });

      const legacyLog = conn.db.select().from(usageLogs).where(eq(usageLogs.id, 'ul-legacy')).get();
      expect(legacyLog).toMatchObject({
        id: 'ul-legacy',
        virtualKeyId: 'vk-legacy',
        source: 'api',
      });

      const playgroundKey = conn.db
        .select()
        .from(virtualKeys)
        .where(eq(virtualKeys.id, ADMIN_PLAYGROUND_VIRTUAL_KEY_ID))
        .get();
      expect(playgroundKey?.isActive).toBe(0);

      // listVirtualKeys shows only legacy key, never __admin_playground__.
      const listed = listVirtualKeys(conn.db);
      expect(listed.map((k) => k.id)).toEqual(['vk-legacy']);
    });
  });

  it('upgrades an existing v1.1 DB (without timeout_ms) idempotently while preserving providers rows', () => {
    const dir = createTempDir('ai-gateway-mig-timeout-upgrade-');
    const v11Folder = path.join(dir, 'v11-drizzle');
    const v11MetaFolder = path.join(v11Folder, 'meta');
    const fullMigrationsFolder = resolveMigrationsFolder();

    const fsPromises = import('node:fs');
    return fsPromises.then(({ mkdirSync, writeFileSync }) => {
      mkdirSync(v11MetaFolder, { recursive: true });
      const journal = JSON.parse(
        readFileSync(path.join(fullMigrationsFolder, 'meta', '_journal.json'), 'utf8'),
      ) as {
        version: string;
        dialect: string;
        entries: Array<{ idx: number; tag: string }>;
      };
      const v11Entries = journal.entries.filter((entry) => entry.idx <= 2);
      for (const entry of v11Entries) {
        copyFileSync(
          path.join(fullMigrationsFolder, `${entry.tag}.sql`),
          path.join(v11Folder, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        path.join(v11MetaFolder, '_journal.json'),
        JSON.stringify({ ...journal, entries: v11Entries }, null, 2),
        'utf8',
      );

      const conn = createDatabase(path.join(dir, 'v11.sqlite'));
      openConns.push(conn);

      migrate(conn.db, { migrationsFolder: v11Folder });

      const now = 1_736_000_000_000;
      conn.sqlite
        .prepare(
          'INSERT INTO providers (id, display_name, type, base_url, supports_stream_include_usage, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'legacy-openai',
          'Legacy OpenAI',
          'openai',
          'https://api.openai.com/v1',
          1,
          1,
          now,
          now,
        );

      // Verify column does not exist before upgrade.
      const beforeCols = (
        conn.sqlite.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(beforeCols).not.toContain('timeout_ms');

      // Apply full migrations twice to verify idempotency.
      runMigrations(conn.db);
      runMigrations(conn.db);

      const afterCols = (
        conn.sqlite.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(afterCols).toContain('timeout_ms');

      const preserved = conn.db
        .select()
        .from(providers)
        .where(eq(providers.id, 'legacy-openai'))
        .get();
      expect(preserved).toMatchObject({
        id: 'legacy-openai',
        displayName: 'Legacy OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        timeoutMs: null,
      });

      // Can update timeoutMs and insert new row with timeoutMs.
      conn.db
        .update(providers)
        .set({ timeoutMs: 90000 })
        .where(eq(providers.id, 'legacy-openai'))
        .run();
      expect(
        conn.db.select().from(providers).where(eq(providers.id, 'legacy-openai')).get()?.timeoutMs,
      ).toBe(90000);
    });
  });
});
