import { describe, expect, it } from 'vitest';
import { AUTH_ERROR_COOLDOWN_MS, KeyPool } from '../../src/core/key-pool.js';
import { createLogger } from '../../src/security/redaction.js';

describe('KeyPool', () => {
  it('selects healthy keys in round-robin order and respects excludeLabels', () => {
    const pool = new KeyPool({
      providers: {
        openai: {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          keys: [
            { label: 'k1', apiKey: 'secret-1' },
            { label: 'k2', apiKey: 'secret-2' },
            { label: 'k3', apiKey: 'secret-3' },
          ],
        },
      },
      resilience: {
        rateLimitCooldownMs: 30000,
        maxCooldownMs: 300000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
    });

    expect(pool.acquireKey('openai')?.label).toBe('k1');
    expect(pool.acquireKey('openai')?.label).toBe('k2');
    expect(pool.acquireKey('openai', new Set(['k3']))?.label).toBe('k1');
    expect(pool.acquireKey('openai', new Set(['k1', 'k2', 'k3']))).toBeNull();
  });

  it('applies 429 cooldown honoring Retry-After and exponential backoff capped at maxCooldownMs', () => {
    let nowMs = 1_000_000;
    const pool = new KeyPool({
      providers: {
        openai: {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          keys: [
            { label: 'k1', apiKey: 'secret-1' },
            { label: 'k2', apiKey: 'secret-2' },
          ],
        },
      },
      resilience: {
        rateLimitCooldownMs: 10000,
        maxCooldownMs: 25000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
      now: () => nowMs,
    });

    // Honor Retry-After (12s < max 25s)
    pool.recordRateLimit('openai', 'k1', 12000);
    expect(pool.acquireKey('openai')?.label).toBe('k2');

    let status = pool.getProvidersStatus()[0]?.keys.find((k) => k.label === 'k1');
    expect(status?.status).toBe('cooldown');
    expect(status?.cooldownUntil).toBe(nowMs + 12000);

    // After 12s, k1 is healthy again; next 429 without Retry-After uses backoff 10s * 2^1 = 20s
    nowMs += 12000;
    pool.recordRateLimit('openai', 'k1');
    status = pool.getProvidersStatus()[0]?.keys.find((k) => k.label === 'k1');
    expect(status?.cooldownUntil).toBe(nowMs + 20000);

    // Next 429 backoff 10s * 2^2 = 40s, capped at maxCooldownMs = 25s
    nowMs += 20000;
    pool.recordRateLimit('openai', 'k1');
    status = pool.getProvidersStatus()[0]?.keys.find((k) => k.label === 'k1');
    expect(status?.cooldownUntil).toBe(nowMs + 25000);

    // recordSuccess clears streak and cooldown
    pool.recordSuccess('openai', 'k1');
    status = pool.getProvidersStatus()[0]?.keys.find((k) => k.label === 'k1');
    expect(status?.status).toBe('healthy');
    expect(status?.cooldownUntil).toBeNull();
  });

  it('opens circuit breaker after consecutiveErrorsToTrip 5xx/timeout errors and recovers after circuitOpenMs', () => {
    let nowMs = 5_000_000;
    const pool = new KeyPool({
      providers: {
        openai: {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          keys: [{ label: 'k1', apiKey: 'secret-1' }],
        },
      },
      resilience: {
        rateLimitCooldownMs: 30000,
        maxCooldownMs: 300000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
      now: () => nowMs,
    });

    pool.recordServerError('openai', 'k1');
    pool.recordServerError('openai', 'k1');
    expect(pool.acquireKey('openai')?.label).toBe('k1');

    pool.recordServerError('openai', 'k1');
    expect(pool.acquireKey('openai')).toBeNull();

    const openStatus = pool.getProvidersStatus()[0]?.keys[0];
    expect(openStatus?.status).toBe('circuit_open');
    expect(openStatus?.circuitOpenUntil).toBe(nowMs + 30000);
    expect(openStatus?.consecutiveErrors).toBe(3);

    nowMs += 30000;
    expect(pool.acquireKey('openai')?.label).toBe('k1');
    pool.recordSuccess('openai', 'k1');
    expect(pool.getProvidersStatus()[0]?.keys[0]?.consecutiveErrors).toBe(0);
  });

  it('places key on 10-minute cooldown on 401/403 and logs WARN without leaking apiKey', () => {
    const logs: string[] = [];
    const logger = createLogger('info', (line) => logs.push(line));
    const nowMs = 9_000_000;
    const rawSecret = 'sk-super-secret-never-log-me-123456';

    const pool = new KeyPool({
      providers: {
        openai: {
          type: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          keys: [{ label: 'openai-bad', apiKey: rawSecret }],
        },
      },
      resilience: {
        rateLimitCooldownMs: 30000,
        maxCooldownMs: 300000,
        consecutiveErrorsToTrip: 3,
        circuitOpenMs: 30000,
      },
      logger,
      now: () => nowMs,
    });

    pool.recordAuthError('openai', 'openai-bad', 401);
    const snapshot = pool.getProvidersStatus();
    expect(snapshot[0]?.keys[0]).toEqual({
      label: 'openai-bad',
      status: 'cooldown',
      cooldownUntil: nowMs + AUTH_ERROR_COOLDOWN_MS,
      circuitOpenUntil: null,
      consecutiveErrors: 0,
      lastFailureReason: 'auth_error',
    });
    expect(JSON.stringify(snapshot)).not.toContain(rawSecret);

    expect(logs).toHaveLength(1);
    const parsedLog = JSON.parse(logs[0] ?? '{}') as Record<string, unknown>;
    expect(parsedLog.level).toBe('warn');
    expect(parsedLog.msg).toBe('provider_key_auth_failed');
    expect(parsedLog.label).toBe('openai-bad');
    expect(logs[0]).not.toContain(rawSecret);
  });
});
