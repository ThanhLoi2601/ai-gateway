import { isRecord, mergeHeaders } from '../adapters/upstream/http-utils.js';
import { parseOpenAISseErrorPayload } from '../adapters/upstream/openai.js';
import type { ProviderConfig, ProviderType } from '../config/schema.js';
import type { CanonicalUsage } from './canonical.js';
import { GatewayError } from './errors.js';

const MAX_SSE_LINE_CHARS = 256 * 1024;

export interface ValidatedOpenAIResponsesRequest {
  requestedModel: string;
  stream: boolean;
  rawPayload: Record<string, unknown>;
}

export function validateOpenAIResponsesRequest(rawBody: unknown): ValidatedOpenAIResponsesRequest {
  if (!isRecord(rawBody)) {
    throw new GatewayError({
      message: 'Request body must be a JSON object',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_body',
      failureKind: 'client_error',
    });
  }

  if (typeof rawBody.model !== 'string' || rawBody.model.trim().length === 0) {
    throw new GatewayError({
      message: 'model: must be a non-empty string',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_body',
      param: 'model',
      failureKind: 'client_error',
    });
  }

  if (rawBody.stream !== undefined && typeof rawBody.stream !== 'boolean') {
    throw new GatewayError({
      message: 'stream: must be a boolean',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_body',
      param: 'stream',
      failureKind: 'client_error',
    });
  }

  return {
    requestedModel: rawBody.model.trim(),
    stream: rawBody.stream === true,
    rawPayload: rawBody,
  };
}

export function isProviderSupportedForResponses(
  providerType: ProviderType,
  providerId: string,
  presetId?: string | null,
): boolean {
  if (providerType === 'openai') {
    return true;
  }
  if (providerType === 'openai_compat') {
    if (providerId === 'host-cli-bridge' || presetId === 'host-cli-bridge') {
      return false;
    }
    return true;
  }
  return false;
}

export function buildOpenAIResponsesUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/responses`;
}

export function buildOpenAIResponsesHeaders(
  providerConfig: ProviderConfig,
  apiKey: string,
  isStream: boolean,
): Headers {
  return mergeHeaders(providerConfig.defaultHeaders, {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    accept: isStream ? 'text/event-stream' : 'application/json',
  });
}

export function parseOpenAIResponsesUsageFields(raw: unknown): CanonicalUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const outputDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined;

  const hasInput = typeof raw.input_tokens === 'number';
  const hasOutput = typeof raw.output_tokens === 'number';
  const hasCached = inputDetails !== undefined && typeof inputDetails.cached_tokens === 'number';
  const hasReasoning =
    outputDetails !== undefined && typeof outputDetails.reasoning_tokens === 'number';

  if (!hasInput && !hasOutput && !hasCached && !hasReasoning) {
    return undefined;
  }

  const usage: CanonicalUsage = {
    inputTokens: typeof raw.input_tokens === 'number' ? raw.input_tokens : 0,
    outputTokens: typeof raw.output_tokens === 'number' ? raw.output_tokens : 0,
  };

  if (hasCached && typeof inputDetails.cached_tokens === 'number') {
    usage.cacheReadTokens = inputDetails.cached_tokens;
  }
  if (hasReasoning && typeof outputDetails.reasoning_tokens === 'number') {
    usage.reasoningTokens = outputDetails.reasoning_tokens;
  }

  return usage;
}

export function extractOpenAIResponsesNonStreamUsageFromParsed(
  parsed: unknown,
): CanonicalUsage | undefined {
  if (!isRecord(parsed)) {
    return undefined;
  }
  const direct = parseOpenAIResponsesUsageFields(parsed.usage);
  if (direct) {
    return direct;
  }
  if (isRecord(parsed.response)) {
    return parseOpenAIResponsesUsageFields(parsed.response.usage);
  }
  return undefined;
}

export function mapOpenAIResponsesErrorPayload(
  payload: Record<string, unknown>,
  providerId: string,
  model: string,
  credentialLabel: string,
): GatewayError {
  if (isRecord(payload.response) && isRecord(payload.response.error)) {
    return parseOpenAISseErrorPayload(
      { error: payload.response.error },
      providerId,
      model,
      credentialLabel,
    );
  }
  return parseOpenAISseErrorPayload(payload, providerId, model, credentialLabel);
}

const CONTENT_DELTA_EVENTS: ReadonlySet<string> = new Set([
  'response.output_text.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.function_call_arguments.delta',
  'response.refusal.delta',
]);

export class OpenAIResponsesSseUsageTap {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private buffer = '';
  private currentEvent: string | undefined;
  private dataLines: string[] = [];
  private discardingCurrentLine = false;
  private discardingCurrentFrameData = false;
  private currentFrameDataChars = 0;

  usage?: CanonicalUsage;
  firstTokenAtMs: number | null = null;
  sawResponseCreated = false;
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
    if (trimmed.length === 0 || trimmed === '[DONE]') {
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

    if (eventType === 'error' || isRecord(parsed.error)) {
      this.sawError = true;
      this.errorPayload = parsed;
      return;
    }

    if (eventType === 'response.created' || eventType === 'response.in_progress') {
      this.sawResponseCreated = true;
      return;
    }

    if (
      eventType === 'response.completed' ||
      eventType === 'response.incomplete' ||
      eventType === 'response.failed'
    ) {
      const responseObj = isRecord(parsed.response) ? parsed.response : undefined;
      const extracted =
        parseOpenAIResponsesUsageFields(responseObj?.usage) ??
        parseOpenAIResponsesUsageFields(parsed.usage);
      if (extracted) {
        this.usage = extracted;
      }
      if (eventType === 'response.failed') {
        this.sawError = true;
        this.errorPayload =
          responseObj && isRecord(responseObj.error) ? { error: responseObj.error } : parsed;
      }
      return;
    }

    if (eventType !== undefined && CONTENT_DELTA_EVENTS.has(eventType)) {
      this.sawContent = true;
      if (
        this.firstTokenAtMs === null &&
        typeof parsed.delta === 'string' &&
        parsed.delta.length > 0
      ) {
        this.firstTokenAtMs = nowMs;
      }
      return;
    }

    if (eventType === 'response.output_item.added') {
      this.sawContent = true;
      const item = isRecord(parsed.item) ? parsed.item : undefined;
      if (this.firstTokenAtMs === null && item && item.type === 'function_call') {
        this.firstTokenAtMs = nowMs;
      }
    }
  }
}
