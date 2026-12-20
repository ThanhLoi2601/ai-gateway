import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { usageLogs, virtualKeys } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';
import { createLogger } from '../../src/security/redaction.js';

describe('UsageQueue', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-queue-test-'));
    tempDirs.push(dir);
    const conn = createDatabase(path.join(dir, 'gateway.sqlite'));
    openConns.push(conn);
    runMigrations(conn.db);
    const key = createVirtualKey(conn.db, { name: 'queue-test' });
    return { conn, key };
  }

  afterEach(() => {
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

  it('flushes a batch of 50 records in one transaction and coalesces virtual_keys.last_used_at', async () => {
    const { conn, key } = setup();
    const queue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      batchSize: 50,
      flushIntervalMs: 5000,
    });
    queues.push(queue);

    const baseTs = 1_700_000_000_000;
    for (let i = 0; i < 50; i += 1) {
      queue.enqueue({
        requestId: `req-${i}`,
        virtualKeyId: key.id,
        requestedModel: 'smart',
        resolvedProvider: 'openai',
        resolvedModel: 'gpt-4.1',
        credentialLabel: 'primary',
        isStream: i % 2 === 0,
        statusCode: 200,
        latencyMs: 100 + i,
        ttftMs: 25 + i,
        inputTokens: 10,
        outputTokens: 20,
        costUsd: 0.001,
        createdAt: baseTs + i * 100,
      });
    }

    // Batch threshold triggers microtask flush
    await Promise.resolve();
    expect(queue.getPendingCount()).toBe(0);

    const rows = conn.db.select().from(usageLogs).all();
    expect(rows).toHaveLength(50);

    const updatedKey = conn.db.select().from(virtualKeys).where(eq(virtualKeys.id, key.id)).get();
    expect(updatedKey?.lastUsedAt).toBe(baseTs + 49 * 100);
  });

  it('flushes pending records on timer and immediately on flushNow()', async () => {
    const { conn, key } = setup();
    const queue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      batchSize: 50,
      flushIntervalMs: 50,
    });
    queues.push(queue);

    queue.enqueue({
      requestId: 'req-timer',
      virtualKeyId: key.id,
      requestedModel: 'fast',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-4.1-mini',
      isStream: false,
      statusCode: 200,
      latencyMs: 42,
    });
    expect(queue.getPendingCount()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(queue.getPendingCount()).toBe(0);
    expect(conn.db.select().from(usageLogs).all()).toHaveLength(1);

    queue.enqueue({
      requestId: 'req-manual',
      virtualKeyId: key.id,
      requestedModel: 'fast',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-4.1-mini',
      isStream: false,
      statusCode: 200,
      latencyMs: 55,
    });
    queue.flushNow();
    expect(queue.getPendingCount()).toBe(0);
    expect(conn.db.select().from(usageLogs).all()).toHaveLength(2);
  });

  it('never throws if SQLite is closed or foreign key fails during flush', () => {
    const { conn } = setup();
    const logs: string[] = [];
    const logger = createLogger('error', (line) => logs.push(line));
    const queue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      logger,
      batchSize: 50,
      flushIntervalMs: 5000,
    });
    queues.push(queue);

    queue.enqueue({
      requestId: 'req-bad-fk',
      virtualKeyId: 'missing-virtual-key',
      requestedModel: 'smart',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-4.1',
      isStream: false,
      statusCode: 200,
      latencyMs: 10,
    });

    expect(() => queue.flushNow()).not.toThrow();
    expect(logs.some((line) => line.includes('usage_queue_flush_failed'))).toBe(true);

    conn.close();
    queue.enqueue({
      requestId: 'req-closed',
      virtualKeyId: 'missing',
      requestedModel: 'smart',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-4.1',
      isStream: false,
      statusCode: 200,
      latencyMs: 10,
    });
    expect(() => queue.flushNow()).not.toThrow();
  });
});
