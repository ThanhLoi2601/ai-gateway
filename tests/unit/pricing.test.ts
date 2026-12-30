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

  it('bills Gemini reasoningTokens at output rate without double-counting OpenAI, and enforces prefix boundaries', () => {
    const service = new PricingService();

    // Prefix boundaries: o3 must NOT match o300 or o3.5, gpt-4.1 must NOT match gpt-4.10
    expect(service.findPricing('openai', 'o3')?.modelPattern).toBe('o3');
    expect(service.findPricing('openai', 'o3-2025-04-16')?.modelPattern).toBe('o3');
    expect(service.findPricing('openai', 'o300')).toBeUndefined();
    expect(service.findPricing('openai', 'o3.5')).toBeUndefined();
    expect(service.findPricing('openai', 'gpt-4.10')).toBeUndefined();
    expect(service.findPricing('gemini', 'gemini-2.5-pro-preview-05-06')?.modelPattern).toBe(
      'gemini-2.5-pro',
    );

    // Gemini candidatesTokenCount excludes thoughtsTokenCount -> both billed at output rate
    // Input: 1M - 200k cached = 800k * 1.25 = 1.00
    // Cached: 200k * 0.3125 = 0.0625
    // Output + reasoning: (100k + 400k) * 10 = 5.00
    // Total = 6.0625
    const geminiCost = service.calculateCost('gemini', 'gemini-2.5-pro', {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 200_000,
      reasoningTokens: 400_000,
    });
    expect(geminiCost).toBe(6.0625);

    // OpenAI completion_tokens already includes reasoning_tokens -> must NOT double-count
    // Input: 1M * 2 = 2.00; Output: 500k * 8 = 4.00 => 6.00
    const openAiCost = service.calculateCost('openai', 'o3', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      reasoningTokens: 300_000,
    });
    expect(openAiCost).toBe(6.0);
  });

  it('includes reference pricing for gpt-6-luna and gpt-6.1-sol across openai and openai_compat', () => {
    const service = new PricingService();

    const lunaRule = service.findPricing('openai', 'gpt-6-luna');
    expect(lunaRule).toMatchObject({
      providerType: 'openai',
      modelPattern: 'gpt-6-luna',
      inputPer1mUsd: 2.0,
      outputPer1mUsd: 12.0,
      cacheReadPer1mUsd: 0.2,
    });
    expect(service.findPricing('openai', 'gpt-6-luna-2026-12')?.modelPattern).toBe('gpt-6-luna');
    expect(service.findPricing('openai_compat', 'openai/gpt-6-luna')?.modelPattern).toBe(
      'gpt-6-luna',
    );

    const solRule = service.findPricing('openai', 'gpt-6.1-sol');
    expect(solRule).toMatchObject({
      providerType: 'openai',
      modelPattern: 'gpt-6.1-sol',
      inputPer1mUsd: 2.5,
      outputPer1mUsd: 15.0,
      cacheReadPer1mUsd: 0.25,
    });
    expect(service.findPricing('openai', 'gpt-6.1-sol-2026-12')?.modelPattern).toBe('gpt-6.1-sol');

    // Input: 1M - 200k cached = 800k * 2.5 = 2.0; cached: 200k * 0.25 = 0.05; output: 100k * 15 = 1.5 => 3.55
    // reasoningTokens is already included in OpenAI output_tokens (must not double-count)
    const solCost = service.calculateCost('openai', 'gpt-6.1-sol', {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 200_000,
      reasoningTokens: 40_000,
    });
    expect(solCost).toBe(3.55);

    // Input: 500k - 100k cached = 400k * 2.0 = 0.8; cached: 100k * 0.2 = 0.02; output: 50k * 12 = 0.6 => 1.42
    const lunaCost = service.calculateCost('openai', 'gpt-6-luna', {
      inputTokens: 500_000,
      outputTokens: 50_000,
      cacheReadTokens: 100_000,
    });
    expect(lunaCost).toBe(1.42);
  });
});
