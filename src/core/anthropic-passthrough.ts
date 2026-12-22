import { ANTHROPIC_VERSION, parseAnthropicUsageFields } from '../adapters/upstream/anthropic.js';
import { isRecord, mergeHeaders } from '../adapters/upstream/http-utils.js';
import type { ProviderConfig } from '../config/schema.js';
import type { CanonicalUsage } from './canonical.js';

const MAX_SSE_LINE_CHARS = 256 * 1024;

export interface AnthropicClientHeaders {
  anthropicVersion?: string;
  anthropicBeta?: string;
}

export function extractWhitelistedAnthropicHeaders(headers: Headers): AnthropicClientHeaders {
  const result: AnthropicClientHeaders = {};
  const version = headers.get('anthropic-version')?.trim();
  if (version && version.length > 0) {
    result.anthropicVersion = version;
  }
  const beta = headers.get('anthropic-beta')?.trim();
  if (beta && beta.length > 0) {
    result.anthropicBeta = beta;
  }
  return result;
}

export function buildAnthropicPassthroughHeaders(
  providerConfig: ProviderConfig,
  apiKey: string,
  clientHeaders: AnthropicClientHeaders,
  isStream: boolean,
): Headers {
  const requiredHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': clientHeaders.anthropicVersion ?? ANTHROPIC_VERSION,
    accept: isStream ? 'text/event-stream' : 'application/json',
  };
  if (clientHeaders.anthropicBeta !== undefined && clientHeaders.anthropicBeta.length > 0) {
    requiredHeaders['anthropic-beta'] = clientHeaders.anthropicBeta;
  }
  return mergeHeaders(providerConfig.defaultHeaders, requiredHeaders);
}

export function extractAnthropicNonStreamUsageFromParsed(
  parsed: unknown,
): CanonicalUsage | undefined {
  if (!isRecord(parsed)) {
    return undefined;
  }
  return parseAnthropicUsageFields(parsed.usage);
}

export function extractAnthropicNonStreamUsage(rawText: string): CanonicalUsage | undefined {
  try {
    return extractAnthropicNonStreamUsageFromParsed(JSON.parse(rawText));
  } catch {
    return undefined;
  }
}

export class AnthropicSseUsageTap {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private buffer = '';
  private currentEvent: string | undefined;
  private dataLines: string[] = [];
  private discardingCurrentLine = false;
  private discardingCurrentFrameData = false;
  private currentFrameDataChars = 0;

  usage?: CanonicalUsage;
  firstTokenAtMs: number | null = null;
  sawMessageStart = false;
  sawContent = false;
  sawError = false;
  errorPayload: Record<string, unknown> | undefined;

  feed(chunk: Uint8Array, nowMs: number = Date.now()): void {
    try {
      const text = this.decoder.decode(chunk, { stream: true });
      if (text.length === 0) {
        return;
      }
      this.appendText(text, false, nowMs);
    } catch {
      // Usage tap must never disrupt or fail the pass-through client stream.
    }
  }

  finish(nowMs: number = Date.now()): void {
    try {
      const trailing = this.decoder.decode();
      this.appendText(trailing, true, nowMs);
    } catch {
      // Usage tap must never disrupt or fail the pass-through client stream.
    }
  }

  private appendText(text: string, isFinal: boolean, nowMs: number): void {
    if (text.length > 0) {
      if (this.discardingCurrentLine) {
        const nlIdx = text.indexOf('\n');
        const crIdx = text.indexOf('\r');
        let breakIdx = -1;
        if (nlIdx !== -1 && crIdx !== -1) {
          breakIdx = Math.min(nlIdx, crIdx);
        } else if (nlIdx !== -1) {
          breakIdx = nlIdx;
        } else if (crIdx !== -1) {
          breakIdx = crIdx;
        }
        if (breakIdx === -1) {
          return;
        }
        this.discardingCurrentLine = false;
        this.discardingCurrentFrameData = true;
        this.buffer = text.slice(breakIdx + 1);
      } else {
        this.buffer += text;
      }
    }

    let start = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch === '\n') {
        const line = this.buffer.slice(start, i);
        this.processLine(line, nowMs);
        start = i + 1;
      } else if (ch === '\r') {
        if (i + 1 === this.buffer.length && !isFinal) {
          break;
        }
        const line = this.buffer.slice(start, i);
        this.processLine(line, nowMs);
        if (this.buffer[i + 1] === '\n') {
          i += 1;
        }
        start = i + 1;
      }
    }

    this.buffer = this.buffer.slice(start);
    if (this.buffer.length > MAX_SSE_LINE_CHARS) {
      this.buffer = '';
      this.discardingCurrentLine = true;
      this.discardingCurrentFrameData = true;
      this.dataLines = [];
      this.currentFrameDataChars = 0;
    }

    if (isFinal) {
      if (this.buffer.length > 0) {
        this.processLine(this.buffer, nowMs);
        this.buffer = '';
      }
      this.processLine('', nowMs);
    }
  }

  private processLine(line: string, nowMs: number): void {
    if (line.length === 0) {
      const event = this.currentEvent;
      const shouldParse = !this.discardingCurrentFrameData && this.dataLines.length > 0;
      const data = shouldParse ? this.dataLines.join('\n') : '';
      this.currentEvent = undefined;
      this.dataLines = [];
      this.discardingCurrentFrameData = false;
      this.currentFrameDataChars = 0;

      if (shouldParse) {
        this.processFrame(event, data, nowMs);
      }
      return;
    }

    if (line.startsWith(':')) {
      return;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      this.currentEvent = value;
    } else if (field === 'data') {
      if (this.discardingCurrentFrameData) {
        return;
      }
      this.currentFrameDataChars += value.length;
      if (this.currentFrameDataChars > MAX_SSE_LINE_CHARS) {
        this.discardingCurrentFrameData = true;
        this.dataLines = [];
        return;
      }
      this.dataLines.push(value);
    }
  }

  private processFrame(event: string | undefined, rawData: string, nowMs: number): void {
    const trimmed = rawData.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const eventType = event ?? (typeof parsed.type === 'string' ? parsed.type : undefined);

    if (eventType === 'ping') {
      return;
    }

    if (eventType === 'error' || isRecord(parsed.error)) {
      this.sawError = true;
      this.errorPayload = parsed;
      return;
    }

    if (eventType === 'message_start') {
      this.sawMessageStart = true;
      const msg = isRecord(parsed.message) ? parsed.message : undefined;
      this.usage = parseAnthropicUsageFields(msg?.usage, this.usage);
      return;
    }

    if (eventType === 'content_block_start') {
      this.sawContent = true;
      const block = isRecord(parsed.content_block) ? parsed.content_block : undefined;
      if (this.firstTokenAtMs === null && block) {
        if (
          block.type === 'tool_use' ||
          (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) ||
          (block.type === 'thinking' &&
            typeof block.thinking === 'string' &&
            block.thinking.length > 0)
        ) {
          this.firstTokenAtMs = nowMs;
        }
      }
      return;
    }

    if (eventType === 'content_block_delta') {
      this.sawContent = true;
      const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
      if (this.firstTokenAtMs === null && delta) {
        if (
          (delta.type === 'text_delta' &&
            typeof delta.text === 'string' &&
            delta.text.length > 0) ||
          (delta.type === 'thinking_delta' &&
            typeof delta.thinking === 'string' &&
            delta.thinking.length > 0) ||
          (delta.type === 'input_json_delta' &&
            typeof delta.partial_json === 'string' &&
            delta.partial_json.length > 0)
        ) {
          this.firstTokenAtMs = nowMs;
        }
      }
      return;
    }

    if (eventType === 'message_delta') {
      this.usage = parseAnthropicUsageFields(parsed.usage, this.usage);
    }
  }
}
