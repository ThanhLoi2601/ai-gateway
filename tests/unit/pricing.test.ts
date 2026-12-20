import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PricingService, seedDefaultPricing } from '../../src/core/pricing.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { modelPricing } from '../../src/db/schema.js';

describe('PricingService', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];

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

  it('seeds default pricing idempotently and loads from SQLite', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-pricing-test-'));
    tempDirs.push(dir);
    const conn = createDatabase(path.join(dir, 'gateway.sqlite'));
    openConns.push(conn);
    runMigrations(conn.db);

    seedDefaultPricing(conn.db);
    const firstCount = conn.db.select().from(modelPricing).all().length;
    expect(firstCount).toBeGreaterThan(0);

    seedDefaultPricing(conn.db);
    const secondCount = conn.db.select().from(modelPricing).all().length;
    expect(secondCount).toBe(firstCount);

    const service = new PricingService({ db: conn.db });
    expect(service.findPricing('openai', 'gpt-4.1')?.inputPer1mUsd).toBe(2.0);
  });

  it('matches exact and longest prefix patterns and accounts for cached tokens per provider semantics', () => {
    const service = new PricingService();

    // gpt-4.1-mini must beat gpt-4.1 prefix
    const miniCost = service.calculateCost('openai', 'gpt-4.1-mini-2025-04-14', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 200_000,
    });
    // Non-cached input = 800k * $0.4 + cached 200k * $0.1 + output 500k * $1.6 = 0.32 + 0.02 + 0.8 = 1.14
    expect(miniCost).toBe(1.14);

    // Anthropic inputTokens excludes cacheReadTokens/cacheWriteTokens
    const claudeCost = service.calculateCost('anthropic', 'claude-sonnet-4-5-20250929', {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 200_000,
    });
    // 1M * 3 + 0.1M * 15 + 0.5M * 0.3 + 0.2M * 3.75 = 3 + 1.5 + 0.15 + 0.75 = 5.4
    expect(claudeCost).toBe(5.4);

    // openai_compat falls back to bare model name match
    const compatCost = service.calculateCost('openai_compat', 'openai/gpt-4o-mini', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(compatCost).toBe(0.75);

    // Unknown model returns 0
    expect(
      service.calculateCost('openai', 'totally-unknown-model', {
        inputTokens: 1000,
        outputTokens: 500,
      }),
    ).toBe(0);
  });
});
