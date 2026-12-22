import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createAnthropicSseReadableStream,
  estimateAnthropicInputTokens,
  parseAnthropicMessagesRequest,
  serializeAnthropicMessageResponse,
  serializeAnthropicSse,
  validateAnthropicCountTokensRequest,
  validateAnthropicFastPathRequest,
} from '../../src/adapters/inbound/anthropic-messages.js';
import { AnthropicSseUsageTap } from '../../src/core/anthropic-passthrough.js';
import type { CanonicalStreamEvent } from '../../src/core/canonical.js';
import { GatewayError } from '../../src/core/errors.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/anthropic-inbound',
);

function readFixture(name: string): string {
  return readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed) {
      continue;
    }
    let event = '';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    frames.push({
      event,
      data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
    });
  }
  return frames;
}

async function* yieldEvents(events: CanonicalStreamEvent[]): AsyncIterable<CanonicalStreamEvent> {
  for (const event of events) {
    yield event;
  }
}

describe('Anthropic inbound adapter (golden fixtures & strict SSE state machine)', () => {
  it('parses full Anthropic request into CanonicalRequest preserving cache_control, thinking+signature, tool_use/tool_result split, images, tools, and tool_choice', () => {
    const raw = JSON.parse(readFixture('request-full.json')) as Record<string, unknown>;
    const parsed = parseAnthropicMessagesRequest(raw, 'req-ant-1');

    expect(parsed.requestedModel).toBe('claude-sonnet-4-5');
    const req = parsed.canonicalRequest;
    expect(req.requestId).toBe('req-ant-1');
    expect(req.stream).toBe(true);
    expect(req.maxTokens).toBe(2048);
    expect(req.temperature).toBe(0.2);
    expect(req.topP).toBe(0.9);
    expect(req.stopSequences).toEqual(['DONE']);
    expect(req.toolChoice).toEqual({ type: 'tool', name: 'get_weather' });
    expect(req.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Look up current weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ]);
    expect(req.metadata?.vendorExtensions).toEqual({
      thinking: { type: 'enabled', budget_tokens: 1024 },
      metadata: { user_id: 'user-123' },
    });

    // system + user + assistant + tool + trailing user
    expect(req.messages).toHaveLength(5);
    expect(req.messages[0]).toEqual({
      role: 'system',
      content: [
        {
          type: 'text',
          text: 'You are a helpful coding assistant.',
          cacheControl: { type: 'ephemeral' },
        },
        {
          type: 'text',
          text: 'Answer concisely.',
        },
      ],
    });
    expect(req.messages[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Check the weather and describe these images.',
          cacheControl: { type: 'ephemeral' },
        },
        {
          type: 'image_url',
          url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
        },
        {
          type: 'image_url',
          url: 'https://example.com/sky.jpg',
        },
      ],
    });
    expect(req.messages[2]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: 'I should call get_weather for Hanoi.',
          signature: 'sig_prev_turn_001',
        },
        {
          type: 'tool_use',
          id: 'toolu_weather_1',
          name: 'get_weather',
          input: { city: 'Hanoi' },
        },
      ],
    });
    expect(req.messages[3]).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolUseId: 'toolu_weather_1',
          toolName: 'get_weather',
          content: 'Timeout from station A.\nPlease retry shortly.',
          isError: true,
        },
      ],
    });
    expect(req.messages[4]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Summarize what happened.' }],
    });
  });

  it('supports string system/content, tool_choice variants, passthrough fields, and validates bad payloads', () => {
    const fast = validateAnthropicFastPathRequest({
      model: 'claude-sonnet-4-5',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
      custom_beta_field: { enabled: true },
    });
    expect(fast.stream).toBe(false);
    expect(fast.rawPayload.custom_beta_field).toEqual({ enabled: true });

    const countValidated = validateAnthropicCountTokensRequest({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(countValidated.requestedModel).toBe('claude-sonnet-4-5');

    for (const [rawChoice, expected] of [
      [{ type: 'auto' }, 'auto'],
      [{ type: 'any' }, 'required'],
      [{ type: 'none' }, 'none'],
    ] as const) {
      const p = parseAnthropicMessagesRequest(
        {
          model: 'smart',
          max_tokens: 64,
          system: 'Be brief',
          tool_choice: rawChoice,
          messages: [{ role: 'user', content: 'hi' }],
          extra_anthropic_key: 'kept',
        },
        'req-choice',
      );
      expect(p.canonicalRequest.toolChoice).toBe(expected);
      expect(p.canonicalRequest.messages[0]).toEqual({
        role: 'system',
        content: [{ type: 'text', text: 'Be brief' }],
      });
    }

    expect(() =>
      validateAnthropicFastPathRequest({ model: '', max_tokens: 10, messages: [] }),
    ).toThrow(GatewayError);
    expect(() =>
      validateAnthropicFastPathRequest({
        model: 'claude-sonnet-4-5',
        max_tokens: 0,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).toThrow(GatewayError);
    expect(() =>
      parseAnthropicMessagesRequest(
        {
          model: 'claude-sonnet-4-5',
          max_tokens: 10,
          messages: [],
        },
        'req-bad',
      ),
    ).toThrow(GatewayError);
  });

  it('serializes non-stream CanonicalResponse including thinking+signature, text, tool_use, all stop_reasons, and cache tokens', () => {
    const cases: Array<['stop' | 'length' | 'tool_calls' | 'content_filter' | 'error', string]> = [
      ['stop', 'end_turn'],
      ['length', 'max_tokens'],
      ['tool_calls', 'tool_use'],
      ['content_filter', 'refusal'],
      ['error', 'end_turn'],
    ];

    for (const [canonicalReason, expectedStopReason] of cases) {
      const serialized = serializeAnthropicMessageResponse(
        {
          id: 'resp_1',
          model: 'upstream-model',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig_123' },
            { type: 'text', text: 'Done.' },
            { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'test' } },
          ],
          finishReason: canonicalReason,
          usage: {
            inputTokens: 100,
            outputTokens: 25,
            cacheWriteTokens: 50,
            cacheReadTokens: 30,
          },
        },
        'smart',
      );
      expect(serialized).toEqual({
        id: 'resp_1',
        type: 'message',
        role: 'assistant',
        model: 'smart',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig_123' },
          { type: 'text', text: 'Done.' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'test' } },
        ],
        stop_reason: expectedStopReason,
        stop_sequence: null,
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_creation_input_tokens: 50,
          cache_read_input_tokens: 30,
        },
      });
    }
  });

  it('enforces strict Anthropic SSE block sequencing (thinking -> text -> tool_use -> tool_use -> stop)', async () => {
    const events: CanonicalStreamEvent[] = [
      { type: 'message_start', id: 'msg_seq_1', model: 'gemini-2.5-pro' },
      { type: 'reasoning_delta', text: 'Step 1. ' },
      { type: 'reasoning_delta', text: '', signature: 'sig_abc' },
      { type: 'text_delta', text: 'Calling tools now.' },
      { type: 'tool_call_start', index: 0, id: 'call_1', name: 'get_weather' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"city":"Hanoi"}' },
      { type: 'tool_call_end', index: 0 },
      { type: 'tool_call_start', index: 1, id: 'call_2', name: 'get_time' },
      { type: 'tool_call_delta', index: 1, argumentsDelta: '{"tz":"ICT"}' },
      // Intentionally omit tool_call_end for index 1 to ensure serializer closes it cleanly.
      {
        type: 'usage',
        usage: { inputTokens: 88, outputTokens: 34, cacheReadTokens: 12 },
      },
      { type: 'done', finishReason: 'tool_calls' },
    ];

    let raw = '';
    for await (const chunk of serializeAnthropicSse(yieldEvents(events), {
      requestId: 'req-seq-1',
      model: 'smart',
    })) {
      raw += chunk;
    }

    const frames = parseSseFrames(raw);
    expect(frames.map((f) => f.event)).toEqual([
      'message_start',
      'content_block_start', // idx 0 thinking
      'content_block_delta', // thinking_delta
      'content_block_delta', // signature_delta
      'content_block_stop', // idx 0
      'content_block_start', // idx 1 text
      'content_block_delta', // text_delta
      'content_block_stop', // idx 1
      'content_block_start', // idx 2 tool_use call_1
      'content_block_delta', // input_json_delta
      'content_block_stop', // idx 2
      'content_block_start', // idx 3 tool_use call_2
      'content_block_delta', // input_json_delta
      'content_block_stop', // idx 3 closed before message_delta
      'message_delta',
      'message_stop',
    ]);

    // Verify strict state machine invariant: no block opens while another is open.
    let openBlockIndex: number | null = null;
    let expectedIndex = 0;
    for (const frame of frames) {
      if (frame.event === 'content_block_start') {
        expect(openBlockIndex).toBeNull();
        expect(frame.data.index).toBe(expectedIndex);
        openBlockIndex = expectedIndex;
        expectedIndex += 1;
      } else if (frame.event === 'content_block_delta') {
        expect(frame.data.index).toBe(openBlockIndex);
      } else if (frame.event === 'content_block_stop') {
        expect(frame.data.index).toBe(openBlockIndex);
        openBlockIndex = null;
      } else if (frame.event === 'message_delta') {
        expect(openBlockIndex).toBeNull();
      }
    }

    const messageDelta = frames.find((f) => f.event === 'message_delta');
    expect(messageDelta?.data).toEqual({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 34, cache_read_input_tokens: 12 },
    });
  });

  it('emits Anthropic event: error without message_stop on mid-stream error', async () => {
    const events: CanonicalStreamEvent[] = [
      { type: 'message_start', id: 'msg_err_1', model: 'gpt-4.1' },
      { type: 'text_delta', text: 'Partial output' },
      { type: 'error', code: 'upstream_overloaded', message: 'Backend overloaded' },
    ];

    let raw = '';
    for await (const chunk of serializeAnthropicSse(yieldEvents(events), {
      requestId: 'req-err-1',
      model: 'smart',
    })) {
      raw += chunk;
    }

    const frames = parseSseFrames(raw);
    expect(frames.map((f) => f.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'error',
    ]);
    expect(frames[3]?.data).toEqual({
      type: 'error',
      error: {
        type: 'overloaded_error',
        message: 'Backend overloaded',
      },
    });
  });

  it('does NOT emit fake message_stop on client abort and tears down upstream iterator', async () => {
    const controller = new AbortController();
    let iteratorReturned = false;

    const events: AsyncIterable<CanonicalStreamEvent> = {
      [Symbol.asyncIterator]: () => {
        let step = 0;
        return {
          async next() {
            step += 1;
            if (step === 1) {
              return {
                value: { type: 'message_start', id: 'msg_abort_1', model: 'gpt-4.1' },
                done: false,
              };
            }
            if (step === 2) {
              return { value: { type: 'text_delta', text: 'Hi' }, done: false };
            }
            controller.abort();
            return { value: { type: 'text_delta', text: 'Should not appear' }, done: false };
          },
          async return() {
            iteratorReturned = true;
            return { value: undefined, done: true };
          },
        };
      },
    };

    const stream = createAnthropicSseReadableStream(events, {
      requestId: 'req-abort-1',
      model: 'smart',
      signal: controller.signal,
    });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      out += decoder.decode(value, { stream: true });
    }

    expect(out).toContain('message_start');
    expect(out).toContain('Hi');
    expect(out).not.toContain('Should not appear');
    expect(out).not.toContain('message_stop');
    expect(iteratorReturned).toBe(true);
  });

  it('extracts cache tokens and ttft across arbitrary UTF-8 byte splits in AnthropicSseUsageTap and detects pre-first-byte errors', () => {
    const fixture = readFixture('passthrough-thinking-cache.sse');
    const bytes = new TextEncoder().encode(fixture);
    const tap = new AnthropicSseUsageTap();

    const chunkSizes = [1, 2, 3, 5, 1];
    let offset = 0;
    let i = 0;
    let t = 1000;
    while (offset < bytes.byteLength) {
      const size = chunkSizes[i % chunkSizes.length] ?? 3;
      tap.feed(bytes.subarray(offset, offset + size), t);
      offset += size;
      i += 1;
      t += 1;
    }
    tap.finish(t);

    expect(tap.sawMessageStart).toBe(true);
    expect(tap.sawContent).toBe(true);
    expect(tap.sawError).toBe(false);
    expect(tap.firstTokenAtMs).not.toBeNull();
    expect(tap.usage).toEqual({
      inputTokens: 140,
      outputTokens: 42,
      cacheWriteTokens: 320,
      cacheReadTokens: 95,
    });

    const errTap = new AnthropicSseUsageTap();
    errTap.feed(
      new TextEncoder().encode(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
      ),
      500,
    );
    expect(errTap.sawError).toBe(true);
    expect(errTap.sawMessageStart).toBe(false);
    expect(errTap.sawContent).toBe(false);
  });

  it('computes deterministic local input token heuristic', () => {
    const payload: Record<string, unknown> = {
      system: '12345678', // 8 chars
      messages: [
        { role: 'user', content: 'abcd' }, // 4 chars
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '1234' }, // 4 chars
            { type: 'tool_use', name: 'fn', input: { a: 1 } }, // 2 + 7 = 9 chars
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ok' }] }], // 2 chars
        },
      ],
      tools: [
        {
          name: 'fn', // 2 chars
          description: 'desc', // 4 chars
          input_schema: { type: 'object' }, // 17 chars
        },
      ],
    };

    const totalChars =
      8 +
      4 +
      4 +
      2 +
      JSON.stringify({ a: 1 }).length +
      2 +
      2 +
      4 +
      JSON.stringify({ type: 'object' }).length;
    expect(estimateAnthropicInputTokens(payload)).toBe(Math.ceil(totalChars / 4) + 3 * 4);
  });
});
