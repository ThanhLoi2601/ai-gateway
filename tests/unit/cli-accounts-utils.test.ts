import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_LABEL_REGEX,
  generateNextAccountLabel,
  validateSafeHttpUrl,
} from '../../web/src/lib/cli-accounts.js';

describe('generateNextAccountLabel', () => {
  it('starts at <driver>-1 when no accounts exist for that driver', () => {
    expect(generateNextAccountLabel('codex', [])).toBe('codex-1');
    expect(
      generateNextAccountLabel('codex', [
        { driver: 'claude', label: 'claude-1' },
        { driver: 'gemini', label: 'codex-1' },
      ]),
    ).toBe('codex-1');
  });

  it('skips existing labels for the same driver case-insensitively', () => {
    expect(
      generateNextAccountLabel('codex', [
        { driver: 'codex', label: 'codex-1' },
        { driver: 'codex', label: 'CODEX-2' },
        { driver: 'codex', label: 'work' },
      ]),
    ).toBe('codex-3');
  });

  it('fills gaps and respects extra taken labels', () => {
    expect(
      generateNextAccountLabel(
        'claude',
        [
          { driver: 'claude', label: 'claude-1' },
          { driver: 'claude', label: 'claude-3' },
        ],
        new Set(['claude-2']),
      ),
    ).toBe('claude-4');
  });
});

describe('validateSafeHttpUrl', () => {
  it('accepts valid https and http URLs', () => {
    expect(validateSafeHttpUrl('https://auth.openai.com/device?code=123')).toBe(
      'https://auth.openai.com/device?code=123',
    );
    expect(validateSafeHttpUrl('http://127.0.0.1:1455/callback')).toBe(
      'http://127.0.0.1:1455/callback',
    );
    expect(validateSafeHttpUrl('  https://example.com/login  ')).toBe('https://example.com/login');
  });

  it('rejects non-http protocols and malformed URLs', () => {
    expect(validateSafeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(validateSafeHttpUrl('data:text/html,<h1>x</h1>')).toBeNull();
    expect(validateSafeHttpUrl('file:///etc/passwd')).toBeNull();
    expect(validateSafeHttpUrl('/relative/path')).toBeNull();
    expect(validateSafeHttpUrl('not a url')).toBeNull();
    expect(validateSafeHttpUrl('')).toBeNull();
    expect(validateSafeHttpUrl(null)).toBeNull();
    expect(validateSafeHttpUrl(undefined)).toBeNull();
  });
});

describe('ACCOUNT_LABEL_REGEX', () => {
  it('validates allowed account labels', () => {
    expect(ACCOUNT_LABEL_REGEX.test('codex-1')).toBe(true);
    expect(ACCOUNT_LABEL_REGEX.test('work_team')).toBe(true);
    expect(ACCOUNT_LABEL_REGEX.test('A')).toBe(true);
    expect(ACCOUNT_LABEL_REGEX.test('')).toBe(false);
    expect(ACCOUNT_LABEL_REGEX.test('-leading')).toBe(false);
    expect(ACCOUNT_LABEL_REGEX.test('has space')).toBe(false);
    expect(ACCOUNT_LABEL_REGEX.test('a'.repeat(33))).toBe(false);
  });
});
