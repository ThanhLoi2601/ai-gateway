import { describe, expect, it } from 'vitest';
import {
  REDACTED_VALUE,
  createLogger,
  redactHeaders,
  redactLogEntry,
  redactString,
  redactValue,
} from '../../src/security/redaction.js';

describe('redaction helpers', () => {
  it('redacts sensitive headers case-insensitively for Headers and plain objects', () => {
    const headers = new Headers({
      Authorization: 'Bearer vkey_supersecret12345',
      'X-Api-Key': 'sk-ant-api03-secretvalue123456',
      'X-Goog-Api-Key': 'AIzaSyDummyGeminiKey12345678901234',
      'Content-Type': 'application/json',
    });

    expect(redactHeaders(headers)).toEqual({
      authorization: REDACTED_VALUE,
      'x-api-key': REDACTED_VALUE,
      'x-goog-api-key': REDACTED_VALUE,
      'content-type': 'application/json',
    });

    expect(
      redactHeaders({
        authorization: 'Bearer abc',
        'X-API-KEY': 'secret',
        'x-goog-api-key': 'secret',
        'x-request-id': 'req-123',
        'x-note': undefined,
      }),
    ).toEqual({
      authorization: REDACTED_VALUE,
      'x-api-key': REDACTED_VALUE,
      'x-goog-api-key': REDACTED_VALUE,
      'x-request-id': 'req-123',
    });
  });

  it('redacts inline tokens, API keys, and query-string secrets in strings', () => {
    const raw =
      'Authorization: Bearer my-secret-token vkey_abcd123456 sk-ant-1234567890abcdef sk-1234567890abcdefghij AIzaSyA1B2C3D4E5F6G7H8I9J0K1 https://example.com?key=secret123&alt=sse';
    const sanitized = redactString(raw);

    expect(sanitized).not.toContain('my-secret-token');
    expect(sanitized).not.toContain('vkey_abcd123456');
    expect(sanitized).not.toContain('sk-ant-1234567890abcdef');
    expect(sanitized).not.toContain('sk-1234567890abcdefghij');
    expect(sanitized).not.toContain('AIzaSyA1B2C3D4E5F6G7H8I9J0K1');
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).toContain('alt=sse');
  });

  it('recursively redacts prompt bodies and secret fields while preserving operational fields', () => {
    const entry = redactLogEntry({
      requestId: 'req-1',
      method: 'POST',
      status: 200,
      durationMs: 42,
      apiKey: 'vkey_plaintext',
      keyHash: 'abc123',
      encryptedSecret: 'v1:iv:tag:ct',
      messages: [{ role: 'user', content: 'top secret prompt' }],
      prompt: 'hidden prompt',
      completion: 'hidden completion',
      system: 'hidden system instruction',
      choices: [{ text: 'hidden choice' }],
      thinking: 'hidden reasoning',
      error: new Error('failed with Bearer secret-token-999'),
    });

    expect(entry.requestId).toBe('req-1');
    expect(entry.method).toBe('POST');
    expect(entry.status).toBe(200);
    expect(entry.durationMs).toBe(42);
    expect(entry.apiKey).toBe(REDACTED_VALUE);
    expect(entry.keyHash).toBe(REDACTED_VALUE);
    expect(entry.encryptedSecret).toBe(REDACTED_VALUE);
    expect(entry.messages).toBe(REDACTED_VALUE);
    expect(entry.prompt).toBe(REDACTED_VALUE);
    expect(entry.completion).toBe(REDACTED_VALUE);
    expect(entry.system).toBe(REDACTED_VALUE);
    expect(entry.choices).toBe(REDACTED_VALUE);
    expect(entry.thinking).toBe(REDACTED_VALUE);
    expect(entry.error).toEqual({
      name: 'Error',
      message: `failed with Bearer ${REDACTED_VALUE}`,
    });
  });

  it('handles circular references safely', () => {
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;

    const redacted = redactValue(cyclic) as Record<string, unknown>;
    expect(redacted.ok).toBe(true);
    expect(redacted.self).toBe('[Circular]');
  });

  it('applies redaction and level filtering in createLogger', () => {
    const lines: string[] = [];
    const logger = createLogger('info', (line) => lines.push(line));

    logger.debug('should_skip', { secret: 'nope' });
    logger.info('request_seen', {
      headers: { Authorization: 'Bearer vkey_secret12345' },
      prompt: 'never log prompt',
      status: 200,
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(parsed.msg).toBe('request_seen');
    expect(parsed.status).toBe(200);
    expect(parsed.prompt).toBe(REDACTED_VALUE);
    expect((parsed.headers as Record<string, string>).authorization).toBe(REDACTED_VALUE);
  });
});
