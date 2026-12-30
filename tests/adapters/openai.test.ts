import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parseOpenAIChatRequest,
  serializeOpenAIChatResponse,
  serializeOpenAIChatStream,
} from '../../src/adapters/inbound/openai-chat.js';
import {
  OpenAIUpstreamAdapter,
  buildOpenAIRequestBody,
  buildUpstreamHeaders,
} from '../../src/adapters/upstream/openai.js';
import type { ProviderConfig } from '../../src/config/schema.js';
import type { CanonicalStreamEvent } from '../../src/core/canonical.js';
import {
  GatewayError,
  classifyRetryability,
  parseRetryAfterMs,
  toOpenAIErrorPayload,
} from '../../src/core/errors.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/openai',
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

const OPENAI_PROVIDER: ProviderConfig = {
  type: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  supportsStreamIncludeUsage: true,
  defaultHeaders: {
    'HTTP-Referer': 'https://example.local',
    'X-Title': 'ai-gateway-test',
  },
  keys: [{ label: 'primary', apiKey: 'sk-test-openai-secret-1234567890' }],
};

describe('OpenAI inbound & upstream adapters (golden fixtures)', () => {
  const adapter = new OpenAIUpstreamAdapter();

  it('1. handles non-stream text request/response with reasoning, cache tokens, and header auth', async () => {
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

    const parsed = parseOpenAIChatRequest(
      {
        model: 'gpt-4.1',
        messages: [
          { role: 'developer', content: 'Be helpful.' },
          { role: 'user', content: 'Say hi in Vietnamese.' },
        ],
        temperature: 0.5,
        max_completion_tokens: 256,
        stop: 'END',
      },
      'req-text-1',
    );

    expect(parsed.canonicalRequest.messages[0]?.role).toBe('system');
    expect(parsed.canonicalRequest.maxTokens).toBe(256);
    expect(parsed.canonicalRequest.stopSequences).toEqual(['END']);

    const canonicalResponse = await adapter.invoke(parsed.canonicalRequest, {
      providerId: 'openai',
      providerConfig: OPENAI_PROVIDER,
      credential: { label: 'primary', apiKey: 'sk-test-openai-secret-1234567890' },
      serverConfig: DEFAULT_SERVER_CONFIG,
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });

    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(capturedUrl).not.toContain('sk-test-openai-secret');
    expect(capturedHeaders.get('authorization')).toBe('Bearer sk-test-openai-secret-1234567890');
    expect(capturedHeaders.get('http-referer')).toBe('https://example.local');
    expect(capturedHeaders.get('x-title')).toBe('ai-gateway-test');
    expect(capturedBody.stream).toBe(false);
    expect(capturedBody.stream_options).toBeUndefined();
    expect(capturedBody.max_completion_tokens).toBe(256);
    expect(capturedBody.max_tokens).toBeUndefined();

    expect(canonicalResponse.id).toBe('chatcmpl-text-001');
    expect(canonicalResponse.finishReason).toBe('stop');
    expect(canonicalResponse.content).toEqual([
      { type: 'thinking', thinking: 'The user asked for a brief greeting in Vietnamese.' },
      { type: 'text', text: 'Xin chào! Tôi có thể giúp gì cho bạn hôm nay?' },
    ]);
    expect(canonicalResponse.usage).toEqual({
      inputTokens: 120,
      outputTokens: 25,
      cacheReadTokens: 40,
      reasoningTokens: 10,
    });

    const serialized = serializeOpenAIChatResponse(canonicalResponse, 'smart');
    expect(serialized.model).toBe('smart');
    expect(serialized.object).toBe('chat.completion');
    const choices = serialized.choices as Array<{
      message: { role: string; content: string; reasoning_content: string };
      finish_reason: string;
    }>;
    expect(choices[0]?.message.content).toBe('Xin chào! Tôi có thể giúp gì cho bạn hôm nay?');
    expect(choices[0]?.message.reasoning_content).toBe(
      'The user asked for a brief greeting in Vietnamese.',
    );
    expect(choices[0]?.finish_reason).toBe('stop');
    expect(serialized.usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 25,
      total_tokens: 145,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 10 },
    });
  });

  it('2. streams SSE text + reasoning + usage across mid-line and mid-UTF-8 byte splits and respects supportsStreamIncludeUsage', async () => {
    const sseFixture = readFixture('stream-text.sse');
    const sentBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      // 1-byte and 3-byte splits force UTF-8 multibyte chars ("à", "ế", "🚀") and lines to split mid-sequence.
      return new Response(makeByteSplitStream(sseFixture, [1, 2, 3, 5, 1]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const parsed = parseOpenAIChatRequest(
      {
        model: 'gpt-4.1',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'Stream Vietnamese with emoji' }],
      },
      'req-stream-1',
    );

    const stream = await adapter.invokeStream(parsed.canonicalRequest, {
      providerId: 'openai',
      providerConfig: OPENAI_PROVIDER,
      credential: { label: 'primary', apiKey: 'sk-test-openai-secret-1234567890' },
      serverConfig: DEFAULT_SERVER_CONFIG,
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });

    expect(sentBodies[0]?.stream_options).toEqual({ include_usage: true });

    const events: CanonicalStreamEvent[] = [];
    const sseOutput: string[] = [];
    for await (const chunk of serializeOpenAIChatStream(
      (async function* () {
        for await (const event of stream) {
          events.push(event);
          yield event;
        }
      })(),
      {
        requestId: 'req-stream-1',
        model: 'smart',
        includeUsage: parsed.includeUsage,
        created: 100,
      },
    )) {
      sseOutput.push(chunk);
    }

    const joinedText = events
      .filter((e): e is Extract<CanonicalStreamEvent, { type: 'text_delta' }> => {
        return e.type === 'text_delta';
      })
      .map((e) => e.text)
      .join('');
    expect(joinedText).toBe('Xin chào thế giới 🚀!');
    expect(events.some((e) => e.type === 'reasoning_delta' && e.text === 'Thinking...')).toBe(true);
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 100,
        outputTokens: 18,
        cacheReadTokens: 20,
        reasoningTokens: 5,
      },
    });

    // Verify OpenAI wire ordering: finish_reason before usage chunk before [DONE]
    const finishIdx = sseOutput.findIndex((c) => c.includes('"finish_reason":"stop"'));
    const usageIdx = sseOutput.findIndex(
      (c) => c.includes('"choices":[]') && c.includes('"usage"'),
    );
    const doneIdx = sseOutput.findIndex((c) => c.trim() === 'data: [DONE]');
    expect(finishIdx).toBeGreaterThan(-1);
    expect(usageIdx).toBeGreaterThan(finishIdx);
    expect(doneIdx).toBeGreaterThan(usageIdx);

    // supportsStreamIncludeUsage: false (e.g. Ollama) must omit stream_options
    const compatStream = await adapter.invokeStream(parsed.canonicalRequest, {
      providerId: 'ollama-local',
      providerConfig: {
        type: 'openai_compat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        supportsStreamIncludeUsage: false,
        keys: [{ label: 'ollama', apiKey: 'ollama' }],
      },
      credential: { label: 'ollama', apiKey: 'ollama' },
      serverConfig: DEFAULT_SERVER_CONFIG,
      signal: new AbortController().signal,
      fetchImpl: mockFetch,
    });
    expect(sentBodies[1]?.stream_options).toBeUndefined();
    for await (const _ of compatStream) {
      // drain
    }
  });

  it('3. handles multi-turn tool calling (parallel tool calls + tool_result reverse lookup + streaming tool deltas)', async () => {
    const turn1Fixture = readFixture('tool-calling-turn1.json');
    const turn1Sse = readFixture('tool-calling-turn1.sse');
    const turn2Fixture = readFixture('tool-calling-turn2.json');

    // Turn 1 non-stream
    const turn1Req = parseOpenAIChatRequest(
      {
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'Weather and time in Hanoi?' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
          {
            type: 'function',
            function: {
              name: 'get_time',
              parameters: { type: 'object', properties: { timezone: { type: 'string' } } },
            },
          },
        ],
        tool_choice: 'auto',
      },
      'req-tool-1',
    );

    const turn1Res = await adapter.invoke(turn1Req.canonicalRequest, {
      providerId: 'openai',
      providerConfig: OPENAI_PROVIDER,
      credential: { label: 'primary', apiKey: 'sk-test' },
      serverConfig: DEFAULT_SERVER_CONFIG,
      signal: new AbortController().signal,
      fetchImpl: async () => new Response(turn1Fixture, { status: 200 }),
    });

    expect(turn1Res.finishReason).toBe('tool_calls');
    expect(turn1Res.content).toEqual([
      {
        type: 'tool_use',
        id: 'call_weather_1',
        name: 'get_weather',
        input: { city: 'Hanoi', unit: 'celsius' },
      },
      {
        type: 'tool_use',
        id: 'call_time_2',
        name: 'get_time',
        input: { timezone: 'Asia/Ho_Chi_Minh' },
      },
    ]);

    // Turn 1 streaming tool calls
    const toolStream = await adapter.invokeStream(
      { ...turn1Req.canonicalRequest, stream: true },
      {
        providerId: 'openai',
        providerConfig: OPENAI_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(makeByteSplitStream(turn1Sse, [11, 13, 17]), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      },
    );
    const toolEvents: CanonicalStreamEvent[] = [];
    for await (const event of toolStream) {
      toolEvents.push(event);
    }
    expect(toolEvents.some((e) => e.type === 'tool_call_start' && e.name === 'get_weather')).toBe(
      true,
    );
    const toolArgs = toolEvents
      .filter((e): e is Extract<CanonicalStreamEvent, { type: 'tool_call_delta' }> => {
        return e.type === 'tool_call_delta';
      })
      .map((e) => e.argumentsDelta)
      .join('');
    expect(JSON.parse(toolArgs)).toEqual({ city: 'Hanoi' });
    expect(toolEvents.some((e) => e.type === 'tool_call_end' && e.index === 0)).toBe(true);
    expect(toolEvents.some((e) => e.type === 'done' && e.finishReason === 'tool_calls')).toBe(true);

    // Turn 2 inbound parse must reverse-lookup toolName from earlier assistant tool_calls
    const turn2Req = parseOpenAIChatRequest(
      {
        model: 'gpt-4.1',
        messages: [
          { role: 'user', content: 'Weather and time in Hanoi?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_weather_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Hanoi"}' },
              },
              {
                id: 'call_time_2',
                type: 'function',
                function: { name: 'get_time', arguments: '' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_weather_1', content: '{"tempC":28}' },
          { role: 'tool', tool_call_id: 'call_time_2', content: '{"time":"14:30"}' },
        ],
      },
      'req-tool-2',
    );

    expect(turn2Req.canonicalRequest.messages[2]?.content[0]).toEqual({
      type: 'tool_result',
      toolUseId: 'call_weather_1',
      toolName: 'get_weather',
      content: '{"tempC":28}',
    });
    expect(turn2Req.canonicalRequest.messages[3]?.content[0]).toEqual({
      type: 'tool_result',
      toolUseId: 'call_time_2',
      toolName: 'get_time',
      content: '{"time":"14:30"}',
    });

    const turn2Res = await adapter.invoke(turn2Req.canonicalRequest, {
      providerId: 'openai',
      providerConfig: OPENAI_PROVIDER,
      credential: { label: 'primary', apiKey: 'sk-test' },
      serverConfig: DEFAULT_SERVER_CONFIG,
      signal: new AbortController().signal,
      fetchImpl: async () => new Response(turn2Fixture, { status: 200 }),
    });
    expect(turn2Res.content).toEqual([
      { type: 'text', text: 'It is 28°C in Hanoi and 14:30 local time.' },
    ]);
  });

  it('4. maps 400, 401, 429 (with Retry-After), and 500 errors and classifies retryability without leaking secrets', async () => {
    const cases: Array<{
      status: number;
      fixture: string;
      headers?: Record<string, string>;
      expectedKind: string;
      expectedRetryable: boolean;
      expectedFallback: boolean;
      expectedMaxSameProvider: number;
    }> = [
      {
        status: 400,
        fixture: 'error-400.json',
        expectedKind: 'client_error',
        expectedRetryable: false,
        expectedFallback: false,
        expectedMaxSameProvider: 0,
      },
      {
        status: 401,
        fixture: 'error-401.json',
        expectedKind: 'auth_error',
        expectedRetryable: true,
        expectedFallback: true,
        expectedMaxSameProvider: Number.POSITIVE_INFINITY,
      },
      {
        status: 429,
        fixture: 'error-429.json',
        headers: { 'Retry-After': '12' },
        expectedKind: 'rate_limit',
        expectedRetryable: true,
        expectedFallback: true,
        expectedMaxSameProvider: Number.POSITIVE_INFINITY,
      },
      {
        status: 500,
        fixture: 'error-500.json',
        expectedKind: 'server_error',
        expectedRetryable: true,
        expectedFallback: true,
        expectedMaxSameProvider: 1,
      },
    ];

    for (const tc of cases) {
      const body = readFixture(tc.fixture);
      let caught: unknown;
      try {
        await adapter.invoke(
          {
            requestId: `req-err-${tc.status}`,
            model: 'gpt-4.1',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            stream: false,
          },
          {
            providerId: 'openai',
            providerConfig: OPENAI_PROVIDER,
            credential: { label: 'primary', apiKey: 'sk-test' },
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

      const decision = classifyRetryability(err);
      expect(decision.retryable).toBe(tc.expectedRetryable);
      expect(decision.fallbackNextTarget).toBe(tc.expectedFallback);
      expect(decision.maxSameProviderRetries).toBe(tc.expectedMaxSameProvider);

      if (tc.status === 401) {
        expect(err.message).not.toContain('sk-1234567890abcdefghijklmnop');
      }
      if (tc.status === 429) {
        expect(err.retryAfterMs).toBe(12000);
        const payload = toOpenAIErrorPayload(err);
        expect(payload.error.type).toBe('rate_limit_error');
      }
    }

    // HTTP-date Retry-After parsing
    const now = Date.UTC(2026, 11, 20, 7, 0, 0);
    expect(parseRetryAfterMs('Sun, 20 Dec 2026 07:00:15 GMT', now)).toBe(15000);
    expect(parseRetryAfterMs('invalid', now)).toBeUndefined();
  });

  it('5. cancels upstream stream promptly on mid-stream AbortSignal', async () => {
    let upstreamCancelled = false;
    const encoder = new TextEncoder();

    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"id":"chatcmpl-abort","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"First"},"finish_reason":null}]}\n\n',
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
        requestId: 'req-abort-1',
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
        stream: true,
      },
      {
        providerId: 'openai',
        providerConfig: OPENAI_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-test' },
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

  it('deduplicates lowercase defaultHeaders against Authorization and Content-Type and classifies SSE 4xx errors as non-retryable', async () => {
    const headers = buildUpstreamHeaders(
      {
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        defaultHeaders: {
          authorization: 'Bearer wrong-key',
          'content-type': 'text/plain',
          accept: 'text/plain',
          'x-custom': 'ok',
        },
        keys: [{ label: 'primary', apiKey: 'sk-real-key' }],
      },
      'sk-real-key',
      true,
    );
    expect(headers.get('authorization')).toBe('Bearer sk-real-key');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('text/event-stream');
    expect(headers.get('x-custom')).toBe('ok');
    expect(Array.from(headers.keys()).filter((k) => k === 'authorization')).toHaveLength(1);

    const sseInvalid =
      'event: error\ndata: {"error":{"message":"context too long","type":"invalid_request_error","code":"context_length_exceeded"}}\n\n';
    const invalidStream = await adapter.invokeStream(
      {
        requestId: 'req-sse-invalid',
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      {
        providerId: 'openai',
        providerConfig: OPENAI_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(sseInvalid, { status: 200 }),
      },
    );

    let invalidCaught: unknown;
    try {
      for await (const _ of invalidStream) {
        // drain
      }
    } catch (error) {
      invalidCaught = error;
    }
    expect(invalidCaught).toBeInstanceOf(GatewayError);
    expect(invalidCaught).toMatchObject({
      status: 400,
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      failureKind: 'client_error',
    });
    expect(classifyRetryability(invalidCaught).retryable).toBe(false);

    const sse422 =
      'event: error\ndata: {"error":{"message":"bad schema","status":422,"code":"unprocessable_entity"}}\n\n';
    const stream422 = await adapter.invokeStream(
      {
        requestId: 'req-sse-422',
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      {
        providerId: 'openai',
        providerConfig: OPENAI_PROVIDER,
        credential: { label: 'primary', apiKey: 'sk-test' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(sse422, { status: 200 }),
      },
    );
    await expect(async () => {
      for await (const _ of stream422) {
        // drain
      }
    }).rejects.toMatchObject({ status: 422, failureKind: 'client_error' });
  });

  it('parses inbound max_completion_tokens with precedence over max_tokens', () => {
    const withCompletionTokens = parseOpenAIChatRequest(
      {
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
        max_completion_tokens: 512,
      },
      'req-max-1',
    );
    expect(withCompletionTokens.canonicalRequest.maxTokens).toBe(512);

    const withLegacyMaxTokens = parseOpenAIChatRequest(
      {
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 256,
      },
      'req-max-2',
    );
    expect(withLegacyMaxTokens.canonicalRequest.maxTokens).toBe(256);

    const withBoth = parseOpenAIChatRequest(
      {
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 128,
        max_completion_tokens: 1024,
      },
      'req-max-3',
    );
    expect(withBoth.canonicalRequest.maxTokens).toBe(1024);
  });

  it('sends max_completion_tokens for openai provider and selects max_completion_tokens vs max_tokens for openai_compat by model family', () => {
    const compatProvider: ProviderConfig = {
      type: 'openai_compat',
      baseUrl: 'https://openrouter.ai/api/v1',
      supportsStreamIncludeUsage: true,
      keys: [{ label: 'compat', apiKey: 'sk-compat' }],
    };

    const makeRequest = (model: string, maxTokens?: number) => ({
      requestId: `req-${model}`,
      model,
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
      stream: false,
      maxTokens,
    });

    // provider.type === 'openai' always uses max_completion_tokens
    for (const model of ['gpt-6-luna', 'gpt-4.1', 'o3']) {
      const body = buildOpenAIRequestBody(makeRequest(model, 512), OPENAI_PROVIDER);
      expect(body.max_completion_tokens).toBe(512);
      expect(body.max_tokens).toBeUndefined();
    }

    // provider.type === 'openai_compat' uses max_tokens for generic/older models
    for (const model of ['llama3', 'claude-sonnet-4-5', 'gpt-4.1']) {
      const body = buildOpenAIRequestBody(makeRequest(model, 300), compatProvider);
      expect(body.max_tokens).toBe(300);
      expect(body.max_completion_tokens).toBeUndefined();
    }

    // provider.type === 'openai_compat' uses max_completion_tokens for newer OpenAI families (with or without vendor prefix)
    for (const model of ['openai/gpt-6-luna', 'gpt-5', 'o3-mini', 'openai/o4-mini']) {
      const body = buildOpenAIRequestBody(makeRequest(model, 768), compatProvider);
      expect(body.max_completion_tokens).toBe(768);
      expect(body.max_tokens).toBeUndefined();
    }

    // Omits both when maxTokens is undefined
    const noMaxBody = buildOpenAIRequestBody(makeRequest('gpt-6-luna'), OPENAI_PROVIDER);
    expect(noMaxBody.max_completion_tokens).toBeUndefined();
    expect(noMaxBody.max_tokens).toBeUndefined();
  });

  it('forwards explicit reasoning_effort and auto-sets reasoning_effort=none only for gpt-5+/gpt-6+ models with tools', () => {
    const sampleTools = [
      {
        name: 'read_file',
        description: 'Read a file from disk',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ];
    const compatProvider: ProviderConfig = {
      type: 'openai_compat',
      baseUrl: 'https://openrouter.ai/api/v1',
      supportsStreamIncludeUsage: true,
      keys: [{ label: 'compat', apiKey: 'sk-compat' }],
    };

    // 1. Inbound parsing preserves valid reasoning_effort values and rejects invalid ones
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high'] as const) {
      const parsed = parseOpenAIChatRequest(
        {
          model: 'gpt-6-luna',
          messages: [{ role: 'user', content: 'hi' }],
          reasoning_effort: effort,
        },
        `req-re-${effort}`,
      );
      expect(parsed.canonicalRequest.reasoningEffort).toBe(effort);
    }

    expect(() =>
      parseOpenAIChatRequest(
        {
          model: 'gpt-6-luna',
          messages: [{ role: 'user', content: 'hi' }],
          reasoning_effort: 'extreme',
        },
        'req-re-invalid',
      ),
    ).toThrow(GatewayError);

    // 2. Explicit client reasoning_effort is preserved verbatim (with or without tools)
    const explicitBody = buildOpenAIRequestBody(
      {
        requestId: 'req-re-explicit',
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: sampleTools,
        reasoningEffort: 'high',
        stream: false,
      },
      OPENAI_PROVIDER,
    );
    expect(explicitBody.reasoning_effort).toBe('high');

    // 3. No reasoning_effort + no tools -> does NOT auto-add reasoning_effort
    for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-5']) {
      const noToolsBody = buildOpenAIRequestBody(
        {
          requestId: `req-no-tools-${model}`,
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          stream: false,
        },
        OPENAI_PROVIDER,
      );
      expect(noToolsBody.reasoning_effort).toBeUndefined();
    }

    // 4. No reasoning_effort + tools + gpt-5+/gpt-6+ -> auto-sets reasoning_effort='none'
    for (const [model, provider] of [
      ['gpt-6-luna', OPENAI_PROVIDER],
      ['gpt-6.1-sol', OPENAI_PROVIDER],
      ['gpt-5', OPENAI_PROVIDER],
      ['gpt-5-mini', OPENAI_PROVIDER],
      ['openai/gpt-6-luna', compatProvider],
      ['openai/gpt-6.1-sol', compatProvider],
    ] as const) {
      const autoBody = buildOpenAIRequestBody(
        {
          requestId: `req-auto-${model}`,
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          tools: sampleTools,
          stream: false,
        },
        provider,
      );
      expect(autoBody.reasoning_effort).toBe('none');
    }

    // 5. No reasoning_effort + tools + non-gpt-5+/6+ models (gpt-4.1, gpt-4o, o1, o3, o4-mini) -> does NOT auto-add
    for (const model of ['gpt-4.1', 'gpt-4o', 'o1', 'o3', 'o3-mini', 'o4-mini', 'llama3']) {
      const legacyBody = buildOpenAIRequestBody(
        {
          requestId: `req-legacy-${model}`,
          model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          tools: sampleTools,
          stream: false,
        },
        OPENAI_PROVIDER,
      );
      expect(legacyBody.reasoning_effort).toBeUndefined();
    }
  });
});
