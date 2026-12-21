import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseOpenAIChatRequest } from '../../src/adapters/inbound/openai-chat.js';
import {
  GeminiUpstreamAdapter,
  buildGeminiRequestBody,
  buildGeminiUrl,
  sanitizeGeminiSchema,
} from '../../src/adapters/upstream/gemini.js';
import type { ProviderConfig } from '../../src/config/schema.js';
import type { CanonicalStreamEvent } from '../../src/core/canonical.js';
import { GatewayError, classifyRetryability } from '../../src/core/errors.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/gemini',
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

const GEMINI_PROVIDER: ProviderConfig = {
  type: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  defaultHeaders: {
    'x-goog-api-key': 'should-be-overridden',
    'content-type': 'text/plain',
    'x-custom-gemini': 'yes',
  },
  keys: [{ label: 'primary', apiKey: 'AIzaSyTestSecretKeyForUnitTests12345678' }],
};

describe('GeminiUpstreamAdapter (golden fixtures & schema sanitizer)', () => {
  const adapter = new GeminiUpstreamAdapter();

  it('1. handles non-stream text with x-goog-api-key header (no key in URL), systemInstruction, thoughts, and usageMetadata', async () => {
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
        requestId: 'gem-text-1',
        model: 'gemini-2.5-pro',
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'Be helpful.' }] },
          { role: 'user', content: [{ type: 'text', text: 'Say hi in Vietnamese.' }] },
        ],
        temperature: 0.4,
        topP: 0.9,
        maxTokens: 512,
        stopSequences: ['DONE'],
        stream: false,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTestSecretKeyForUnitTests12345678' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
      },
    );

    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
    );
    expect(capturedUrl).not.toContain('AIzaSyTestSecretKeyForUnitTests12345678');
    expect(capturedUrl).not.toContain('key=');
    expect(capturedHeaders.get('x-goog-api-key')).toBe('AIzaSyTestSecretKeyForUnitTests12345678');
    expect(capturedHeaders.get('content-type')).toBe('application/json');
    expect(capturedHeaders.get('x-custom-gemini')).toBe('yes');
    expect(Array.from(capturedHeaders.keys()).filter((k) => k === 'x-goog-api-key')).toHaveLength(
      1,
    );

    expect(capturedBody.systemInstruction).toEqual({ parts: [{ text: 'Be helpful.' }] });
    expect(capturedBody.generationConfig).toEqual({
      temperature: 0.4,
      topP: 0.9,
      maxOutputTokens: 512,
      stopSequences: ['DONE'],
    });

    expect(res.id).toBe('gem_resp_text_001');
    expect(res.finishReason).toBe('stop');
    expect(res.content).toEqual([
      {
        type: 'thinking',
        thinking: 'The user wants a friendly greeting in Vietnamese.',
        signature: 'sig_gem_think_001',
      },
      {
        type: 'text',
        text: 'Xin chào! Tôi là Gemini, rất vui được giúp bạn.',
      },
    ]);
    expect(res.usage).toEqual({
      inputTokens: 140,
      outputTokens: 32,
      cacheReadTokens: 50,
      reasoningTokens: 18,
    });

    expect(
      buildGeminiUrl(
        'https://generativelanguage.googleapis.com/v1beta',
        'models/gemini-2.5-flash',
        true,
      ),
    ).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
  });

  it('2. streams SSE thinking + multibyte UTF-8 text + usageMetadata across byte splits', async () => {
    const sseFixture = readFixture('stream-text.sse');
    let capturedUrl = '';

    const stream = await adapter.invokeStream(
      {
        requestId: 'gem-stream-1',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Stream Vietnamese' }] }],
        stream: true,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTestSecretKeyForUnitTests12345678' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async (input) => {
          capturedUrl = String(input);
          return new Response(makeByteSplitStream(sseFixture, [1, 2, 3, 5, 1]), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      },
    );

    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(capturedUrl).not.toContain('AIzaSy');

    const events: CanonicalStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events[0]).toEqual({
      type: 'message_start',
      id: 'gem_stream_001',
      model: 'gemini-2.5-pro',
    });
    expect(events).toContainEqual({ type: 'reasoning_delta', text: 'Đang suy luận...' });
    const joinedText = events
      .filter((e): e is Extract<CanonicalStreamEvent, { type: 'text_delta' }> => {
        return e.type === 'text_delta';
      })
      .map((e) => e.text)
      .join('');
    expect(joinedText).toBe('Xin chào thế giới 🚀!');
    expect(events).toContainEqual({
      type: 'usage',
      usage: {
        inputTokens: 110,
        outputTokens: 20,
        cacheReadTokens: 30,
        reasoningTokens: 12,
      },
    });
    expect(events[events.length - 1]).toEqual({ type: 'done', finishReason: 'stop' });
  });

  it('3. handles multi-turn tool calling, tool_call_id <-> functionResponse.name mapping, generated IDs, and missing tool_call_id error', async () => {
    const turn1Json = readFixture('tool-calling-turn1.json');
    const turn1Sse = readFixture('tool-calling-turn1.sse');
    const turn2Json = readFixture('tool-calling-turn2.json');

    let turn1Body: Record<string, unknown> = {};
    const turn1Res = await adapter.invoke(
      {
        requestId: 'gem-tool-1',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather & time?' }] }],
        tools: [
          {
            name: 'get_weather',
            description: 'Get weather',
            inputSchema: {
              $schema: 'https://json-schema.org/draft/2020-12/schema',
              type: 'object',
              additionalProperties: false,
              properties: {
                city: { type: ['string', 'null'], description: 'City name' },
              },
              required: ['city'],
            },
          },
          {
            name: 'ping',
            description: 'No-arg ping',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        toolChoice: { type: 'tool', name: 'get_weather' },
        stream: false,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async (_input, init) => {
          turn1Body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(turn1Json, { status: 200 });
        },
      },
    );

    // Function declarations must sanitize schema and drop empty parameters
    const tools = turn1Body.tools as Array<{
      functionDeclarations: Array<Record<string, unknown>>;
    }>;
    expect(tools[0]?.functionDeclarations[0]).toEqual({
      name: 'get_weather',
      description: 'Get weather',
      parameters: {
        type: 'object',
        properties: {
          city: { type: 'string', nullable: true, description: 'City name' },
        },
        required: ['city'],
      },
    });
    expect(tools[0]?.functionDeclarations[1]).toEqual({
      name: 'ping',
      description: 'No-arg ping',
    });
    expect(turn1Body.toolConfig).toEqual({
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: ['get_weather'],
      },
    });

    // finishReason must prioritize tool_calls over STOP
    expect(turn1Res.finishReason).toBe('tool_calls');
    const toolUses = turn1Res.content.filter(
      (b): b is Extract<(typeof turn1Res.content)[number], { type: 'tool_use' }> =>
        b.type === 'tool_use',
    );
    expect(toolUses).toHaveLength(2);
    expect(toolUses[0]?.id).toBe('call_existing_1');
    expect(toolUses[1]?.id.startsWith('call_gemini_')).toBe(true);

    // Streaming functionCall without ID must generate call_gemini_* and finishReason: tool_calls
    const toolStream = await adapter.invokeStream(
      {
        requestId: 'gem-tool-stream',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Weather?' }] }],
        stream: true,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(turn1Sse, { status: 200 }),
      },
    );
    const streamEvents: CanonicalStreamEvent[] = [];
    for await (const event of toolStream) {
      streamEvents.push(event);
    }
    const toolStart = streamEvents.find(
      (e): e is Extract<CanonicalStreamEvent, { type: 'tool_call_start' }> =>
        e.type === 'tool_call_start',
    );
    expect(toolStart?.id.startsWith('call_gemini_')).toBe(true);
    expect(toolStart?.name).toBe('get_weather');
    expect(streamEvents[streamEvents.length - 1]).toEqual({
      type: 'done',
      finishReason: 'tool_calls',
    });

    // Turn 2: consecutive tool messages merge into single user content with mapped functionResponse.name
    let turn2Body: Record<string, unknown> = {};
    const turn2Res = await adapter.invoke(
      {
        requestId: 'gem-tool-2',
        model: 'gemini-2.5-pro',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Weather & time?' }] },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_existing_1',
                name: 'get_weather',
                input: { city: 'Hanoi' },
              },
              {
                type: 'tool_use',
                id: 'call_gemini_abc',
                name: 'get_time',
                input: { timezone: 'Asia/Ho_Chi_Minh' },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              { type: 'tool_result', toolUseId: 'call_existing_1', content: '{"tempC":28}' },
            ],
          },
          {
            role: 'tool',
            content: [
              { type: 'tool_result', toolUseId: 'call_gemini_abc', content: '{"time":"14:30"}' },
            ],
          },
        ],
        stream: false,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async (_input, init) => {
          turn2Body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(turn2Json, { status: 200 });
        },
      },
    );

    const contents = turn2Body.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(contents).toHaveLength(3);
    expect(contents[1]?.role).toBe('model');
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'get_weather', response: { content: '{"tempC":28}' } } },
        { functionResponse: { name: 'get_time', response: { content: '{"time":"14:30"}' } } },
      ],
    });
    expect(turn2Res.content).toEqual([
      { type: 'text', text: 'It is 28°C in Hanoi and 14:30 local time.' },
    ]);

    // Missing tool_call_id with no matching prior tool_use must throw 400 invalid_request_error
    try {
      buildGeminiRequestBody({
        requestId: 'gem-missing-tool',
        model: 'gemini-2.5-pro',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
          {
            role: 'tool',
            content: [{ type: 'tool_result', toolUseId: 'call_orphan_999', content: 'oops' }],
          },
        ],
        stream: false,
      });
      expect.unreachable('Expected GatewayError for missing tool_call_id');
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayError);
      const err = error as GatewayError;
      expect(err.status).toBe(400);
      expect(err.type).toBe('invalid_request_error');
      expect(err.code).toBe('invalid_request_error');
      expect(err.failureKind).toBe('client_error');
      expect(classifyRetryability(err).retryable).toBe(false);
    }
  });

  it('4. maps 400, 401, 429, and 500 errors without leaking API keys', async () => {
    const cases = [
      { status: 400, fixture: 'error-400.json', expectedKind: 'client_error', retryable: false },
      { status: 401, fixture: 'error-401.json', expectedKind: 'auth_error', retryable: true },
      {
        status: 429,
        fixture: 'error-429.json',
        headers: { 'Retry-After': '20' },
        expectedKind: 'rate_limit',
        retryable: true,
      },
      { status: 500, fixture: 'error-500.json', expectedKind: 'server_error', retryable: true },
    ];

    for (const tc of cases) {
      const body = readFixture(tc.fixture);
      let caught: unknown;
      try {
        await adapter.invoke(
          {
            requestId: `gem-err-${tc.status}`,
            model: 'gemini-2.5-pro',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            stream: false,
          },
          {
            providerId: 'gemini',
            providerConfig: GEMINI_PROVIDER,
            credential: { label: 'primary', apiKey: 'AIzaSyTest' },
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
        expect(err.message).not.toContain('AIzaSyDummySecretKeyForTesting1234567890');
      }
      if (tc.status === 429) {
        expect(err.retryAfterMs).toBe(20000);
      }
    }
  });

  it('5. cancels upstream stream promptly on mid-stream AbortSignal', async () => {
    let upstreamCancelled = false;
    const encoder = new TextEncoder();

    const hangingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"responseId":"gem_abort","modelVersion":"gemini-2.5-pro","candidates":[{"content":{"role":"model","parts":[{"text":"First"}]},"index":0}]}\n\n',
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
        requestId: 'gem-abort-1',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
        stream: true,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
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

  it('sanitizeGeminiSchema strips unsupported keywords, inlines $defs safely, converts nullable types, and drops empty object parameters', () => {
    const complexSchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://example.com/tool.json',
      title: 'CreateOrder',
      $defs: {
        Address: {
          type: 'object',
          title: 'AddressDef',
          additionalProperties: false,
          properties: {
            street: { type: 'string', examples: ['123 Main St'] },
            note: { type: ['null', 'string'], default: null },
          },
          required: ['street', 'missingField'],
        },
        RecursiveNode: {
          type: 'object',
          properties: {
            self: { $ref: '#/$defs/RecursiveNode' },
          },
        },
      },
      type: 'object',
      additionalProperties: false,
      default: {},
      examples: [{}],
      properties: {
        name: { type: ['string', 'null'], description: 'Customer name' },
        nickname: {
          anyOf: [{ type: 'string', title: 'Nick' }, { type: 'null' }],
        },
        shipping: { $ref: '#/$defs/Address' },
        tags: {
          type: 'array',
          items: { type: 'string', default: 'x', examples: ['a'] },
        },
        cycle: { $ref: '#/$defs/RecursiveNode' },
        emptyNested: { type: 'object', properties: {} },
      },
      required: ['name', 'nonExistent'],
    };

    const sanitized = sanitizeGeminiSchema(complexSchema);
    expect(sanitized).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', nullable: true, description: 'Customer name' },
        nickname: { type: 'string', nullable: true },
        shipping: {
          type: 'object',
          properties: {
            street: { type: 'string' },
            note: { type: 'string', nullable: true },
          },
          required: ['street'],
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
        },
        cycle: {
          type: 'object',
          properties: {
            self: {
              type: 'object',
            },
          },
        },
        emptyNested: { type: 'object' },
      },
      required: ['name'],
    });

    expect(sanitizeGeminiSchema({ type: 'object', properties: {} })).toBeUndefined();
    expect(
      sanitizeGeminiSchema({
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
      }),
    ).toBeUndefined();

    // Nit 1: oneOf normalized to anyOf, nullable with >= 3 branches, and tuple items
    expect(
      sanitizeGeminiSchema({
        type: 'object',
        properties: {
          choice: {
            oneOf: [{ type: 'string' }, { type: 'integer' }],
          },
          nullableUnion: {
            anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
          },
          nullableOneOf: {
            oneOf: [{ type: 'boolean' }, { type: 'null' }],
          },
          pairTuple: {
            type: 'array',
            items: [{ type: 'string' }, { type: 'number' }],
          },
          singleTuple: {
            type: 'array',
            items: [{ type: 'integer' }],
          },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        choice: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
        },
        nullableUnion: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          nullable: true,
        },
        nullableOneOf: {
          type: 'boolean',
          nullable: true,
        },
        pairTuple: {
          type: 'array',
          items: {
            anyOf: [{ type: 'string' }, { type: 'number' }],
          },
        },
        singleTuple: {
          type: 'array',
          items: { type: 'integer' },
        },
      },
    });
  });

  it('unwraps OpenAI response_format json_schema wrapper and omits toolConfig when no tools are provided', () => {
    const parsed = parseOpenAIChatRequest(
      {
        model: 'gemini/gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Return structured weather info.' }],
        tool_choice: 'none',
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'weather_report',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                city: { type: 'string' },
                tempC: { type: 'number' },
              },
              required: ['city', 'tempC'],
            },
          },
        },
      },
      'gem-json-schema-1',
    );

    const body = buildGeminiRequestBody(parsed.canonicalRequest);
    expect(body.toolConfig).toBeUndefined();
    expect(body.generationConfig).toEqual({
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          tempC: { type: 'number' },
        },
        required: ['city', 'tempC'],
      },
    });

    const autoNoTools = buildGeminiRequestBody({
      requestId: 'gem-no-tools',
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      toolChoice: 'auto',
      stream: false,
    });
    expect(autoNoTools.toolConfig).toBeUndefined();
  });

  it('maps 400 API_KEY_INVALID/API_KEY_EXPIRED to auth_error and unknown 4xx (e.g. 409) to client_error', async () => {
    for (const reason of ['API_KEY_INVALID', 'API_KEY_EXPIRED']) {
      let caught: unknown;
      try {
        await adapter.invoke(
          {
            requestId: `gem-key-${reason}`,
            model: 'gemini-2.5-pro',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            stream: false,
          },
          {
            providerId: 'gemini',
            providerConfig: GEMINI_PROVIDER,
            credential: { label: 'primary', apiKey: 'AIzaSyTest' },
            serverConfig: DEFAULT_SERVER_CONFIG,
            signal: new AbortController().signal,
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  error: {
                    code: 400,
                    message: 'API key not valid.',
                    status: 'INVALID_ARGUMENT',
                    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }],
                  },
                }),
                { status: 400 },
              ),
          },
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(GatewayError);
      expect(caught).toMatchObject({
        status: 502,
        type: 'authentication_error',
        code: 'upstream_authentication_error',
        failureKind: 'auth_error',
        upstreamStatus: 400,
      });
      const decision = classifyRetryability(caught);
      expect(decision.retryable).toBe(true);
      expect(decision.rotateSameProvider).toBe(true);
      expect(decision.fallbackNextTarget).toBe(true);
    }

    let conflictCaught: unknown;
    try {
      await adapter.invoke(
        {
          requestId: 'gem-err-409',
          model: 'gemini-2.5-pro',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          stream: false,
        },
        {
          providerId: 'gemini',
          providerConfig: GEMINI_PROVIDER,
          credential: { label: 'primary', apiKey: 'AIzaSyTest' },
          serverConfig: DEFAULT_SERVER_CONFIG,
          signal: new AbortController().signal,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                error: { code: 409, message: 'Resource already exists', status: 'ALREADY_EXISTS' },
              }),
              { status: 409 },
            ),
        },
      );
    } catch (error) {
      conflictCaught = error;
    }

    expect(conflictCaught).toBeInstanceOf(GatewayError);
    expect(conflictCaught).toMatchObject({
      status: 400,
      type: 'invalid_request_error',
      code: 'already_exists',
      failureKind: 'client_error',
      upstreamStatus: 409,
    });
    expect(classifyRetryability(conflictCaught).retryable).toBe(false);
  });

  it('ignores empty usageMetadata chunks and maps promptFeedback.blockReason to content_filter', async () => {
    const emptyUsageSse = [
      'data: {"responseId":"gem_u1","modelVersion":"gemini-2.5-pro","candidates":[{"content":{"role":"model","parts":[{"text":"Hi"}]},"index":0}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":10}}',
      '',
      'data: {"responseId":"gem_u1","modelVersion":"gemini-2.5-pro","candidates":[{"content":{"role":"model","parts":[{"text":"!"}]},"finishReason":"STOP","index":0}],"usageMetadata":{}}',
      '',
    ].join('\n');

    const stream = await adapter.invokeStream(
      {
        requestId: 'gem-empty-usage',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        stream: true,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () => new Response(emptyUsageSse, { status: 200 }),
      },
    );

    const usageEvents: CanonicalStreamEvent[] = [];
    for await (const event of stream) {
      if (event.type === 'usage') {
        usageEvents.push(event);
      }
    }
    expect(usageEvents).toEqual([
      {
        type: 'usage',
        usage: { inputTokens: 50, outputTokens: 10 },
      },
    ]);

    // Non-stream promptFeedback.blockReason with empty candidates
    const blockedNonStream = await adapter.invoke(
      {
        requestId: 'gem-block-nonstream',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'blocked' }] }],
        stream: false,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              responseId: 'gem_blocked_1',
              modelVersion: 'gemini-2.5-pro',
              candidates: [],
              promptFeedback: { blockReason: 'SAFETY' },
            }),
            { status: 200 },
          ),
      },
    );
    expect(blockedNonStream.finishReason).toBe('content_filter');

    // Streaming promptFeedback.blockReason with empty candidates
    const blockedStream = await adapter.invokeStream(
      {
        requestId: 'gem-block-stream',
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'blocked' }] }],
        stream: true,
      },
      {
        providerId: 'gemini',
        providerConfig: GEMINI_PROVIDER,
        credential: { label: 'primary', apiKey: 'AIzaSyTest' },
        serverConfig: DEFAULT_SERVER_CONFIG,
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(
            'data: {"responseId":"gem_blocked_2","modelVersion":"gemini-2.5-pro","candidates":[],"promptFeedback":{"blockReason":"SAFETY"}}\n\n',
            { status: 200 },
          ),
      },
    );
    const blockedEvents: CanonicalStreamEvent[] = [];
    for await (const event of blockedStream) {
      blockedEvents.push(event);
    }
    expect(blockedEvents[blockedEvents.length - 1]).toEqual({
      type: 'done',
      finishReason: 'content_filter',
    });
  });

  it('sanitizeGeminiSchema preserves property names "title" and "default" inside properties', () => {
    const sanitized = sanitizeGeminiSchema({
      type: 'object',
      title: 'DocumentMeta',
      default: {},
      properties: {
        title: {
          type: 'string',
          title: 'TitleKeywordShouldBeStripped',
          default: 'Untitled',
          description: 'Document title',
        },
        default: {
          type: 'boolean',
          default: false,
          description: 'Whether this is the default profile',
        },
      },
      required: ['title', 'default'],
    });

    expect(sanitized).toEqual({
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Document title',
        },
        default: {
          type: 'boolean',
          description: 'Whether this is the default profile',
        },
      },
      required: ['title', 'default'],
    });
  });
});
