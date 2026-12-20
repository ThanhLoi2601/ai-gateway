import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { serializeOpenAIChatStream } from '../../src/adapters/inbound/openai-chat.js';
import {
  ANTHROPIC_VERSION,
  AnthropicUpstreamAdapter,
  buildAnthropicHeaders,
  buildAnthropicRequestBody,
} from '../../src/adapters/upstream/anthropic.js';
import type { ProviderConfig } from '../../src/config/schema.js';
import type { CanonicalStreamEvent } from '../../src/core/canonical.js';
import { GatewayError, classifyRetryability } from '../../src/core/errors.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/anthropic',
);

function readFixture(name: string): string {
  return readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function makeByteSplitStream(text: string, chunkSizes: number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let sizeIdx = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const size = chunkSizes[sizeIdx % chunkSizes.length] ?? 7;
      sizeIdx += 1;
      const slice = bytes.subarray(offset, offset + size);
      offset += slice.byteLength;
      controller.enqueue(slice);
    },
  });
}

const DEFAULT_SERVER_CONFIG = {
  requestTimeoutMs: 10000,
  connectTimeoutMs: 5000,
  defaultMaxTokens: 4096,
};

const ANTHROPIC_PROVIDER: ProviderConfig = {
  type: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  defaultHeaders: {
    'x-api-key': 'should-be-overridden',
    'anthropic-version': '1999-01-01',
    'content-type': 'text/plain',
    'x-custom-trace': 'trace-123',
  },
  keys: [{ label: 'primary', apiKey: 'sk-ant-api03-test-secret-key-123456' }],
};

describe('AnthropicUpstreamAdapter (golden fixtures)', () => {
  const adapter = new AnthropicUpstreamAdapter();

  it('1. handles non-stream text with thinking+signature, cache tokens, defaultMaxTokens, system cache_control, and header deduplication', async () => {
    const fixtureText = readFixture('non-stream-text.json');
    let capturedUrl = '';
    let capturedHeaders = new Headers();
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(fixtureText, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const res = await adapter.invoke(
      {
        requestId: 'ant-text-1',
        model: 'claude-sonnet-4-5',
        messages: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                text: 'System rule 1.',
                cacheControl: { type: 'ephemeral' },
              },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'First user line' }] },
          { role: 'user', content: [{ type: 'text', text: 'Second user line' }] },
          {
            role: 'system',
            content: [{ type: 'text', text: 'System rule 2.' }],
          },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'unsigned draft omitted' },
              { type: 'text', text: 'Part A ' },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'signed thought', signature: 'sig_prev_1' },
              { type: 'text', text: 'Part B' },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'Say hi in Vietnamese.' }] },
        ],
        stream: false,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-api03-test-secret-key-123456' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
      },
    );

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    expect(capturedHeaders.get('x-api-key')).toBe('sk-ant-api03-test-secret-key-123456');
    expect(capturedHeaders.get('anthropic-version')).toBe(ANTHROPIC_VERSION);
    expect(capturedHeaders.get('content-type')).toBe('application/json');
    expect(capturedHeaders.get('x-custom-trace')).toBe('trace-123');
    expect(Array.from(capturedHeaders.keys()).filter((k) => k === 'x-api-key')).toHaveLength(1);

    expect(capturedBody.max_tokens).toBe(4096);
    expect(capturedBody.stream).toBe(false);
    expect(capturedBody.system).toEqual([
      { type: 'text', text: 'System rule 1.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'System rule 2.' },
    ]);

    const normalizedMessages = capturedBody.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(normalizedMessages).toHaveLength(3);
    expect(normalizedMessages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'First user line' },
        { type: 'text', text: 'Second user line' },
      ],
    });
    expect(normalizedMessages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Part A ' },
        { type: 'thinking', thinking: 'signed thought', signature: 'sig_prev_1' },
        { type: 'text', text: 'Part B' },
      ],
    });
    expect(normalizedMessages[2]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Say hi in Vietnamese.' }],
    });

    expect(res.id).toBe('msg_ant_text_001');
    expect(res.finishReason).toBe('stop');
    expect(res.content).toEqual([
      {
        type: 'thinking',
        thinking: 'The user wants a concise Vietnamese greeting.',
        signature: 'sig_ant_opaque_abc123',
      },
      {
        type: 'text',
        text: 'Xin chào! Tôi là Claude, sẵn sàng hỗ trợ bạn.',
      },
    ]);
    expect(res.usage).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      cacheReadTokens: 80,
      cacheWriteTokens: 200,
    });

    // Verify /v1 suffix handling in baseUrl
    const headersDirect = buildAnthropicHeaders(ANTHROPIC_PROVIDER, 'sk-ant-real', true);
    expect(headersDirect.get('x-api-key')).toBe('sk-ant-real');
    expect(headersDirect.get('accept')).toBe('text/event-stream');
  });

  it('2. streams SSE thinking+signature, multibyte UTF-8 text, and cache token accounting across byte splits', async () => {
    const sseFixture = readFixture('stream-text.sse');

    const stream = await adapter.invokeStream(
      {
        requestId: 'ant-stream-1',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Stream hi' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(makeByteSplitStream(sseFixture, [1, 2, 3, 5, 1]), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      },
    );

    const events: CanonicalStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events[0]).toEqual({
      type: 'message_start',
      id: 'msg_ant_stream_001',
      model: 'claude-sonnet-4-5-20250929',
    });
    expect(events).toContainEqual({ type: 'reasoning_delta', text: 'Đang suy nghĩ...' });
    expect(events).toContainEqual({
      type: 'reasoning_delta',
      text: '',
      signature: 'sig_stream_xyz789',
    });

    const text = events
      .filter((e): e is Extract<CanonicalStreamEvent, { type: 'text_delta' }> => {
        return e.type === 'text_delta';
      })
      .map((e) => e.text)
      .join('');
    expect(text).toBe('Xin chào thế giới 🚀!');

    expect(events).toContainEqual({
      type: 'usage',
      usage: {
        inputTokens: 90,
        outputTokens: 28,
        cacheReadTokens: 60,
        cacheWriteTokens: 150,
      },
    });
    expect(events[events.length - 1]).toEqual({ type: 'done', finishReason: 'stop' });
  });

  it('3. handles multi-turn parallel tool calling, toolIndex remapping, and consecutive tool_result merging', async () => {
    const turn1Json = readFixture('tool-calling-turn1.json');
    const turn1Sse = readFixture('tool-calling-turn1.sse');
    const turn2Json = readFixture('tool-calling-turn2.json');

    const turn1Res = await adapter.invoke(
      {
        requestId: 'ant-tool-1',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather & time?' }] }],
        tools: [
          {
            name: 'get_weather',
            description: 'Get weather',
            inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
          },
          {
            name: 'get_time',
            inputSchema: { type: 'object', properties: { timezone: { type: 'string' } } },
          },
        ],
        toolChoice: 'required',
        stream: false,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(turn1Json, { status: 200 }),
      },
    );

    expect(turn1Res.finishReason).toBe('tool_calls');
    expect(turn1Res.content).toEqual([
      { type: 'text', text: 'Let me check both weather and time.' },
      {
        type: 'tool_use',
        id: 'toolu_weather_1',
        name: 'get_weather',
        input: { city: 'Hanoi', unit: 'celsius' },
      },
      {
        type: 'tool_use',
        id: 'toolu_time_2',
        name: 'get_time',
        input: { timezone: 'Asia/Ho_Chi_Minh' },
      },
    ]);

    // Streaming parallel tool calls: block 0 is text, blocks 1 & 2 must remap to toolIndex 0 & 1
    const toolStream = await adapter.invokeStream(
      {
        requestId: 'ant-tool-stream',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather & time?' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(makeByteSplitStream(turn1Sse, [7, 11, 13]), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      },
    );
    const streamEvents: CanonicalStreamEvent[] = [];
    for await (const event of toolStream) {
      streamEvents.push(event);
    }

    expect(streamEvents).toContainEqual({
      type: 'tool_call_start',
      index: 0,
      id: 'toolu_s_1',
      name: 'get_weather',
    });
    expect(streamEvents).toContainEqual({
      type: 'tool_call_start',
      index: 1,
      id: 'toolu_s_2',
      name: 'get_time',
    });
    const weatherArgs = streamEvents
      .filter(
        (e): e is Extract<CanonicalStreamEvent, { type: 'tool_call_delta' }> =>
          e.type === 'tool_call_delta' && e.index === 0,
      )
      .map((e) => e.argumentsDelta)
      .join('');
    expect(JSON.parse(weatherArgs)).toEqual({ city: 'Hanoi' });
    expect(streamEvents).toContainEqual({ type: 'tool_call_end', index: 0 });
    expect(streamEvents).toContainEqual({ type: 'tool_call_end', index: 1 });
    expect(streamEvents[streamEvents.length - 1]).toEqual({
      type: 'done',
      finishReason: 'tool_calls',
    });

    // Verify consecutive tool messages + trailing user message merge into one user message
    let turn2Body: Record<string, unknown> = {};
    const turn2Res = await adapter.invoke(
      {
        requestId: 'ant-tool-2',
        model: 'claude-sonnet-4-5',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Weather & time?' }] },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_weather_1',
                name: 'get_weather',
                input: { city: 'Hanoi' },
              },
              {
                type: 'tool_use',
                id: 'toolu_time_2',
                name: 'get_time',
                input: { timezone: 'Asia/Ho_Chi_Minh' },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              { type: 'tool_result', toolUseId: 'toolu_weather_1', content: '{"tempC":28}' },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                toolUseId: 'toolu_time_2',
                content: '{"time":"14:30"}',
                isError: false,
              },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'Summarize briefly.' }] },
        ],
        stream: false,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async (_input, init) => {
          turn2Body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(turn2Json, { status: 200 });
        },
      },
    );

    const turn2Messages = turn2Body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(turn2Messages).toHaveLength(3);
    expect(turn2Messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_weather_1', content: '{"tempC":28}' },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_time_2',
          content: '{"time":"14:30"}',
          is_error: false,
        },
        { type: 'text', text: 'Summarize briefly.' },
      ],
    });
    expect(turn2Res.content).toEqual([
      { type: 'text', text: 'It is 28°C in Hanoi and 14:30 local time.' },
    ]);

    // Verify tool_choice mapping
    const choiceBody = buildAnthropicRequestBody(
      {
        requestId: 'tc-test',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [{ name: 'fn', inputSchema: { properties: { a: { type: 'string' } } } }],
        toolChoice: { type: 'tool', name: 'fn' },
        stream: false,
      },
      2048,
    );
    expect(choiceBody.max_tokens).toBe(2048);
    expect(choiceBody.tool_choice).toEqual({ type: 'tool', name: 'fn' });
  });

  it('4. maps 400, 401, 429, 500, 529 overloaded_error, and SSE error frames without leaking secrets', async () => {
    const cases = [
      { status: 400, fixture: 'error-400.json', expectedKind: 'client_error', retryable: false },
      { status: 401, fixture: 'error-401.json', expectedKind: 'auth_error', retryable: true },
      {
        status: 429,
        fixture: 'error-429.json',
        headers: { 'Retry-After': '15' },
        expectedKind: 'rate_limit',
        retryable: true,
      },
      { status: 500, fixture: 'error-500.json', expectedKind: 'server_error', retryable: true },
      { status: 529, fixture: 'error-529.json', expectedKind: 'server_error', retryable: true },
    ];

    for (const tc of cases) {
      const body = readFixture(tc.fixture);
      let caught: unknown;
      try {
        await adapter.invoke(
          {
            requestId: `ant-err-${tc.status}`,
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            stream: false,
          },
          {
            providerId: 'anthropic',
            providerConfig: ANTHROPIC_PROVIDER,
            credential: { label: 'primary', apiKey: 'sk-ant-test' },
            serverConfig: DEFAULT_SERVER_CONFIG,
            signal: new AbortController().signal,
            fetchImpl: async () => new Response(body, { status: tc.status, headers: tc.headers }),
          },
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(GatewayError);
      const err = caught as GatewayError;
      expect(err.failureKind).toBe(tc.expectedKind);
      expect(classifyRetryability(err).retryable).toBe(tc.retryable);
      if (tc.status === 401) {
        expect(err.message).not.toContain('sk-ant-api03-supersecretkey1234567890');
      }
      if (tc.status === 429) {
        expect(err.retryAfterMs).toBe(15000);
      }
      if (tc.status === 529) {
        expect(err.status).toBe(503);
        expect(err.code).toBe('upstream_overloaded');
      }
    }

    // SSE overloaded_error & invalid_request_error classification
    const sseOverloaded =
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const overloadedStream = await adapter.invokeStream(
      {
        requestId: 'ant-sse-overloaded',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(sseOverloaded, { status: 200 }),
      },
    );
    await expect(async () => {
      for await (const _ of overloadedStream) {
        // drain
      }
    }).rejects.toMatchObject({
      status: 503,
      code: 'upstream_overloaded',
      failureKind: 'server_error',
    });

    const sseInvalid =
      'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"bad param"}}\n\n';
    const invalidStream = await adapter.invokeStream(
      {
        requestId: 'ant-sse-invalid',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(sseInvalid, { status: 200 }),
      },
    );
    await expect(async () => {
      for await (const _ of invalidStream) {
        // drain
      }
    }).rejects.toMatchObject({ status: 400, failureKind: 'client_error' });
  });

  it('5. cancels upstream stream promptly on mid-stream AbortSignal', async () => {
    let upstreamCancelled = false;
    const encoder = new TextEncoder();

    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_abort","model":"claude-sonnet-4-5","usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"First"}}\n\n',
          ),
        );
      },
      cancel() {
        upstreamCancelled = true;
      },
    });

    const controller = new AbortController();
    const stream = await adapter.invokeStream(
      {
        requestId: 'ant-abort-1',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: controller.signal,
        fetchImpl: async () =>
          new Response(hangingStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      },
    );

    const received: CanonicalStreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of stream) {
        received.push(event);
        if (event.type === 'text_delta') {
          controller.abort(new Error('client disconnected'));
        }
      }
    } catch (error) {
      caught = error;
    }

    expect(received.some((e) => e.type === 'text_delta' && e.text === 'First')).toBe(true);
    expect(upstreamCancelled).toBe(true);
    expect(caught).toBeInstanceOf(GatewayError);
    expect((caught as GatewayError).failureKind).toBe('client_abort');
    expect(classifyRetryability(caught, controller.signal).retryable).toBe(false);
  });

  it('strips empty text blocks in user/assistant messages, preserves alternating roles, and omits tool_choice without tools', () => {
    // (a) multimodal user message with empty text + image_url must omit empty text block
    const multimodalBody = buildAnthropicRequestBody(
      {
        requestId: 'ant-empty-user-text',
        model: 'claude-sonnet-4-5',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '' },
              { type: 'image_url', url: 'https://example.com/photo.png' },
            ],
          },
        ],
        toolChoice: 'none',
        stream: false,
      },
      4096,
    );
    expect(multimodalBody.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/photo.png' } }],
      },
    ]);
    expect(multimodalBody.tool_choice).toBeUndefined();

    // (b) user -> assistant(content: "") -> user must drop empty assistant message and merge adjacent user messages
    const alternatingBody = buildAnthropicRequestBody(
      {
        requestId: 'ant-empty-assistant',
        model: 'claude-sonnet-4-5',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
          { role: 'assistant', content: [{ type: 'text', text: '' }] },
          { role: 'user', content: [{ type: 'text', text: 'Follow-up' }] },
        ],
        toolChoice: 'auto',
        stream: false,
      },
      4096,
    );
    expect(alternatingBody.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: 'Follow-up' },
        ],
      },
    ]);
    expect(alternatingBody.tool_choice).toBeUndefined();
  });

  it('emits {} argumentsDelta before tool_call_end for zero-arg streaming tool calls', async () => {
    const zeroArgSse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_zero","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":1}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_zero_1","name":"get_status","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');

    const stream = await adapter.invokeStream(
      {
        requestId: 'ant-zero-arg',
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Check status' }] }],
        stream: true,
      },
      {
        providerId: 'anthropic',
        providerConfig: ANTHROPIC_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-ant-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(zeroArgSse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      },
    );

    const events: CanonicalStreamEvent[] = [];
    const sseChunks: string[] = [];
    for await (const chunk of serializeOpenAIChatStream(
      (async function* () {
        for await (const event of stream) {
          events.push(event);
          yield event;
        }
      })(),
      {
        requestId: 'ant-zero-arg',
        model: 'smart',
        includeUsage: false,
        created: 100,
      },
    )) {
      sseChunks.push(chunk);
    }

    const deltaIdx = events.findIndex(
      (e) => e.type === 'tool_call_delta' && e.index === 0 && e.argumentsDelta === '{}',
    );
    const endIdx = events.findIndex((e) => e.type === 'tool_call_end' && e.index === 0);
    expect(deltaIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(deltaIdx);

    const assembledArgs = sseChunks
      .filter((chunk) => chunk.startsWith('data: {'))
      .flatMap((chunk) => {
        const parsed = JSON.parse(chunk.slice('data: '.length)) as {
          choices?: Array<{
            delta?: { tool_calls?: Array<{ function?: { arguments?: string } }> };
          }>;
        };
        return (
          parsed.choices?.[0]?.delta?.tool_calls?.map((tc) => tc.function?.arguments ?? '') ?? []
        );
      })
      .join('');
    expect(JSON.parse(assembledArgs)).toEqual({});
  });

  it('maps unknown 4xx JSON error bodies (e.g. 409) to non-retryable 400 client_error', async () => {
    let caught: unknown;
    try {
      await adapter.invoke(
        {
          requestId: 'ant-err-409',
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          stream: false,
        },
        {
          providerId: 'anthropic',
          providerConfig: ANTHROPIC_PROVIDER,
          credential: { label: 'primary', apiKey: 'sk-ant-test' },
          serverConfig: DEFAULT_SERVER_CONFIG,
          signal: new AbortController().signal,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                type: 'error',
                error: { type: 'conflict_error', message: 'Request conflict' },
              }),
              { status: 409 },
            ),
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GatewayError);
    expect(caught).toMatchObject({
      status: 400,
      type: 'invalid_request_error',
      code: 'conflict_error',
      failureKind: 'client_error',
      upstreamStatus: 409,
    });
    expect(classifyRetryability(caught).retryable).toBe(false);
  });
});
