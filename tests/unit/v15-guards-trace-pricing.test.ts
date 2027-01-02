import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BudgetGuard } from '../../src/core/budget-guard.js';
import { DEFAULT_MODEL_PRICING, PricingCatalog } from '../../src/core/pricing.js';
import { SlidingWindowRateLimiter } from '../../src/core/rate-limiter.js';
import {
  MAX_TRACE_ATTEMPTS,
  MAX_TRACE_JSON_BYTES,
  MAX_TRACE_TOOL_NAMES,
  type RequestTrace,
  type RequestTraceAttempt,
  extractSafeToolNames,
  parseSafeTrace,
  serializeSafeTrace,
} from '../../src/core/trace.js';
import { type DatabaseConnection, createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import type { ModelPricingRow } from '../../src/db/schema.js';
import { UsageQueue } from '../../src/db/usage-queue.js';
import { createVirtualKey } from '../../src/db/virtual-keys.js';

describe('v1.5 unit tests: SlidingWindowRateLimiter, BudgetGuard, Trace, PricingCatalog', () => {
  const tempDirs: string[] = [];
  const openConns: DatabaseConnection[] = [];
  const queues: UsageQueue[] = [];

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

  it('SlidingWindowRateLimiter enforces O(1) sliding window, calculates Retry-After, slides open, and prunes stale keys', () => {
    let nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const limiter = new SlidingWindowRateLimiter({
      now: () => nowMs,
      enableCleanupTimer: false,
    });

    const r1 = limiter.consume('vk-1', 2);
    expect(r1).toMatchObject({ allowed: true, limit: 2, remaining: 1 });
    const r2 = limiter.consume('vk-1', 2);
    expect(r2).toMatchObject({ allowed: true, limit: 2, remaining: 0 });
    expect(limiter.getCurrentRpm('vk-1')).toBe(2);

    // 3rd request in same window must be rejected
    const r3 = limiter.consume('vk-1', 2);
    expect(r3.allowed).toBe(false);
    expect(r3.remaining).toBe(0);
    expect(r3.retryAfterSec).toBe(60);

    // Advance 30s into next window: weight = 0.5 => effective = 2 * 0.5 = 1 < 2 => allowed!
    nowMs = Date.UTC(2026, 5, 1, 12, 1, 30);
    const r4 = limiter.consume('vk-1', 2);
    expect(r4.allowed).toBe(true);
    expect(r4.remaining).toBe(0);

    // Next request at same timestamp: effective = 1 + 1 = 2 >= 2 => rejected
    const r5 = limiter.consume('vk-1', 2);
    expect(r5.allowed).toBe(false);
    expect(r5.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(r5.retryAfterSec).toBeLessThanOrEqual(30);

    // Advance > 2 minutes => stale entry pruned
    nowMs += 3 * 60_000;
    expect(limiter.getCurrentRpm('vk-1')).toBe(0);
    expect(limiter.pruneStaleEntries(nowMs)).toBe(1);
    limiter.stop();
  });

  it('BudgetGuard tracks UTC day/month spend with instant enqueue updates and resets on UTC rollover', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-budget-unit-'));
    tempDirs.push(dir);
    const conn = createDatabase(path.join(dir, 'gateway.sqlite'));
    openConns.push(conn);
    runMigrations(conn.db);

    const vkey = createVirtualKey(conn.db, { name: 'budget-unit' });
    let nowMs = Date.UTC(2026, 5, 30, 23, 55, 0); // June 30, 23:55 UTC

    const queue = new UsageQueue({
      db: conn.db,
      sqlite: conn.sqlite,
      batchSize: 50,
      flushIntervalMs: 60_000,
    });
    queues.push(queue);

    const guard = new BudgetGuard({
      db: conn.db,
      usageQueue: queue,
      now: () => nowMs,
    });
    queue.addEnqueueListener((event) => {
      guard.recordSpend(event.virtualKeyId, event.costUsd, event.createdAt);
    });

    // Initially allowed
    expect(guard.checkBudget(vkey.id, { maxUsdPerDay: 1.0, maxUsdPerMonth: 2.0 }).allowed).toBe(
      true,
    );

    // Enqueue $1.05 without flushing -> must immediately block daily budget
    queue.enqueue({
      requestId: 'req-1',
      virtualKeyId: vkey.id,
      requestedModel: 'smart',
      resolvedProvider: 'openai',
      resolvedModel: 'gpt-4.1',
      isStream: false,
      statusCode: 200,
      latencyMs: 50,
      costUsd: 1.05,
      createdAt: nowMs,
    });

    const dailyBlocked = guard.checkBudget(vkey.id, { maxUsdPerDay: 1.0, maxUsdPerMonth: 2.0 });
    expect(dailyBlocked.allowed).toBe(false);
    if (!dailyBlocked.allowed) {
      expect(dailyBlocked.period).toBe('daily');
      expect(dailyBlocked.retryAfterSec).toBe(300); // 5 minutes to midnight UTC
    }

    // Flush to SQLite, advance to July 1 00:00:01 UTC -> both day and month reset!
    queue.flushNow();
    nowMs = Date.UTC(2026, 6, 1, 0, 0, 1);
    const afterRollover = guard.checkBudget(vkey.id, { maxUsdPerDay: 1.0, maxUsdPerMonth: 2.0 });
    expect(afterRollover.allowed).toBe(true);
    expect(guard.getSpend(vkey.id)).toEqual({ spentTodayUsd: 0, spentMonthUsd: 0 });
  });

  it('serializeSafeTrace enforces allowlist, caps attempts/toolNames/bytes, and strips control chars', () => {
    const attempts: RequestTraceAttempt[] = Array.from({ length: 30 }, (_, idx) => ({
      attemptIndex: idx,
      provider: `provider-${idx}\x00\x07`,
      model: `model-${idx}`,
      credentialLabel: `key-${idx}`,
      statusCode: idx === 29 ? 200 : 503,
      latencyMs: 120,
      ttftMs: idx === 29 ? 50 : null,
      errorCode: idx === 29 ? null : 'upstream_503',
      outcome: idx === 29 ? 'success' : 'fallback_next',
    }));

    const toolNames = Array.from({ length: 70 }, (_, idx) => `tool_${idx}_${'x'.repeat(80)}\n\t`);

    const dirty = {
      endpoint: '/v1/chat/completions',
      protocolMode: 'canonical_translation',
      requestedAlias: 'smart',
      attempts,
      toolNames,
      // Extra forbidden fields must be stripped by allowlist
      prompt: 'SECRET_PROMPT_MUST_NOT_APPEAR',
      completion: 'SECRET_COMPLETION_MUST_NOT_APPEAR',
      apiKey: 'sk-secret-must-not-appear',
    } as unknown as RequestTrace;

    const serialized = serializeSafeTrace(dirty);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_TRACE_JSON_BYTES);
    expect(serialized).not.toContain('SECRET_PROMPT_MUST_NOT_APPEAR');
    expect(serialized).not.toContain('SECRET_COMPLETION_MUST_NOT_APPEAR');
    expect(serialized).not.toContain('sk-secret-must-not-appear');

    const parsed = parseSafeTrace(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.attempts.length).toBeLessThanOrEqual(MAX_TRACE_ATTEMPTS);
    expect(parsed?.attempts[0]?.attemptIndex).toBe(0);
    expect(parsed?.attempts[0]?.provider).toBe('provider-0');
    expect(parsed?.attempts[parsed.attempts.length - 1]?.attemptIndex).toBe(29);
    expect(parsed?.toolNames?.length).toBeLessThanOrEqual(MAX_TRACE_TOOL_NAMES);
    expect(parsed?.toolNames?.[0]?.length).toBeLessThanOrEqual(64);

    // parseSafeTrace handles null/corrupt gracefully
    expect(parseSafeTrace(null)).toBeNull();
    expect(parseSafeTrace('{bad-json')).toBeNull();

    // extractSafeToolNames extracts only names, never parameters/arguments
    const extracted = extractSafeToolNames([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'SECRET_DESC',
          parameters: { secret: 'SECRET_SCHEMA' },
        },
      },
      { name: 'search_docs', input_schema: { secret: 'SECRET_INPUT_SCHEMA' } },
    ]);
    expect(extracted).toEqual(['get_weather', 'search_docs']);
  });

  it('PricingCatalog enforces strict precedence: DB exact > DB (*, model) > DB wildcard > built-in', () => {
    const now = Date.now();
    const dbRows: ModelPricingRow[] = [
      {
        id: 'r-global-wild',
        providerPattern: '*',
        modelPattern: 'gpt-4.1*',
        inputPer1m: 10,
        outputPer1m: 20,
        cacheReadPer1m: 0,
        cacheWritePer1m: 0,
        isActive: 1,
        updatedAt: now,
      },
      {
        id: 'r-provider-wild',
        providerPattern: 'openai',
        modelPattern: 'gpt-4.1-m*',
        inputPer1m: 30,
        outputPer1m: 40,
        cacheReadPer1m: 0,
        cacheWritePer1m: 0,
        isActive: 1,
        updatedAt: now,
      },
      {
        id: 'r-global-exact',
        providerPattern: '*',
        modelPattern: 'gpt-4.1-mini',
        inputPer1m: 50,
        outputPer1m: 60,
        cacheReadPer1m: 0,
        cacheWritePer1m: 0,
        isActive: 1,
        updatedAt: now,
      },
      {
        id: 'r-provider-exact',
        providerPattern: 'openai',
        modelPattern: 'gpt-4.1-mini',
        inputPer1m: 70,
        outputPer1m: 80,
        cacheReadPer1m: 0,
        cacheWritePer1m: 0,
        isActive: 1,
        updatedAt: now,
      },
      {
        id: 'r-inactive',
        providerPattern: 'anthropic',
        modelPattern: 'claude-sonnet-4-5',
        inputPer1m: 999,
        outputPer1m: 999,
        cacheReadPer1m: 0,
        cacheWritePer1m: 0,
        isActive: 0,
        updatedAt: now,
      },
    ];

    const catalog = new PricingCatalog(dbRows, DEFAULT_MODEL_PRICING);

    // 1. Exact (provider, model) wins over (*, model)
    expect(catalog.findPricing('openai', 'gpt-4.1-mini')?.inputPer1m).toBe(70);
    // 2. Exact (*, model) wins when provider differs
    expect(catalog.findPricing('openai_compat', 'gpt-4.1-mini')?.inputPer1m).toBe(50);
    // 3. Longest wildcard (provider, prefix*) wins over (*, prefix*)
    expect(catalog.findPricing('openai', 'gpt-4.1-micro')?.inputPer1m).toBe(30);
    // 4. Wildcard (*, prefix*) wins over built-in exact
    expect(catalog.findPricing('openai', 'gpt-4.1')?.inputPer1m).toBe(10);
    // 5. Inactive DB row falls back to built-in
    expect(catalog.findPricing('anthropic', 'claude-sonnet-4-5')?.inputPer1m).toBe(3.0);
    // 6. Unknown model returns 0 cost
    expect(
      catalog.calculateCost('openai', 'unknown-xyz', { inputTokens: 1000, outputTokens: 500 }),
    ).toBe(0);

    const overview = catalog.getOverview();
    const overrideEntry = overview.custom.find((r) => r.id === 'r-provider-exact');
    expect(overrideEntry?.source).toBe('override');
    const customOnlyEntry = overview.custom.find((r) => r.id === 'r-global-wild');
    expect(customOnlyEntry?.source).toBe('db');
  });
});
