import { describe, expect, it } from 'vitest';
import { NdjsonStreamParser, estimateHeuristicUsage } from '../../src/core/ndjson-parser.js';
import type { BridgeStreamEvent } from '../../src/core/types.js';
import { agyDriver } from '../../src/drivers/agy.js';
import { claudeDriver } from '../../src/drivers/claude.js';
import { codexDriver } from '../../src/drivers/codex.js';
import { geminiDriver } from '../../src/drivers/gemini.js';
import { opencodeDriver } from '../../src/drivers/opencode.js';

function feedSplit(
  parser: NdjsonStreamParser,
  input: string,
  chunkSize: number,
): BridgeStreamEvent[] {
  const buf = Buffer.from(input, 'utf8');
  const events: BridgeStreamEvent[] = [];
  for (let i = 0; i < buf.length; i += chunkSize) {
    events.push(...parser.push(buf.subarray(i, Math.min(i + chunkSize, buf.length))));
  }
  events.push(...parser.flush());
  return events;
}

describe('NdjsonStreamParser & 5 driver mappers', () => {
  it('parses agy stream-json split across UTF-8 bytes without duplicating summary text', () => {
    const raw = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'reasoning_delta', text: 'suy nghĩ' }),
      JSON.stringify({ type: 'text_delta', text: 'Xin chào ' }),
      JSON.stringify({ type: 'text_delta', text: 'thế giới!' }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Xin chào thế giới!' }] },
      }),
      JSON.stringify({
        type: 'result',
        result: 'Xin chào thế giới!',
        usage: { input_tokens: 10, output_tokens: 6 },
      }),
    ].join('\n');

    const parser = new NdjsonStreamParser(agyDriver, 'auto');
    const events = feedSplit(parser, raw, 3);
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    const reasoning = events
      .filter((e) => e.type === 'reasoning_delta')
      .map((e) => e.text)
      .join('');

    expect(text).toBe('Xin chào thế giới!');
    expect(reasoning).toBe('suy nghĩ');
    expect(parser.getState().inputTokens).toBe(10);
    expect(parser.getState().outputTokens).toBe(6);
  });

  it('parses claude stream-json events and merges usage from message_start + result', () => {
    const raw = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { usage: { input_tokens: 20 } } },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Alpha ' } },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Beta' } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Alpha Beta' }] },
      }),
      JSON.stringify({ type: 'result', usage: { input_tokens: 20, output_tokens: 9 } }),
    ].join('\n');

    const parser = new NdjsonStreamParser(claudeDriver, 'auto');
    const events = feedSplit(parser, raw, 5);
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(text).toBe('Alpha Beta');
    expect(parser.getState().inputTokens).toBe(20);
    expect(parser.getState().outputTokens).toBe(9);
  });

  it('parses gemini stream-json and ignores user role echoes', () => {
    const raw = [
      JSON.stringify({ type: 'init' }),
      JSON.stringify({ type: 'message', role: 'user', content: 'echo should be ignored' }),
      JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Tiếng ' }),
      JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Việt' }),
      JSON.stringify({
        type: 'result',
        status: 'success',
        response: 'Tiếng Việt',
        stats: { input_tokens: 7, output_tokens: 4 },
      }),
    ].join('\n');

    const parser = new NdjsonStreamParser(geminiDriver, 'auto');
    const events = feedSplit(parser, raw, 4);
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(text).toBe('Tiếng Việt');
    expect(parser.getState().inputTokens).toBe(7);
    expect(parser.getState().outputTokens).toBe(4);
  });

  it('parses codex json events including reasoning and agent_message fallback', () => {
    const raw = [
      JSON.stringify({ type: 'thread.started' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'plan' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done!' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 18, output_tokens: 3 } }),
    ].join('\n');

    const parser = new NdjsonStreamParser(codexDriver, 'auto');
    const events = feedSplit(parser, raw, 6);
    expect(
      events
        .filter((e) => e.type === 'reasoning_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('plan');
    expect(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('Done!');
    expect(parser.getState().inputTokens).toBe(18);
    expect(parser.getState().outputTokens).toBe(3);
  });

  it('parses opencode json events and step_finish token stats', () => {
    const raw = [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'text', part: { text: 'Open' } }),
      JSON.stringify({ type: 'text', part: { text: 'Code' } }),
      JSON.stringify({ type: 'step_finish', part: { tokens: { input: 13, output: 5 } } }),
    ].join('\n');

    const parser = new NdjsonStreamParser(opencodeDriver, 'auto');
    const events = feedSplit(parser, raw, 2);
    expect(
      events
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('OpenCode');
    expect(parser.getState().inputTokens).toBe(13);
    expect(parser.getState().outputTokens).toBe(5);
  });

  it('falls back to plain-text preserving newlines and bare JSON primitives', () => {
    const parser = new NdjsonStreamParser(agyDriver, 'auto');
    const events = feedSplit(parser, '42\ntrue\nXin chào!', 3);
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(text).toBe('42\ntrue\nXin chào!');
  });

  it('emits raw UTF-8 chunks immediately in text outputMode', () => {
    const parser = new NdjsonStreamParser(agyDriver, 'text');
    const events = feedSplit(parser, '{"not":"event"}\nhello', 4);
    const text = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(text).toBe('{"not":"event"}\nhello');
  });

  it('estimates heuristic usage as ceil(chars / 4)', () => {
    expect(estimateHeuristicUsage(0, 0)).toEqual({ promptTokens: 0, completionTokens: 0 });
    expect(estimateHeuristicUsage(5, 9)).toEqual({ promptTokens: 2, completionTokens: 3 });
  });
});
