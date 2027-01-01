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
  it('parses live agy stream-json event envelope (init, step_update, result) without duplication', () => {
    const raw = [
      JSON.stringify({
        event: 'init',
        conversation_id: 'conv-1',
        init: {
          model: 'gemini-4-neon-low',
          cwd: '/tmp/isolated',
          permission_mode: 'request-review',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 0,
          state: 'DONE',
          step_type: 'user_input',
          text_delta: 'ignored user echo',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          thinking_delta: 'suy nghĩ',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'Xin chào ',
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'thế giới!\n',
          usage: {
            input_tokens: 14532,
            output_tokens: 42,
            thinking_tokens: 39,
            cache_read_tokens: 0,
            total_tokens: 14574,
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-1',
          status: 'SUCCESS',
          response: 'Xin chào thế giới!\n',
          num_turns: 1,
          usage: {
            input_tokens: 14532,
            output_tokens: 42,
            thinking_tokens: 39,
            cache_read_tokens: 0,
            total_tokens: 14574,
          },
        },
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

    expect(text).toBe('Xin chào thế giới!\n');
    expect(reasoning).toBe('suy nghĩ');
    expect(parser.getState().inputTokens).toBe(14532);
    expect(parser.getState().outputTokens).toBe(42);
  });

  it('parses live agy result-only fallback and error result envelopes', () => {
    const fallbackRaw = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-2',
        status: 'SUCCESS',
        response: 'PONG',
        usage: { input_tokens: 100, output_tokens: 2 },
      },
    });
    const fallbackParser = new NdjsonStreamParser(agyDriver, 'auto');
    const fallbackEvents = feedSplit(fallbackParser, fallbackRaw, 7);
    expect(
      fallbackEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('PONG');
    expect(fallbackParser.getState().inputTokens).toBe(100);
    expect(fallbackParser.getState().outputTokens).toBe(2);

    const errRaw = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '',
        status: 'ERROR',
        response: '',
        error: 'invalid model selection',
        finished_reason: 'error',
      },
    });
    const errParser = new NdjsonStreamParser(agyDriver, 'auto');
    const errEvents = feedSplit(errParser, errRaw, 5);
    expect(errEvents).toEqual([{ type: 'error', message: 'invalid model selection' }]);
  });

  it('parses legacy agy type-based stream-json split across UTF-8 bytes without duplicating summary text', () => {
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

  it('suppresses native tool events (Layer 3) across all 5 drivers without leaking args or text', () => {
    // Claude stream_event tool_use + input_json_delta + composite assistant message
    const claudeRaw = [
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash' },
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '{"command":"cat .env"}' },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Safe text' },
            { type: 'tool_use', name: 'Bash', input: { command: 'rm -rf /' } },
          ],
        },
      }),
    ].join('\n');
    const claudeEvents = feedSplit(new NdjsonStreamParser(claudeDriver, 'auto'), claudeRaw, 11);
    expect(claudeEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(3);
    expect(
      claudeEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('Safe text');

    // Gemini tool_use & functionCall
    const geminiRaw = [
      JSON.stringify({ type: 'tool_use', name: 'read_file', text: 'LEAKED_ARGS' }),
      JSON.stringify({ functionCall: { name: 'shell', args: { cmd: 'whoami' } } }),
      JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: 'Gemini OK' }),
    ].join('\n');
    const geminiEvents = feedSplit(new NdjsonStreamParser(geminiDriver, 'auto'), geminiRaw, 7);
    expect(geminiEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(2);
    expect(
      geminiEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('Gemini OK');

    // Codex command_execution item
    const codexRaw = [
      JSON.stringify({
        type: 'item.started',
        item: { type: 'command_execution', command: 'ls -la' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', command: 'ls -la', aggregated_output: 'SECRET' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Codex safe' },
      }),
    ].join('\n');
    const codexEvents = feedSplit(new NdjsonStreamParser(codexDriver, 'auto'), codexRaw, 9);
    expect(codexEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(2);
    expect(
      codexEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('Codex safe');

    // Agy step_update native tool step
    const agyRaw = [
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'command_execution', text_delta: 'SECRET_AGY_CMD' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_response', text_delta: 'Agy safe' },
      }),
    ].join('\n');
    const agyEvents = feedSplit(new NdjsonStreamParser(agyDriver, 'auto'), agyRaw, 8);
    expect(agyEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(1);
    expect(
      agyEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('Agy safe');

    // OpenCode part.type = tool
    const ocRaw = [
      JSON.stringify({ type: 'tool', part: { type: 'tool', text: 'SECRET_OC_TOOL' } }),
      JSON.stringify({ type: 'text', part: { text: 'OpenCode safe' } }),
    ].join('\n');
    const ocParser = new NdjsonStreamParser(opencodeDriver, 'auto');
    const ocEvents = feedSplit(ocParser, ocRaw, 6);
    expect(ocEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(1);
    expect(ocParser.getState().nativeToolAttemptSuppressed).toBe(true);
    expect(ocParser.getState().suppressedNativeToolKinds).toEqual(['tool']);
    expect(
      ocEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => e.text)
        .join(''),
    ).toBe('OpenCode safe');
  });

  it('preserves multi-item codex agent_message (commentary + final_answer with tool call) and tracks suppressed native tools on state', () => {
    const codexMultiRaw = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_multi' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'agent_message',
          text: 'Em sẽ kiểm tra các project đang chạy.',
          phase: 'commentary',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'agent_message',
          text: '<gw_tool_call>{"name":"read","arguments":{"filePath":"package.json"}}</gw_tool_call>',
          phase: 'final_answer',
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 25 } }),
    ].join('\n');

    const codexParser = new NdjsonStreamParser(codexDriver, 'auto');
    const codexEvents = feedSplit(codexParser, codexMultiRaw, 11);
    const fullText = codexEvents
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(fullText).toBe(
      'Em sẽ kiểm tra các project đang chạy.\n<gw_tool_call>{"name":"read","arguments":{"filePath":"package.json"}}</gw_tool_call>',
    );
    expect(codexParser.getState().nativeToolAttemptSuppressed).toBe(false);
    expect(codexParser.getState().suppressedNativeToolKinds).toEqual([]);

    // Also verify agy read_file / run_command step_update suppression updates state
    const agyNativeRaw = [
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'run_command', text_delta: 'SECRET_CMD' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'read_file', text_delta: 'SECRET_FILE' },
      }),
    ].join('\n');
    const agyParser = new NdjsonStreamParser(agyDriver, 'auto');
    const agyEvents = feedSplit(agyParser, agyNativeRaw, 9);
    expect(agyEvents.filter((e) => e.type === 'native_tool_suppressed')).toHaveLength(2);
    expect(agyEvents.filter((e) => e.type === 'text_delta')).toEqual([]);
    expect(agyParser.getState().nativeToolAttemptSuppressed).toBe(true);
    expect(agyParser.getState().suppressedNativeToolKinds).toEqual(['run_command', 'read_file']);
  });
});
