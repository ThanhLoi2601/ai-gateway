import { randomBytes } from 'node:crypto';
import { DEFAULT_TOOL_CALLING_CONFIG, TOOL_TAG_NAME_REGEX } from '../config/schema.js';
import { isRecord } from './types.js';

const TOOL_CALL_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-';
const DEFAULT_REQUIRED_BUFFER_MAX_BYTES = 16384;

export function generateToolCallId(): string {
  const bytes = randomBytes(16);
  let suffix = '';
  for (let i = 0; i < 16; i += 1) {
    suffix += TOOL_CALL_ID_ALPHABET[(bytes[i] ?? 0) & 63] ?? '0';
  }
  return `call_${suffix}`;
}

export interface ParsedToolCall {
  index: number;
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type ToolCallParseErrorCode =
  | 'invalid_json'
  | 'invalid_payload'
  | 'unknown_tool'
  | 'forced_tool_mismatch'
  | 'invalid_arguments'
  | 'tool_call_too_large'
  | 'unclosed_tag'
  | 'tool_choice_not_satisfied';

export interface ToolCallParseError {
  code: ToolCallParseErrorCode;
  message: string;
}

export type ToolParserEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; toolCall: ParsedToolCall }
  | { type: 'parse_error'; error: ToolCallParseError };

export interface ToolCallParserOptions {
  tagName?: string;
  allowedToolNames: ReadonlySet<string> | readonly string[];
  forcedToolName?: string;
  toolChoice?: 'auto' | 'none' | 'required' | 'forced';
  parallelToolCalls?: boolean;
  maxSingleToolCallBytes?: number;
  requiredBufferMaxBytes?: number;
  idGenerator?: () => string;
}

export type ToolCallValidationResult =
  | { ok: true; name: string; arguments: string }
  | { ok: false; error: ToolCallParseError };

export interface ParseToolCallsResult {
  text: string;
  toolCalls: ParsedToolCall[];
  parseErrors: ToolCallParseError[];
  finishReason: 'tool_calls' | 'stop';
  suppressedParallelCalls: number;
}

function stripOuterCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const multilineMatch = trimmed.match(
    /^(`{3,}|~{3,})[ \t]*[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/,
  );
  if (multilineMatch && multilineMatch[2] !== undefined) {
    return multilineMatch[2].trim();
  }
  const compactMatch = trimmed.match(/^(`{3,}|~{3,})(?:json)?\s*([\s\S]*?)\1$/i);
  if (compactMatch?.[2]?.trim().startsWith('{')) {
    return compactMatch[2].trim();
  }
  return trimmed;
}

export function parseAndValidateToolCall(
  rawPayload: string,
  allowedToolNames: ReadonlySet<string>,
  forcedToolName?: string,
  tagName: string = DEFAULT_TOOL_CALLING_CONFIG.tagName,
): ToolCallValidationResult {
  const cleaned = stripOuterCodeFence(rawPayload);
  if (cleaned.length === 0) {
    return {
      ok: false,
      error: {
        code: 'invalid_json',
        message: `Empty payload inside <${tagName}>`,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return {
      ok: false,
      error: {
        code: 'invalid_json',
        message: `Invalid JSON inside <${tagName}>`,
      },
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: {
        code: 'invalid_payload',
        message: `Payload inside <${tagName}> must be a JSON object`,
      },
    };
  }

  if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
    return {
      ok: false,
      error: {
        code: 'invalid_payload',
        message: `Tool call inside <${tagName}> must contain a non-empty string "name"`,
      },
    };
  }

  const toolName = parsed.name.trim();
  if (forcedToolName !== undefined && toolName !== forcedToolName) {
    return {
      ok: false,
      error: {
        code: 'forced_tool_mismatch',
        message: `Expected forced tool "${forcedToolName}", got "${toolName}"`,
      },
    };
  }

  if (!allowedToolNames.has(toolName)) {
    const allowedList = [...allowedToolNames].join(', ');
    return {
      ok: false,
      error: {
        code: 'unknown_tool',
        message: `Unknown tool "${toolName}", allowed tools: [${allowedList}]`,
      },
    };
  }

  const rawArgs = parsed.arguments;
  let normalizedArguments: string;

  if (rawArgs === undefined || rawArgs === null) {
    normalizedArguments = '{}';
  } else if (isRecord(rawArgs)) {
    normalizedArguments = JSON.stringify(rawArgs);
  } else if (typeof rawArgs === 'string') {
    const trimmedArgs = rawArgs.trim();
    if (trimmedArgs.length === 0) {
      normalizedArguments = '{}';
    } else {
      try {
        const reparsed: unknown = JSON.parse(trimmedArgs);
        if (!isRecord(reparsed)) {
          return {
            ok: false,
            error: {
              code: 'invalid_arguments',
              message: `Tool call "${toolName}" arguments string must parse to a JSON object`,
            },
          };
        }
        normalizedArguments = JSON.stringify(reparsed);
      } catch {
        return {
          ok: false,
          error: {
            code: 'invalid_arguments',
            message: `Tool call "${toolName}" arguments string is not valid JSON`,
          },
        };
      }
    }
  } else {
    return {
      ok: false,
      error: {
        code: 'invalid_arguments',
        message: `Tool call "${toolName}" arguments must be a JSON object`,
      },
    };
  }

  return {
    ok: true,
    name: toolName,
    arguments: normalizedArguments,
  };
}

type ParserState = 'TEXT' | 'IN_TOOL_CALL' | 'IN_TOOL_CALL_OVERFLOW';

interface FenceLineState {
  phase: 'leading_spaces' | 'fence_chars' | 'after_fence' | 'other';
  leadingSpaces: number;
  fenceChar: '`' | '~' | null;
  fenceCount: number;
  closingInvalid: boolean;
  backtickInInfo: boolean;
}

function createInitialFenceLineState(): FenceLineState {
  return {
    phase: 'leading_spaces',
    leadingSpaces: 0,
    fenceChar: null,
    fenceCount: 0,
    closingInvalid: false,
    backtickInInfo: false,
  };
}

function stripTrailingPartialTag(payload: string, closeTag: string): string {
  const maxCheck = Math.min(payload.length, closeTag.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (payload.endsWith(closeTag.slice(0, len))) {
      return payload.slice(0, payload.length - len);
    }
  }
  return payload;
}

export class ToolCallStreamParser {
  private readonly tagName: string;
  private readonly openTag: string;
  private readonly closeTag: string;
  private readonly allowedToolNames: ReadonlySet<string>;
  private readonly forcedToolName?: string;
  private readonly toolChoice: 'auto' | 'none' | 'required' | 'forced';
  private readonly parallelToolCalls: boolean;
  private readonly maxSingleToolCallBytes: number;
  private readonly requiredBufferMaxBytes: number;
  private readonly idGenerator: () => string;

  private state: ParserState = 'TEXT';
  private pendingTagBuf = '';
  private toolBuf = '';
  private toolBufBytes = 0;
  private overflowTail = '';

  // Markdown code fence tracking at line start.
  private inCodeFence = false;
  private activeFenceChar: '`' | '~' | null = null;
  private activeFenceLen = 0;
  private lineState: FenceLineState = createInitialFenceLineState();

  // Optional pre-first-byte buffering for tool_choice="required" / forced function.
  private bufferingForRequired: boolean;
  private requiredBufferedText = '';
  private requiredBufferedBytes = 0;

  private readonly emittedToolCalls: ParsedToolCall[] = [];
  private readonly parseErrors: ToolCallParseError[] = [];
  private suppressedParallelCalls = 0;
  private flushed = false;

  constructor(options: ToolCallParserOptions) {
    const tagName = options.tagName ?? DEFAULT_TOOL_CALLING_CONFIG.tagName;
    if (!TOOL_TAG_NAME_REGEX.test(tagName)) {
      throw new Error(`Invalid tool tagName "${tagName}". Must match ^[a-z0-9_]{3,32}$.`);
    }
    this.tagName = tagName;
    this.openTag = `<${tagName}>`;
    this.closeTag = `</${tagName}>`;
    this.allowedToolNames =
      options.allowedToolNames instanceof Set
        ? options.allowedToolNames
        : new Set(options.allowedToolNames);
    this.forcedToolName = options.forcedToolName;
    this.toolChoice =
      options.toolChoice ?? (options.forcedToolName !== undefined ? 'forced' : 'auto');
    this.parallelToolCalls = options.parallelToolCalls ?? true;
    this.maxSingleToolCallBytes =
      options.maxSingleToolCallBytes ?? DEFAULT_TOOL_CALLING_CONFIG.maxSingleToolCallBytes;
    this.requiredBufferMaxBytes =
      options.requiredBufferMaxBytes ?? DEFAULT_REQUIRED_BUFFER_MAX_BYTES;
    this.idGenerator = options.idGenerator ?? generateToolCallId;
    this.bufferingForRequired = this.toolChoice === 'required' || this.toolChoice === 'forced';
  }

  push(chunk: string): ToolParserEvent[] {
    if (this.flushed || chunk.length === 0) {
      return [];
    }

    if (this.toolChoice === 'none') {
      return [{ type: 'text_delta', text: chunk }];
    }

    const events: ToolParserEvent[] = [];
    let pendingEmitText = '';

    const flushPendingEmitText = (): void => {
      if (pendingEmitText.length === 0) {
        return;
      }
      this.emitText(pendingEmitText, events);
      pendingEmitText = '';
    };

    let i = 0;
    while (i < chunk.length) {
      if (this.state === 'TEXT') {
        const ch = chunk[i] as string;

        if (this.inCodeFence) {
          pendingEmitText += ch;
          this.advanceFenceTrackerChar(ch);
          i += 1;
          continue;
        }

        if (this.pendingTagBuf.length > 0) {
          const candidate = this.pendingTagBuf + ch;
          if (candidate === this.openTag) {
            flushPendingEmitText();
            this.pendingTagBuf = '';
            this.markLineNonFence();
            this.state = 'IN_TOOL_CALL';
            this.toolBuf = '';
            this.toolBufBytes = 0;
          } else if (this.openTag.startsWith(candidate)) {
            this.pendingTagBuf = candidate;
          } else if (ch === '<') {
            pendingEmitText += this.pendingTagBuf;
            this.advanceFenceTrackerText(this.pendingTagBuf);
            this.pendingTagBuf = '<';
          } else {
            pendingEmitText += candidate;
            this.advanceFenceTrackerText(candidate);
            this.pendingTagBuf = '';
          }
          i += 1;
          continue;
        }

        if (ch === '<') {
          this.pendingTagBuf = '<';
          i += 1;
          continue;
        }

        pendingEmitText += ch;
        this.advanceFenceTrackerChar(ch);
        i += 1;
        continue;
      }

      if (this.state === 'IN_TOOL_CALL') {
        flushPendingEmitText();
        const remaining = chunk.slice(i);
        const prevLen = this.toolBuf.length;
        const tailLen = Math.min(prevLen, this.closeTag.length - 1);
        const searchTail = tailLen > 0 ? this.toolBuf.slice(prevLen - tailLen) : '';
        const combined = searchTail + remaining;
        const closeIdx = combined.indexOf(this.closeTag);

        if (closeIdx !== -1) {
          const prefixLen = prevLen - tailLen;
          const rawPayload = this.toolBuf.slice(0, prefixLen) + combined.slice(0, closeIdx);
          const payloadBytes = Buffer.byteLength(rawPayload, 'utf8');
          const consumedFromRemaining = closeIdx + this.closeTag.length - tailLen;
          i += consumedFromRemaining;

          this.toolBuf = '';
          this.toolBufBytes = 0;
          this.state = 'TEXT';
          this.markLineNonFence();

          if (payloadBytes > this.maxSingleToolCallBytes) {
            this.recordParseError(
              {
                code: 'tool_call_too_large',
                message: `Single tool call block (${payloadBytes} bytes) exceeds maxSingleToolCallBytes (${this.maxSingleToolCallBytes} bytes)`,
              },
              events,
            );
          } else {
            this.handleCompletedToolPayload(rawPayload, events);
          }
          continue;
        }

        const addedBytes = Buffer.byteLength(remaining, 'utf8');
        if (
          this.toolBufBytes + addedBytes >
          this.maxSingleToolCallBytes + this.closeTag.length - 1
        ) {
          this.recordParseError(
            {
              code: 'tool_call_too_large',
              message: `Single tool call block exceeds maxSingleToolCallBytes (${this.maxSingleToolCallBytes} bytes)`,
            },
            events,
          );
          this.overflowTail = combined.slice(-(this.closeTag.length - 1));
          this.toolBuf = '';
          this.toolBufBytes = 0;
          this.state = 'IN_TOOL_CALL_OVERFLOW';
          i = chunk.length;
          continue;
        }

        this.toolBuf += remaining;
        this.toolBufBytes += addedBytes;
        i = chunk.length;
        continue;
      }

      // IN_TOOL_CALL_OVERFLOW: discard until CLOSE_TAG without buffering in memory.
      const remaining = chunk.slice(i);
      const combined = this.overflowTail + remaining;
      const closeIdx = combined.indexOf(this.closeTag);
      if (closeIdx !== -1) {
        const consumedFromRemaining = closeIdx + this.closeTag.length - this.overflowTail.length;
        i += consumedFromRemaining;
        this.overflowTail = '';
        this.state = 'TEXT';
        this.markLineNonFence();
      } else {
        this.overflowTail = combined.slice(-(this.closeTag.length - 1));
        i = chunk.length;
      }
    }

    flushPendingEmitText();
    return events;
  }

  flush(): ToolParserEvent[] {
    if (this.flushed) {
      return [];
    }
    this.flushed = true;

    if (this.toolChoice === 'none') {
      return [];
    }

    const events: ToolParserEvent[] = [];

    if (this.state === 'TEXT' && this.pendingTagBuf.length > 0) {
      this.emitText(this.pendingTagBuf, events);
      this.pendingTagBuf = '';
    } else if (this.state === 'IN_TOOL_CALL') {
      const candidate = stripTrailingPartialTag(this.toolBuf, this.closeTag);
      const candidateBytes = Buffer.byteLength(candidate, 'utf8');
      if (candidateBytes > this.maxSingleToolCallBytes) {
        this.recordParseError(
          {
            code: 'tool_call_too_large',
            message: `Single tool call block (${candidateBytes} bytes) exceeds maxSingleToolCallBytes (${this.maxSingleToolCallBytes} bytes)`,
          },
          events,
        );
      } else {
        const validation = parseAndValidateToolCall(
          candidate,
          this.allowedToolNames,
          this.forcedToolName,
          this.tagName,
        );
        if (validation.ok) {
          this.emitValidToolCall(validation.name, validation.arguments, events);
        } else {
          const code =
            validation.error.code === 'invalid_json' ? 'unclosed_tag' : validation.error.code;
          this.recordParseError(
            {
              code,
              message:
                code === 'unclosed_tag'
                  ? `Reached EOF before closing </${this.tagName}> tag with incomplete JSON`
                  : validation.error.message,
            },
            events,
          );
        }
      }
      this.toolBuf = '';
      this.toolBufBytes = 0;
      this.state = 'TEXT';
    } else if (this.state === 'IN_TOOL_CALL_OVERFLOW') {
      this.overflowTail = '';
      this.state = 'TEXT';
    }

    if (
      (this.toolChoice === 'required' || this.toolChoice === 'forced') &&
      this.emittedToolCalls.length === 0
    ) {
      this.recordParseError(
        {
          code: 'tool_choice_not_satisfied',
          message:
            this.toolChoice === 'forced' && this.forcedToolName
              ? `Model did not emit required forced tool call "${this.forcedToolName}"`
              : 'Model did not emit any valid tool call while tool_choice="required"',
        },
        events,
      );
    }

    return events;
  }

  getToolCalls(): readonly ParsedToolCall[] {
    return this.emittedToolCalls;
  }

  getParseErrors(): readonly ToolCallParseError[] {
    return this.parseErrors;
  }

  getFinishReason(): 'tool_calls' | 'stop' {
    return this.emittedToolCalls.length > 0 ? 'tool_calls' : 'stop';
  }

  getSuppressedParallelCalls(): number {
    return this.suppressedParallelCalls;
  }

  getBufferedRequiredText(): string {
    return this.requiredBufferedText;
  }

  isBufferingForRequired(): boolean {
    return this.bufferingForRequired;
  }

  private emitText(text: string, events: ToolParserEvent[]): void {
    if (text.length === 0) {
      return;
    }

    if (this.bufferingForRequired) {
      const nextBytes = this.requiredBufferedBytes + Buffer.byteLength(text, 'utf8');
      if (nextBytes <= this.requiredBufferMaxBytes) {
        this.requiredBufferedText += text;
        this.requiredBufferedBytes = nextBytes;
        return;
      }
      // Exceeded required buffer cap (16 KB): flush buffered text to keep memory bounded.
      this.bufferingForRequired = false;
      const combined = this.requiredBufferedText + text;
      this.requiredBufferedText = '';
      this.requiredBufferedBytes = 0;
      this.pushCoalescedTextEvent(combined, events);
      return;
    }

    this.pushCoalescedTextEvent(text, events);
  }

  private pushCoalescedTextEvent(text: string, events: ToolParserEvent[]): void {
    if (text.length === 0) {
      return;
    }
    const last = events[events.length - 1];
    if (last && last.type === 'text_delta') {
      last.text += text;
      return;
    }
    events.push({ type: 'text_delta', text });
  }

  private handleCompletedToolPayload(rawPayload: string, events: ToolParserEvent[]): void {
    const validation = parseAndValidateToolCall(
      rawPayload,
      this.allowedToolNames,
      this.forcedToolName,
      this.tagName,
    );
    if (!validation.ok) {
      this.recordParseError(validation.error, events);
      return;
    }
    this.emitValidToolCall(validation.name, validation.arguments, events);
  }

  private emitValidToolCall(name: string, argsJson: string, events: ToolParserEvent[]): void {
    if (!this.parallelToolCalls && this.emittedToolCalls.length >= 1) {
      this.suppressedParallelCalls += 1;
      return;
    }

    if (this.bufferingForRequired) {
      this.bufferingForRequired = false;
      if (this.requiredBufferedText.length > 0) {
        this.pushCoalescedTextEvent(this.requiredBufferedText, events);
        this.requiredBufferedText = '';
        this.requiredBufferedBytes = 0;
      }
    }

    const toolCall: ParsedToolCall = {
      index: this.emittedToolCalls.length,
      id: this.idGenerator(),
      type: 'function',
      function: {
        name,
        arguments: argsJson,
      },
    };
    this.emittedToolCalls.push(toolCall);
    events.push({ type: 'tool_call', toolCall });
  }

  private recordParseError(error: ToolCallParseError, events: ToolParserEvent[]): void {
    this.parseErrors.push(error);
    events.push({ type: 'parse_error', error });
  }

  private markLineNonFence(): void {
    this.lineState.phase = 'other';
  }

  private advanceFenceTrackerText(text: string): void {
    for (let i = 0; i < text.length; i += 1) {
      this.advanceFenceTrackerChar(text[i] as string);
    }
  }

  private advanceFenceTrackerChar(ch: string): void {
    if (ch === '\n') {
      if (!this.inCodeFence) {
        if (
          this.lineState.fenceChar !== null &&
          this.lineState.fenceCount >= 3 &&
          !(this.lineState.fenceChar === '`' && this.lineState.backtickInInfo)
        ) {
          this.inCodeFence = true;
          this.activeFenceChar = this.lineState.fenceChar;
          this.activeFenceLen = this.lineState.fenceCount;
        }
      } else if (
        this.lineState.fenceChar === this.activeFenceChar &&
        this.lineState.fenceCount >= this.activeFenceLen &&
        !this.lineState.closingInvalid
      ) {
        this.inCodeFence = false;
        this.activeFenceChar = null;
        this.activeFenceLen = 0;
      }
      this.lineState = createInitialFenceLineState();
      return;
    }

    if (ch === '\r') {
      return;
    }

    if (this.lineState.phase === 'other') {
      return;
    }

    if (this.lineState.phase === 'leading_spaces') {
      if (ch === ' ' && this.lineState.leadingSpaces < 3) {
        this.lineState.leadingSpaces += 1;
        return;
      }
      if (ch === '`' || ch === '~') {
        this.lineState.phase = 'fence_chars';
        this.lineState.fenceChar = ch;
        this.lineState.fenceCount = 1;
        return;
      }
      this.lineState.phase = 'other';
      return;
    }

    if (this.lineState.phase === 'fence_chars') {
      if (ch === this.lineState.fenceChar) {
        this.lineState.fenceCount += 1;
        return;
      }
      if (this.lineState.fenceCount < 3) {
        this.lineState.phase = 'other';
        this.lineState.fenceChar = null;
        this.lineState.fenceCount = 0;
        return;
      }
      this.lineState.phase = 'after_fence';
      if (ch !== ' ' && ch !== '\t') {
        this.lineState.closingInvalid = true;
      }
      if (ch === '`') {
        this.lineState.backtickInInfo = true;
      }
      return;
    }

    // phase === 'after_fence'
    if (ch !== ' ' && ch !== '\t') {
      this.lineState.closingInvalid = true;
    }
    if (ch === '`') {
      this.lineState.backtickInInfo = true;
    }
  }
}

export function parseToolCallsFromText(
  fullText: string,
  options: ToolCallParserOptions,
): ParseToolCallsResult {
  const parser = new ToolCallStreamParser(options);
  const textParts: string[] = [];

  for (const event of parser.push(fullText)) {
    if (event.type === 'text_delta') {
      textParts.push(event.text);
    }
  }
  for (const event of parser.flush()) {
    if (event.type === 'text_delta') {
      textParts.push(event.text);
    }
  }

  return {
    text: textParts.join(''),
    toolCalls: [...parser.getToolCalls()],
    parseErrors: [...parser.getParseErrors()],
    finishReason: parser.getFinishReason(),
    suppressedParallelCalls: parser.getSuppressedParallelCalls(),
  };
}

export interface OpenAiToolCallDeltaChunk {
  role?: 'assistant';
  tool_calls: Array<{
    index: number;
    id?: string;
    type?: 'function';
    function: {
      name?: string;
      arguments: string;
    };
  }>;
}

export function formatToolCallSseDeltas(
  toolCall: ParsedToolCall,
  includeRole: boolean,
): [OpenAiToolCallDeltaChunk, OpenAiToolCallDeltaChunk] {
  const headerDelta: OpenAiToolCallDeltaChunk = {
    tool_calls: [
      {
        index: toolCall.index,
        id: toolCall.id,
        type: 'function',
        function: {
          name: toolCall.function.name,
          arguments: '',
        },
      },
    ],
  };
  if (includeRole) {
    headerDelta.role = 'assistant';
  }
  const argsDelta: OpenAiToolCallDeltaChunk = {
    tool_calls: [
      {
        index: toolCall.index,
        function: {
          arguments: toolCall.function.arguments,
        },
      },
    ],
  };
  return [headerDelta, argsDelta];
}
