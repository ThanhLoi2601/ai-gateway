import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs, virtualKeys } from '../../src/db/schema.js';

describe('SQLite WAL and migrations', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

  function setupTempDb(): DatabaseConnection {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-db-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'gateway.sqlite');
    const conn = createDatabase(dbPath);
    openConns.push(conn);
    return conn;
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

  it('enables WAL, NORMAL synchronous, busy_timeout 5000, and foreign_keys ON', () => {
    const { sqlite } = setupTempDb();

    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('synchronous', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('applies Drizzle migrations creating all 4 tables and 3 usage_logs indexes idempotently', () => {
    const { db, sqlite } = setupTempDb();

    runMigrations(db);
    // Re-running must be idempotent.
    runMigrations(db);

    const tableRows = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const tableNames = tableRows.map((row) => row.name);

    expect(tableNames).toContain('virtual_keys');
    expect(tableNames).toContain('provider_credentials');
    expect(tableNames).toContain('model_pricing');
    expect(tableNames).toContain('usage_logs');

    const indexRows = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_logs'")
      .all() as Array<{ name: string }>;
    const indexNames = indexRows.map((row) => row.name);

    expect(indexNames).toContain('idx_usage_created_at');
    expect(indexNames).toContain('idx_usage_vkey_created');
    expect(indexNames).toContain('idx_usage_provider_model');
  });

  it('enforces UNIQUE(key_hash) and FOREIGN KEY(virtual_key_id)', () => {
    const { db } = setupTempDb();
    runMigrations(db);

    const now = Date.now();
    db.insert(virtualKeys)
      .values({
        id: 'vk-1',
        name: 'test-key',
        keyPrefix: 'vkey_1234567',
        keyHash: 'unique-hash-value',
        isActive: 1,
        createdAt: now,
      })
      .run();

    expect(() =>
      db
        .insert(virtualKeys)
        .values({
          id: 'vk-2',
          name: 'dup-key',
          keyPrefix: 'vkey_1234567',
          keyHash: 'unique-hash-value',
          isActive: 1,
          createdAt: now,
        })
        .run(),
    ).toThrow(/UNIQUE/);

    expect(() =>
      db
        .insert(usageLogs)
        .values({
          id: 'ul-1',
          requestId: 'req-1',
          virtualKeyId: 'does-not-exist',
          requestedModel: 'smart',
          resolvedProvider: 'openai',
          resolvedModel: 'gpt-4.1',
          isStream: 0,
          statusCode: 200,
          latencyMs: 10,
          createdAt: now,
        })
        .run(),
    ).toThrow(/FOREIGN KEY/);
  });
});
