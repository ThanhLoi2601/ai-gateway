import { describe, expect, it } from 'vitest';
import {
  type ParsedToolCall,
  type ToolCallParseError,
  type ToolCallParserOptions,
  ToolCallStreamParser,
  formatToolCallSseDeltas,
  generateToolCallId,
  parseToolCallsFromText,
} from '../../src/core/tool-call-parser.js';

function runWithChunker(
  input: string,
  chunks: string[],
  options: ToolCallParserOptions,
): {
  text: string;
  toolCalls: ParsedToolCall[];
  parseErrors: ToolCallParseError[];
  finishReason: 'tool_calls' | 'stop';
  suppressedParallelCalls: number;
  bufferedRequiredText: string;
} {
  expect(chunks.join('')).toBe(input);
  const parser = new ToolCallStreamParser(options);
  const textParts: string[] = [];
  const emittedCalls: ParsedToolCall[] = [];
  const emittedErrors: ToolCallParseError[] = [];

  for (const chunk of chunks) {
    for (const ev of parser.push(chunk)) {
      if (ev.type === 'text_delta') {
        textParts.push(ev.text);
      } else if (ev.type === 'tool_call') {
        emittedCalls.push(ev.toolCall);
      } else if (ev.type === 'parse_error') {
        emittedErrors.push(ev.error);
      }
    }
  }
  for (const ev of parser.flush()) {
    if (ev.type === 'text_delta') {
      textParts.push(ev.text);
    } else if (ev.type === 'tool_call') {
      emittedCalls.push(ev.toolCall);
    } else if (ev.type === 'parse_error') {
      emittedErrors.push(ev.error);
    }
  }

  expect(emittedCalls).toEqual([...parser.getToolCalls()]);
  expect(emittedErrors).toEqual([...parser.getParseErrors()]);

  return {
    text: textParts.join(''),
    toolCalls: emittedCalls,
    parseErrors: emittedErrors,
    finishReason: parser.getFinishReason(),
    suppressedParallelCalls: parser.getSuppressedParallelCalls(),
    bufferedRequiredText: parser.getBufferedRequiredText(),
  };
}

function splitDeterministicRandom(input: string, seed: number): string[] {
  const chunks: string[] = [];
  let state = seed >>> 0;
  let offset = 0;
  while (offset < input.length) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const len = 1 + (state % 7);
    chunks.push(input.slice(offset, offset + len));
    offset += len;
  }
  return chunks;
}

describe('ToolCallStreamParser & parseToolCallsFromText', () => {
  it('generates call_<16-char> URL-safe IDs', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const id = generateToolCallId();
      expect(id).toMatch(/^call_[A-Za-z0-9_-]{16}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(50);
  });

  it('streams text + 1 tool call cleanly across 1-byte and random chunks without leaking sentinel tags', () => {
    const input = [
      'I will inspect package.json first.\n',
      '<gw_tool_call>\n',
      '{"name":"read","arguments":{"filePath":"package.json","limit":50}}\n',
      '</gw_tool_call>',
    ].join('');

    const allowed = ['read', 'grep'];
    let counter = 0;
    const makeOpts = (): ToolCallParserOptions => {
      counter = 0;
      return {
        allowedToolNames: allowed,
        idGenerator: () => {
          counter += 1;
          return `call_fixed_0000000${counter}`;
        },
      };
    };

    const nonStream = parseToolCallsFromText(input, makeOpts());
    expect(nonStream.text).toBe('I will inspect package.json first.\n');
    expect(nonStream.finishReason).toBe('tool_calls');
    expect(nonStream.parseErrors).toEqual([]);
    expect(nonStream.toolCalls).toEqual([
      {
        index: 0,
        id: 'call_fixed_00000001',
        type: 'function',
        function: {
          name: 'read',
          arguments: '{"filePath":"package.json","limit":50}',
        },
      },
    ]);

    // 1-char (1-byte for ASCII) streaming fuzz across OPEN_TAG and CLOSE_TAG
    const oneByte = runWithChunker(input, [...input], makeOpts());
    expect(oneByte.text).toBe(nonStream.text);
    expect(oneByte.toolCalls).toEqual(nonStream.toolCalls);
    expect(oneByte.parseErrors).toEqual([]);
    expect(oneByte.finishReason).toBe('tool_calls');

    // 25 deterministic random-chunk splits
    for (let seed = 1; seed <= 25; seed += 1) {
      const randRes = runWithChunker(input, splitDeterministicRandom(input, seed), makeOpts());
      expect(randRes.text).toBe(nonStream.text);
      expect(randRes.toolCalls).toEqual(nonStream.toolCalls);
      expect(randRes.parseErrors).toEqual([]);
      expect(randRes.finishReason).toBe('tool_calls');
    }
  });

  it('streams normal text immediately and preserves non-tag < sequences including <<gw_tool_call>', () => {
    const parser = new ToolCallStreamParser({ allowedToolNames: ['read'] });

    // Immediate emission before '<'
    expect(parser.push('Hello world ')).toEqual([{ type: 'text_delta', text: 'Hello world ' }]);
    // Partial prefix '<gw_' held in pendingTagBuf
    expect(parser.push('<gw_')).toEqual([]);
    // Mismatch flushes buffered prefix + non-matching char
    expect(parser.push('div> x < 5 ')).toEqual([{ type: 'text_delta', text: '<gw_div> x < 5 ' }]);
    // Double '<' before valid OPEN_TAG must emit first '<' as text and still match <gw_tool_call>!
    const evs = parser.push(
      '<<gw_tool_call>{"name":"read","arguments":{"filePath":"a.ts"}}</gw_tool_call>',
    );
    expect(evs).toHaveLength(2);
    expect(evs[0]).toEqual({ type: 'text_delta', text: '<' });
    expect(evs[1]?.type).toBe('tool_call');
    if (evs[1]?.type === 'tool_call') {
      expect(evs[1].toolCall.function.name).toBe('read');
      expect(evs[1].toolCall.function.arguments).toBe('{"filePath":"a.ts"}');
    }
    expect(parser.flush()).toEqual([]);
    expect(parser.getFinishReason()).toBe('tool_calls');
  });

  it('parses 3 parallel tool calls with incremental indices 0, 1, 2 and distinct IDs', () => {
    const input = [
      'Running 3 checks:\n',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"a.ts"}}</gw_tool_call>',
      '<gw_tool_call>\n{"name":"grep","arguments":{"pattern":"TODO"}}\n</gw_tool_call>\n',
      '<gw_tool_call>{"name":"glob","arguments":{"pattern":"src/**/*.ts"}}</gw_tool_call>',
    ].join('');

    const res = runWithChunker(input, [...input], {
      allowedToolNames: ['read', 'grep', 'glob'],
    });

    expect(res.text).toBe('Running 3 checks:\n\n');
    expect(res.parseErrors).toEqual([]);
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toHaveLength(3);
    expect(res.toolCalls.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(res.toolCalls.map((c) => c.function.name)).toEqual(['read', 'grep', 'glob']);
    expect(new Set(res.toolCalls.map((c) => c.id)).size).toBe(3);
    for (const tc of res.toolCalls) {
      expect(tc.id).toMatch(/^call_[A-Za-z0-9_-]{16}$/);
    }
  });

  it('ignores <gw_tool_call> inside markdown code fences (``` and ~~~) while parsing real calls after fence closes', () => {
    const input = [
      'Example format:\n',
      '```xml\n',
      '<gw_tool_call>\n{"name":"read","arguments":{"filePath":"example.txt"}}\n</gw_tool_call>\n',
      '```\n',
      'And tilde fence:\n',
      '~~~~text\n',
      '```\n',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"still-fenced.txt"}}</gw_tool_call>\n',
      '~~~~\n',
      'Now executing the real call:\n',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"real.ts"}}</gw_tool_call>',
    ].join('');

    // Verify both 1-char streaming and non-stream produce identical results
    const nonStream = parseToolCallsFromText(input, { allowedToolNames: ['read'] });
    const streamed = runWithChunker(input, [...input], { allowedToolNames: ['read'] });

    expect(nonStream.toolCalls).toHaveLength(1);
    expect(nonStream.toolCalls[0]?.function.arguments).toBe('{"filePath":"real.ts"}');
    expect(nonStream.text).toContain('```xml\n<gw_tool_call>');
    expect(nonStream.text).toContain('still-fenced.txt');
    expect(nonStream.text).not.toContain('real.ts');
    expect(nonStream.finishReason).toBe('tool_calls');

    expect(streamed.text).toBe(nonStream.text);
    expect(streamed.toolCalls.map((t) => t.function)).toEqual(
      nonStream.toolCalls.map((t) => t.function),
    );
  });

  it('strips ```json code fence inside <gw_tool_call> and normalizes object/string/null/undefined arguments', () => {
    const input = [
      '<gw_tool_call>\n```json\n{"name":"read","arguments":{"filePath":"a.ts"}}\n```\n</gw_tool_call>',
      '<gw_tool_call>{"name":"ls"}</gw_tool_call>',
      '<gw_tool_call>{"name":"ls","arguments":null}</gw_tool_call>',
      '<gw_tool_call>{"name":"grep","arguments":"{\\"pattern\\":\\"foo\\"}"}</gw_tool_call>',
    ].join('\n');

    const res = parseToolCallsFromText(input, { allowedToolNames: ['read', 'ls', 'grep'] });
    expect(res.parseErrors).toEqual([]);
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls.map((c) => c.function)).toEqual([
      { name: 'read', arguments: '{"filePath":"a.ts"}' },
      { name: 'ls', arguments: '{}' },
      { name: 'ls', arguments: '{}' },
      { name: 'grep', arguments: '{"pattern":"foo"}' },
    ]);
  });

  it('enforces parallel_tool_calls=false by emitting only the first valid tool call', () => {
    const input = [
      '<gw_tool_call>{"name":"unknown_fn","arguments":{}}</gw_tool_call>',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"first.ts"}}</gw_tool_call>',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"second.ts"}}</gw_tool_call>',
      '<gw_tool_call>{"name":"grep","arguments":{"pattern":"third"}}</gw_tool_call>',
    ].join('\n');

    const res = parseToolCallsFromText(input, {
      allowedToolNames: ['read', 'grep'],
      parallelToolCalls: false,
    });

    expect(res.parseErrors).toHaveLength(1);
    expect(res.parseErrors[0]?.code).toBe('unknown_tool');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.index).toBe(0);
    expect(res.toolCalls[0]?.function.arguments).toBe('{"filePath":"first.ts"}');
    expect(res.suppressedParallelCalls).toBe(2);
    expect(res.finishReason).toBe('tool_calls');
  });

  it('never emits broken tool calls on malformed JSON, invalid arguments, unknown tools, or forced mismatch', () => {
    const cases: Array<{
      payload: string;
      expectedCode: ToolCallParseError['code'];
      forced?: string;
    }> = [
      { payload: '{not valid json', expectedCode: 'invalid_json' },
      { payload: '["array-not-object"]', expectedCode: 'invalid_payload' },
      { payload: '{"arguments":{}}', expectedCode: 'invalid_payload' },
      { payload: '{"name":"rm_rf","arguments":{}}', expectedCode: 'unknown_tool' },
      { payload: '{"name":"read","arguments":[1,2,3]}', expectedCode: 'invalid_arguments' },
      { payload: '{"name":"read","arguments":"not-json"}', expectedCode: 'invalid_arguments' },
      {
        payload: '{"name":"grep","arguments":{}}',
        expectedCode: 'forced_tool_mismatch',
        forced: 'read',
      },
    ];

    for (const tc of cases) {
      const res = parseToolCallsFromText(`<gw_tool_call>${tc.payload}</gw_tool_call>`, {
        allowedToolNames: ['read', 'grep'],
        forcedToolName: tc.forced,
        toolChoice: tc.forced ? 'forced' : 'auto',
      });
      expect(res.toolCalls).toEqual([]);
      expect(res.finishReason).toBe('stop');
      expect(res.parseErrors.some((e) => e.code === tc.expectedCode)).toBe(true);
    }
  });

  it('rescues complete JSON on EOF inside unclosed tag and reports unclosed_tag on truncated JSON', () => {
    // Complete JSON, missing closing tag (even with partial '</gw_tool' tail)
    const rescued = runWithChunker(
      'Working...\n<gw_tool_call>{"name":"read","arguments":{"filePath":"eof.ts"}}</gw_tool',
      ['Working...\n<gw_tool_call>{"name":"read",', '"arguments":{"filePath":"eof.ts"}}</gw_tool'],
      { allowedToolNames: ['read'] },
    );
    expect(rescued.text).toBe('Working...\n');
    expect(rescued.parseErrors).toEqual([]);
    expect(rescued.toolCalls).toHaveLength(1);
    expect(rescued.toolCalls[0]?.function.arguments).toBe('{"filePath":"eof.ts"}');
    expect(rescued.finishReason).toBe('tool_calls');

    // Truncated JSON at EOF -> unclosed_tag error, no broken tool call emitted
    const truncated = parseToolCallsFromText(
      'Halfway...\n<gw_tool_call>{"name":"read","arguments":{"filePath":"cut',
      { allowedToolNames: ['read'] },
    );
    expect(truncated.text).toBe('Halfway...\n');
    expect(truncated.toolCalls).toEqual([]);
    expect(truncated.finishReason).toBe('stop');
    expect(truncated.parseErrors).toHaveLength(1);
    expect(truncated.parseErrors[0]?.code).toBe('unclosed_tag');
  });

  it('enforces maxSingleToolCallBytes without OOM and recovers after closing tag', () => {
    const hugeArgs = 'x'.repeat(2048);
    const input = [
      'Start ',
      `<gw_tool_call>{"name":"write","arguments":{"content":"${hugeArgs}"}}</gw_tool_call>`,
      ' After ',
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"ok.ts"}}</gw_tool_call>',
    ].join('');

    const res = runWithChunker(input, splitDeterministicRandom(input, 42), {
      allowedToolNames: ['write', 'read'],
      maxSingleToolCallBytes: 512,
    });

    expect(res.text).toBe('Start  After ');
    expect(res.parseErrors).toHaveLength(1);
    expect(res.parseErrors[0]?.code).toBe('tool_call_too_large');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read');
    expect(res.finishReason).toBe('tool_calls');
  });

  it('buffers leading text for tool_choice=required/forced until a valid tool call arrives, or reports tool_choice_not_satisfied', () => {
    // 1. tool_choice="required" with leading text + valid call -> buffered until tool call arrives
    const parser = new ToolCallStreamParser({
      allowedToolNames: ['read'],
      toolChoice: 'required',
    });
    expect(parser.isBufferingForRequired()).toBe(true);
    expect(parser.push('Let me check that file.\n')).toEqual([]);
    expect(parser.isBufferingForRequired()).toBe(true);

    const onCall = parser.push(
      '<gw_tool_call>{"name":"read","arguments":{"filePath":"a.ts"}}</gw_tool_call>',
    );
    expect(parser.isBufferingForRequired()).toBe(false);
    expect(onCall).toHaveLength(2);
    expect(onCall[0]).toEqual({ type: 'text_delta', text: 'Let me check that file.\n' });
    expect(onCall[1]?.type).toBe('tool_call');
    expect(parser.flush()).toEqual([]);
    expect(parser.getFinishReason()).toBe('tool_calls');

    // 2. tool_choice="required" with plain text only -> 0 premature text events + tool_choice_not_satisfied
    const failed = runWithChunker(
      'I can just answer directly.',
      ['I can ', 'just answer directly.'],
      {
        allowedToolNames: ['read'],
        toolChoice: 'required',
      },
    );
    expect(failed.text).toBe('');
    expect(failed.bufferedRequiredText).toBe('I can just answer directly.');
    expect(failed.toolCalls).toEqual([]);
    expect(failed.finishReason).toBe('stop');
    expect(failed.parseErrors.some((e) => e.code === 'tool_choice_not_satisfied')).toBe(true);
  });

  it('bypasses extraction completely when toolChoice="none" and formats OpenAI SSE deltas accurately', () => {
    const raw = 'Raw tag: <gw_tool_call>{"name":"read","arguments":{}}</gw_tool_call>';
    const res = parseToolCallsFromText(raw, {
      allowedToolNames: ['read'],
      toolChoice: 'none',
    });
    expect(res.text).toBe(raw);
    expect(res.toolCalls).toEqual([]);
    expect(res.finishReason).toBe('stop');

    const [headerDelta, argsDelta] = formatToolCallSseDeltas(
      {
        index: 0,
        id: 'call_1234567890abcdef',
        type: 'function',
        function: { name: 'read', arguments: '{"filePath":"package.json"}' },
      },
      true,
    );
    expect(headerDelta).toEqual({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_1234567890abcdef',
          type: 'function',
          function: { name: 'read', arguments: '' },
        },
      ],
    });
    expect(argsDelta).toEqual({
      tool_calls: [
        {
          index: 0,
          function: { arguments: '{"filePath":"package.json"}' },
        },
      ],
    });
  });

  it('supports custom tagName and flushes trailing partial prefix at EOF in TEXT mode', () => {
    const res = parseToolCallsFromText(
      'Checking <my_call>{"name":"read","arguments":{"filePath":"x.ts"}}</my_call> end <my_c',
      {
        tagName: 'my_call',
        allowedToolNames: ['read'],
      },
    );
    expect(res.text).toBe('Checking  end <my_c');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read');
    expect(res.finishReason).toBe('tool_calls');
  });

  it('allows payloads exactly at maxSingleToolCallBytes even when CLOSE_TAG is split across chunks', () => {
    const prefix = '{"name":"read","arguments":{"p":"';
    const suffix = '"}}';
    const maxBytes = 128;
    const fillerLen = maxBytes - Buffer.byteLength(prefix + suffix, 'utf8');
    const exactPayload = `${prefix}${'a'.repeat(fillerLen)}${suffix}`;
    expect(Buffer.byteLength(exactPayload, 'utf8')).toBe(maxBytes);

    const full = `<gw_tool_call>${exactPayload}</gw_tool_call>`;
    // Split right in the middle of '</gw_tool_call>' so partial close tag sits in toolBuf.
    const splitPoint = '<gw_tool_call>'.length + exactPayload.length + 7;
    const chunks = [full.slice(0, splitPoint), full.slice(splitPoint)];

    const res = runWithChunker(full, chunks, {
      allowedToolNames: ['read'],
      maxSingleToolCallBytes: maxBytes,
    });
    expect(res.parseErrors).toEqual([]);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read');
    expect(res.finishReason).toBe('tool_calls');

    // One byte over the limit MUST still be rejected.
    const tooLargePayload = `${prefix}${'a'.repeat(fillerLen + 1)}${suffix}`;
    const tooLargeFull = `<gw_tool_call>${tooLargePayload}</gw_tool_call>`;
    const tooLargeRes = runWithChunker(tooLargeFull, [...tooLargeFull], {
      allowedToolNames: ['read'],
      maxSingleToolCallBytes: maxBytes,
    });
    expect(tooLargeRes.toolCalls).toEqual([]);
    expect(tooLargeRes.parseErrors.some((e) => e.code === 'tool_call_too_large')).toBe(true);
  });
});
