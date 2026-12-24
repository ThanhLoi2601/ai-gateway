import { describe, expect, it } from 'vitest';
import { formatPromptForStdin } from '../../src/core/prompt-formatter.js';

describe('formatPromptForStdin', () => {
  it('passes a single user turn directly without XML wrapper', () => {
    const result = formatPromptForStdin([{ role: 'user', content: 'Hello world!' }]);
    expect(result.prompt).toBe('Hello world!');
    expect(result.promptChars).toBe('Hello world!'.length);
  });

  it('wraps system and developer messages plus multi-turn conversation', () => {
    const result = formatPromptForStdin([
      { role: 'system', content: 'Be brief.' },
      { role: 'developer', content: 'Use Vietnamese.' },
      { role: 'user', content: 'Chào bạn' },
      { role: 'assistant', content: 'Chào bạn! Tôi giúp gì được?' },
      { role: 'user', content: 'Tóm tắt HTTP 429' },
    ]);

    expect(result.prompt).toContain('<system>\nBe brief.\n\nUse Vietnamese.\n</system>');
    expect(result.prompt).toContain('<conversation>');
    expect(result.prompt).toContain('<turn role="user">\nChào bạn\n</turn>');
    expect(result.prompt).toContain(
      '<turn role="assistant">\nChào bạn! Tôi giúp gì được?\n</turn>',
    );
    expect(result.prompt).toContain('<turn role="user">\nTóm tắt HTTP 429\n</turn>');
    expect(result.prompt).toContain(
      'Respond concisely to the latest user turn as the assistant. Do not inspect files or run tools.',
    );
    expect(result.promptChars).toBe(result.prompt.length);
  });

  it('wraps a single user turn when preceded by a system message', () => {
    const result = formatPromptForStdin([
      { role: 'system', content: 'JSON only' },
      { role: 'user', content: 'Return ok' },
    ]);
    expect(result.prompt).toContain('<system>\nJSON only\n</system>');
    expect(result.prompt).toContain('<turn role="user">\nReturn ok\n</turn>');
  });
});
