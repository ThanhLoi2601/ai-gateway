import { describe, expect, it } from 'vitest';
import {
  KEY_PREFIX_DISPLAY_LENGTH,
  VIRTUAL_KEY_PREFIX,
  extractKeyPrefix,
  generateVirtualKey,
  hashVirtualKey,
  timingSafeStringEqual,
} from '../../src/security/hash.js';

describe('hash and virtual key helpers', () => {
  it('generates unique vkey_ keys with 12-char prefix and SHA-256 hex digest', () => {
    const first = generateVirtualKey();
    const second = generateVirtualKey();

    expect(first.apiKey.startsWith(VIRTUAL_KEY_PREFIX)).toBe(true);
    expect(first.apiKey.length).toBeGreaterThan(KEY_PREFIX_DISPLAY_LENGTH);
    expect(first.keyPrefix).toBe(first.apiKey.slice(0, KEY_PREFIX_DISPLAY_LENGTH));
    expect(first.keyPrefix).toHaveLength(12);
    expect(first.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.keyHash).toBe(hashVirtualKey(first.apiKey));
    expect(first.apiKey).not.toBe(second.apiKey);
    expect(first.keyHash).not.toBe(second.keyHash);
  });

  it('produces deterministic SHA-256 hashes and extracts prefix', () => {
    const sample = 'vkey_sample1234567890';
    expect(hashVirtualKey(sample)).toBe(hashVirtualKey(sample));
    expect(hashVirtualKey(sample)).not.toBe(hashVirtualKey(`${sample}x`));
    expect(extractKeyPrefix(sample)).toBe('vkey_sample1');
  });

  it('compares strings safely regardless of length', () => {
    expect(timingSafeStringEqual('secret-key-123', 'secret-key-123')).toBe(true);
    expect(timingSafeStringEqual('secret-key-123', 'secret-key-124')).toBe(false);
    expect(timingSafeStringEqual('short', 'much-longer-secret-string-value')).toBe(false);
    expect(timingSafeStringEqual('', 'non-empty')).toBe(false);
    expect(timingSafeStringEqual('', '')).toBe(true);
  });
});
