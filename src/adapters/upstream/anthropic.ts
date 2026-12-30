import type { ProviderConfig, ProviderType } from '../../config/schema.js';
import type {
  CanonicalContentBlock,
  CanonicalFinishReason,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
} from '../../core/canonical.js';
import { GatewayError, mapUpstreamHttpError, parseRetryAfterMs } from '../../core/errors.js';
import {
  MAX_ERROR_BODY_BYTES,
  createAttemptAbortState,
  isRecord,
  mergeHeaders,
  normalizeTransportError,
  readTextCapped,
  resolveProviderConnectTimeoutMs,
} from './http-utils.js';
import { parseSseStream } from './sse-parser.js';
import type { UpstreamAdapter, UpstreamAdapterContext } from './types.js';

export const ANTHROPIC_VERSION = '2023-06-01';

const DATA_URL_REGEX = /^data:([^;,]+);base64,(.+)$/;

type TrackedBlock =
  | { kind: 'text' }
  | { kind: 'thinking' }
  | { kind: 'tool_use'; toolIndex: number; hasArguments: boolean };

interface AnthropicMessagePayload {
  role: 'user' | 'assistant';
  content: Array<Record<string, unknown>>;
}

function mapStopReason(raw: unknown): CanonicalFinishReason {
  if (typeof raw !== 'string') {
    return 'stop';
  }
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

export function parseAnthropicUsageFields(
  raw: unknown,
  existing?: CanonicalUsage,
): CanonicalUsage | undefined {
  if (!isRecord(raw)) {
    return existing;
  }

  const hasAny =
    typeof raw.input_tokens === 'number' ||
    typeof raw.output_tokens === 'number' ||
    typeof raw.cache_read_input_tokens === 'number' ||
    typeof raw.cache_creation_input_tokens === 'number';
  if (!hasAny && !existing) {
    return undefined;
  }

  const usage: CanonicalUsage = {
    inputTokens:
      typeof raw.input_tokens === 'number' ? raw.input_tokens : (existing?.inputTokens ?? 0),
    outputTokens:
      typeof raw.output_tokens === 'number' ? raw.output_tokens : (existing?.outputTokens ?? 0),
  };

  if (typeof raw.cache_read_input_tokens === 'number') {
    usage.cacheReadTokens = raw.cache_read_input_tokens;
  } else if (existing?.cacheReadTokens !== undefined) {
    usage.cacheReadTokens = existing.cacheReadTokens;
  }

  if (typeof raw.cache_creation_input_tokens === 'number') {
    usage.cacheWriteTokens = raw.cache_creation_input_tokens;
  } else if (existing?.cacheWriteTokens !== undefined) {
    usage.cacheWriteTokens = existing.cacheWriteTokens;
  }

  return usage;
}

function mapToolResultBlock(
  block: Extract<CanonicalContentBlock, { type: 'tool_result' }>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type: 'tool_result',
    tool_use_id: block.toolUseId,
    content: block.content,
  };
  if (block.isError !== undefined) {
    payload.is_error = block.isError;
  }
  return payload;
}

function mapImageBlock(
  block: Extract<CanonicalContentBlock, { type: 'image_url' }>,
): Record<string, unknown> {
  const match = DATA_URL_REGEX.exec(block.url);
  if (match?.[1] && match[2]) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: match[1],
        data: match[2],
      },
    };
  }
  return {
    type: 'image',
    source: {
      type: 'url',
      url: block.url,
    },
  };
}

function mapTextBlock(
  block: Extract<CanonicalContentBlock, { type: 'text' }>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type: 'text',
    text: block.text,
  };
  if (block.cacheControl) {
    payload.cache_control = { type: block.cacheControl.type };
  }
  return payload;
}

function pushMergedMessage(
  messages: AnthropicMessagePayload[],
  role: 'user' | 'assistant',
  blocks: Array<Record<string, unknown>>,
): void {
  if (blocks.length === 0) {
    return;
  }
  const previous = messages[messages.length - 1];
  if (previous && previous.role === role) {
    previous.content.push(...blocks);
    return;
  }
  messages.push({ role, content: blocks });
}

export function buildAnthropicUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
}

export function buildAnthropicCountTokensUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/messages/count_tokens`;
  }
  return `${trimmed}/v1/messages/count_tokens`;
}

export function buildAnthropicHeaders(
  providerConfig: ProviderConfig,
  apiKey: string,
  stream: boolean,
): Headers {
  return mergeHeaders(providerConfig.defaultHeaders, {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    accept: stream ? 'text/event-stream' : 'application/json',
  });
}

export function buildAnthropicRequestBody(
  request: CanonicalRequest,
  defaultMaxTokens: number,
): Record<string, unknown> {
  const systemBlocks: Array<Record<string, unknown>> = [];
  const messages: AnthropicMessagePayload[] = [];

  for (const message of request.messages) {
    if (message.role === 'system') {
      for (const block of message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          systemBlocks.push(mapTextBlock(block));
        }
      }
      continue;
    }

    if (message.role === 'tool') {
      const blocks: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          blocks.push(mapToolResultBlock(block));
        }
      }
      pushMergedMessage(messages, 'user', blocks);
      continue;
    }

    if (message.role === 'user') {
      const blocks: Array<Record<string, unknown>> = [];
      for (const block of message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          blocks.push(mapTextBlock(block));
        } else if (block.type === 'image_url') {
          blocks.push(mapImageBlock(block));
        } else if (block.type === 'tool_result') {
          blocks.push(mapToolResultBlock(block));
        }
      }
      pushMergedMessage(messages, 'user', blocks);
      continue;
    }

    // assistant role
    const blocks: Array<Record<string, unknown>> = [];
    for (const block of message.content) {
      if (block.type === 'thinking') {
        if (typeof block.signature === 'string' && block.signature.length > 0) {
          blocks.push({
            type: 'thinking',
            thinking: block.thinking,
            signature: block.signature,
          });
        }
      } else if (block.type === 'text' && block.text.length > 0) {
        blocks.push(mapTextBlock(block));
      } else if (block.type === 'tool_use') {
        blocks.push({
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input,
        });
      }
    }
    pushMergedMessage(messages, 'assistant', blocks);
  }

  if (messages.length === 0) {
    throw new GatewayError({
      message: 'Anthropic request must contain at least one non-system message',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_error',
      param: 'messages',
      failureKind: 'client_error',
    });
  }

  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? defaultMaxTokens,
    messages,
    stream: request.stream,
  };

  if (systemBlocks.length > 0) {
    body.system = systemBlocks;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP;
  }
  if (request.stopSequences && request.stopSequences.length > 0) {
    body.stop_sequences = request.stopSequences;
  }

  const hasTools = Boolean(request.tools && request.tools.length > 0);
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => {
      const schema: Record<string, unknown> =
        typeof tool.inputSchema.type === 'string'
          ? { ...tool.inputSchema }
          : { type: 'object', ...tool.inputSchema };
      const mapped: Record<string, unknown> = {
        name: tool.name,
        input_schema: schema,
      };
      if (tool.description !== undefined) {
        mapped.description = tool.description;
      }
      return mapped;
    });
  }

  if (hasTools && request.toolChoice !== undefined) {
    if (request.toolChoice === 'auto') {
      body.tool_choice = { type: 'auto' };
    } else if (request.toolChoice === 'required') {
      body.tool_choice = { type: 'any' };
    } else if (request.toolChoice === 'none') {
      body.tool_choice = { type: 'none' };
    } else {
      body.tool_choice = { type: 'tool', name: request.toolChoice.name };
    }
  }

  return body;
}

export function mapAnthropicErrorPayload(
  payload: Record<string, unknown>,
  providerId: string,
  model: string,
  credentialLabel: string,
  httpStatus?: number,
  retryAfterHeader?: string | null,
): GatewayError {
  const errObj = isRecord(payload.error) ? payload.error : payload;
  const errType = typeof errObj.type === 'string' ? errObj.type : undefined;
  const errMessage = typeof errObj.message === 'string' ? errObj.message : undefined;

  if (errType === 'overloaded_error' || httpStatus === 529) {
    return new GatewayError({
      message: errMessage ?? 'Anthropic API is temporarily overloaded',
      status: 503,
      type: 'api_error',
      code: 'upstream_overloaded',
      failureKind: 'server_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 529,
    });
  }

  if (errType === 'rate_limit_error' || httpStatus === 429) {
    return new GatewayError({
      message: errMessage ?? 'Upstream provider rate limited',
      status: 429,
      type: 'rate_limit_error',
      code: 'upstream_rate_limited',
      failureKind: 'rate_limit',
      retryAfterMs: parseRetryAfterMs(retryAfterHeader),
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 429,
    });
  }

  if (errType === 'authentication_error' || httpStatus === 401) {
    return new GatewayError({
      message: errMessage ?? 'Upstream authentication failed',
      status: 502,
      type: 'authentication_error',
      code: 'upstream_authentication_error',
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 401,
    });
  }

  if (errType === 'permission_error' || httpStatus === 403) {
    return new GatewayError({
      message: errMessage ?? 'Upstream permission denied',
      status: 502,
      type: 'permission_error',
      code: 'upstream_permission_error',
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 403,
    });
  }

  if (errType === 'request_too_large' || httpStatus === 413) {
    return new GatewayError({
      message: errMessage ?? 'Request payload too large for upstream provider',
      status: 413,
      type: 'invalid_request_error',
      code: 'payload_too_large',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 413,
    });
  }

  if (errType === 'invalid_request_error' || httpStatus === 400) {
    return new GatewayError({
      message: errMessage ?? 'Invalid request sent to Anthropic API',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_error',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 400,
    });
  }

  if (httpStatus === 422) {
    return new GatewayError({
      message: errMessage ?? 'Unprocessable entity sent to Anthropic API',
      status: 422,
      type: 'invalid_request_error',
      code: 'unprocessable_entity',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus,
    });
  }

  if (errType === 'not_found_error' || httpStatus === 404) {
    return new GatewayError({
      message: errMessage ?? 'Requested Anthropic resource not found',
      status: 404,
      type: 'not_found_error',
      code: 'upstream_not_found',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus ?? 404,
    });
  }

  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
    return new GatewayError({
      message: errMessage ?? `Upstream provider client error (HTTP ${httpStatus})`,
      status: 400,
      type: 'invalid_request_error',
      code: errType ?? 'upstream_client_error',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: httpStatus,
    });
  }

  return new GatewayError({
    message: errMessage ?? `Upstream provider error${httpStatus ? ` (HTTP ${httpStatus})` : ''}`,
    status: httpStatus === 503 ? 503 : httpStatus === 504 ? 504 : 502,
    type: 'api_error',
    code: 'upstream_server_error',
    failureKind: 'server_error',
    providerId,
    model,
    credentialLabel,
    upstreamStatus: httpStatus,
  });
}

export function mapAnthropicHttpError(params: {
  status: number;
  bodyText: string;
  retryAfterHeader: string | null;
  providerId: string;
  model: string;
  credentialLabel: string;
}): GatewayError {
  if (params.bodyText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(params.bodyText);
      if (isRecord(parsed)) {
        return mapAnthropicErrorPayload(
          parsed,
          params.providerId,
          params.model,
          params.credentialLabel,
          params.status,
          params.retryAfterHeader,
        );
      }
    } catch {
      // Fall through to generic HTTP error mapper.
    }
  }

  if (params.status === 529) {
    return mapAnthropicErrorPayload(
      { error: { type: 'overloaded_error' } },
      params.providerId,
      params.model,
      params.credentialLabel,
      529,
      params.retryAfterHeader,
    );
  }

  return mapUpstreamHttpError({
    status: params.status,
    bodyText: params.bodyText,
    retryAfterHeader: params.retryAfterHeader,
    providerId: params.providerId,
    model: params.model,
    credentialLabel: params.credentialLabel,
  });
}

function parseAnthropicResponse(
  payload: unknown,
  fallbackId: string,
  fallbackModel: string,
): CanonicalResponse {
  if (!isRecord(payload)) {
    throw new GatewayError({
      message: 'Anthropic returned a malformed JSON response',
      status: 502,
      type: 'api_error',
      code: 'upstream_invalid_response',
      failureKind: 'server_error',
    });
  }

  const id = typeof payload.id === 'string' ? payload.id : fallbackId;
  const model = typeof payload.model === 'string' ? payload.model : fallbackModel;
  const rawContent = Array.isArray(payload.content) ? payload.content : [];
  const content: CanonicalContentBlock[] = [];

  for (const item of rawContent) {
    if (!isRecord(item) || typeof item.type !== 'string') {
      continue;
    }

    if (item.type === 'thinking') {
      const thinking = typeof item.thinking === 'string' ? item.thinking : '';
      const signature = typeof item.signature === 'string' ? item.signature : undefined;
      if (thinking.length > 0 || signature !== undefined) {
        const block: Extract<CanonicalContentBlock, { type: 'thinking' }> = {
          type: 'thinking',
          thinking,
        };
        if (signature !== undefined) {
          block.signature = signature;
        }
        content.push(block);
      }
      continue;
    }

    if (item.type === 'text') {
      if (typeof item.text === 'string') {
        content.push({ type: 'text', text: item.text });
      }
      continue;
    }

    if (item.type === 'tool_use') {
      const callId = typeof item.id === 'string' ? item.id : '';
      const name = typeof item.name === 'string' ? item.name : '';
      if (!callId || !name) {
        continue;
      }
      content.push({
        type: 'tool_use',
        id: callId,
        name,
        input: isRecord(item.input) ? item.input : {},
      });
    }
  }

  const hasToolUse = content.some((block) => block.type === 'tool_use');
  const finishReason =
    typeof payload.stop_reason === 'string'
      ? mapStopReason(payload.stop_reason)
      : hasToolUse
        ? 'tool_calls'
        : 'stop';

  const usage = parseAnthropicUsageFields(payload.usage) ?? { inputTokens: 0, outputTokens: 0 };

  return {
    id,
    model,
    content,
    finishReason,
    usage,
  };
}

export class AnthropicUpstreamAdapter implements UpstreamAdapter {
  readonly supportedTypes: readonly ProviderType[] = ['anthropic'];

  async invoke(request: CanonicalRequest, ctx: UpstreamAdapterContext): Promise<CanonicalResponse> {
    if (ctx.signal.aborted) {
      throw normalizeTransportError(
        ctx.signal.reason,
        ctx.signal,
        false,
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const body = buildAnthropicRequestBody(
      { ...request, stream: false },
      ctx.serverConfig.defaultMaxTokens,
    );
    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(
      ctx.signal,
      connectTimeoutMs,
      ctx.serverConfig.requestTimeoutMs,
    );

    try {
      const response = await fetchFn(buildAnthropicUrl(ctx.providerConfig.baseUrl), {
        method: 'POST',
        headers: buildAnthropicHeaders(ctx.providerConfig, ctx.credential.apiKey, false),
        body: JSON.stringify(body),
        signal: abortState.controller.signal,
      });

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        throw mapAnthropicHttpError({
          status: response.status,
          bodyText,
          retryAfterHeader: response.headers.get('retry-after'),
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (error) {
        throw new GatewayError({
          message: 'Anthropic returned invalid JSON response',
          status: 502,
          type: 'api_error',
          code: 'upstream_invalid_json',
          failureKind: 'server_error',
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
          cause: error,
        });
      }

      return parseAnthropicResponse(rawJson, `msg_${request.requestId}`, request.model);
    } catch (error) {
      throw normalizeTransportError(
        error,
        ctx.signal,
        abortState.didTimeout(),
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    } finally {
      abortState.cleanup();
    }
  }

  async invokeStream(
    request: CanonicalRequest,
    ctx: UpstreamAdapterContext,
  ): Promise<AsyncIterable<CanonicalStreamEvent>> {
    if (ctx.signal.aborted) {
      throw normalizeTransportError(
        ctx.signal.reason,
        ctx.signal,
        false,
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const requestBody = buildAnthropicRequestBody(
      { ...request, stream: true },
      ctx.serverConfig.defaultMaxTokens,
    );
    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(ctx.signal, connectTimeoutMs);

    let response: Response;
    try {
      response = await fetchFn(buildAnthropicUrl(ctx.providerConfig.baseUrl), {
        method: 'POST',
        headers: buildAnthropicHeaders(ctx.providerConfig, ctx.credential.apiKey, true),
        body: JSON.stringify(requestBody),
        signal: abortState.controller.signal,
      });

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        abortState.cleanup();
        throw mapAnthropicHttpError({
          status: response.status,
          bodyText,
          retryAfterHeader: response.headers.get('retry-after'),
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }

      if (!response.body) {
        abortState.cleanup();
        throw new GatewayError({
          message: 'Anthropic returned an empty streaming response body',
          status: 502,
          type: 'api_error',
          code: 'upstream_empty_body',
          failureKind: 'server_error',
          providerId: ctx.providerId,
          model: request.model,
          credentialLabel: ctx.credential.label,
        });
      }
    } catch (error) {
      abortState.cleanup();
      throw normalizeTransportError(
        error,
        ctx.signal,
        abortState.didTimeout(),
        ctx.providerId,
        request.model,
        ctx.credential.label,
      );
    }

    const body = response.body;
    const providerId = ctx.providerId;
    const credentialLabel = ctx.credential.label;
    const requestModel = request.model;
    const fallbackId = `msg_${request.requestId}`;

    async function* streamGenerator(): AsyncIterable<CanonicalStreamEvent> {
      const blocks = new Map<number, TrackedBlock>();
      let nextToolIndex = 0;
      let started = false;
      let doneEmitted = false;
      let finishReason: CanonicalFinishReason = 'stop';
      let latestUsage: CanonicalUsage | undefined;

      const closeOpenTools = function* (): Generator<CanonicalStreamEvent> {
        for (const tracked of blocks.values()) {
          if (tracked.kind === 'tool_use') {
            if (!tracked.hasArguments) {
              tracked.hasArguments = true;
              yield {
                type: 'tool_call_delta',
                index: tracked.toolIndex,
                argumentsDelta: '{}',
              };
            }
            yield { type: 'tool_call_end', index: tracked.toolIndex };
          }
        }
        blocks.clear();
      };

      try {
        for await (const frame of parseSseStream(body, abortState.controller.signal)) {
          const data = frame.data.trim();
          if (data.length === 0) {
            continue;
          }

          if (frame.event === 'ping') {
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch (error) {
            throw new GatewayError({
              message: 'Anthropic returned malformed JSON inside SSE frame',
              status: 502,
              type: 'api_error',
              code: 'upstream_invalid_sse_json',
              failureKind: 'server_error',
              providerId,
              model: requestModel,
              credentialLabel,
              cause: error,
            });
          }

          if (!isRecord(parsed)) {
            continue;
          }

          const eventType =
            frame.event ?? (typeof parsed.type === 'string' ? parsed.type : undefined);

          if (eventType === 'ping') {
            continue;
          }

          if (eventType === 'error' || isRecord(parsed.error)) {
            throw mapAnthropicErrorPayload(parsed, providerId, requestModel, credentialLabel);
          }

          if (eventType === 'message_start') {
            const msg = isRecord(parsed.message) ? parsed.message : undefined;
            const id = msg && typeof msg.id === 'string' ? msg.id : fallbackId;
            const model = msg && typeof msg.model === 'string' ? msg.model : requestModel;
            latestUsage = parseAnthropicUsageFields(msg?.usage, latestUsage);
            if (!started) {
              started = true;
              yield { type: 'message_start', id, model };
            }
            continue;
          }

          if (eventType === 'content_block_start') {
            const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
            const contentBlock = isRecord(parsed.content_block) ? parsed.content_block : undefined;
            if (!contentBlock || typeof contentBlock.type !== 'string') {
              continue;
            }

            if (contentBlock.type === 'tool_use') {
              const toolIndex = nextToolIndex;
              nextToolIndex += 1;
              const hasInitialInput =
                isRecord(contentBlock.input) && Object.keys(contentBlock.input).length > 0;
              blocks.set(blockIndex, {
                kind: 'tool_use',
                toolIndex,
                hasArguments: hasInitialInput,
              });
              const id =
                typeof contentBlock.id === 'string' && contentBlock.id.length > 0
                  ? contentBlock.id
                  : `toolu_${request.requestId}_${toolIndex}`;
              const name = typeof contentBlock.name === 'string' ? contentBlock.name : '';
              yield {
                type: 'tool_call_start',
                index: toolIndex,
                id,
                name,
              };
              if (hasInitialInput && isRecord(contentBlock.input)) {
                yield {
                  type: 'tool_call_delta',
                  index: toolIndex,
                  argumentsDelta: JSON.stringify(contentBlock.input),
                };
              }
              continue;
            }

            if (contentBlock.type === 'thinking') {
              blocks.set(blockIndex, { kind: 'thinking' });
              const initialThinking =
                typeof contentBlock.thinking === 'string' ? contentBlock.thinking : '';
              const initialSignature =
                typeof contentBlock.signature === 'string' && contentBlock.signature.length > 0
                  ? contentBlock.signature
                  : undefined;
              if (initialThinking.length > 0 || initialSignature !== undefined) {
                yield initialSignature !== undefined
                  ? {
                      type: 'reasoning_delta',
                      text: initialThinking,
                      signature: initialSignature,
                    }
                  : {
                      type: 'reasoning_delta',
                      text: initialThinking,
                    };
              }
              continue;
            }

            if (contentBlock.type === 'text') {
              blocks.set(blockIndex, { kind: 'text' });
              if (typeof contentBlock.text === 'string' && contentBlock.text.length > 0) {
                yield { type: 'text_delta', text: contentBlock.text };
              }
            }
            continue;
          }

          if (eventType === 'content_block_delta') {
            const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
            const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
            if (!delta || typeof delta.type !== 'string') {
              continue;
            }

            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              if (delta.text.length > 0) {
                yield { type: 'text_delta', text: delta.text };
              }
              continue;
            }

            if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              if (delta.thinking.length > 0) {
                yield { type: 'reasoning_delta', text: delta.thinking };
              }
              continue;
            }

            if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
              if (delta.signature.length > 0) {
                yield {
                  type: 'reasoning_delta',
                  text: '',
                  signature: delta.signature,
                };
              }
              continue;
            }

            if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
              const tracked = blocks.get(blockIndex);
              if (tracked?.kind === 'tool_use' && delta.partial_json.length > 0) {
                tracked.hasArguments = true;
                yield {
                  type: 'tool_call_delta',
                  index: tracked.toolIndex,
                  argumentsDelta: delta.partial_json,
                };
              }
            }
            continue;
          }

          if (eventType === 'content_block_stop') {
            const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
            const tracked = blocks.get(blockIndex);
            if (tracked?.kind === 'tool_use') {
              if (!tracked.hasArguments) {
                tracked.hasArguments = true;
                yield {
                  type: 'tool_call_delta',
                  index: tracked.toolIndex,
                  argumentsDelta: '{}',
                };
              }
              yield { type: 'tool_call_end', index: tracked.toolIndex };
            }
            blocks.delete(blockIndex);
            continue;
          }

          if (eventType === 'message_delta') {
            const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
            if (delta && typeof delta.stop_reason === 'string') {
              finishReason = mapStopReason(delta.stop_reason);
            }
            latestUsage = parseAnthropicUsageFields(parsed.usage, latestUsage);
            continue;
          }

          if (eventType === 'message_stop') {
            yield* closeOpenTools();
            if (latestUsage) {
              yield { type: 'usage', usage: latestUsage };
            }
            if (!doneEmitted) {
              doneEmitted = true;
              yield { type: 'done', finishReason };
            }
            return;
          }
        }

        if (started && !doneEmitted) {
          yield* closeOpenTools();
          if (latestUsage) {
            yield { type: 'usage', usage: latestUsage };
          }
          doneEmitted = true;
          yield { type: 'done', finishReason };
        }
      } catch (error) {
        throw normalizeTransportError(
          error,
          ctx.signal,
          abortState.didTimeout(),
          providerId,
          requestModel,
          credentialLabel,
        );
      } finally {
        abortState.cleanup();
      }
    }

    return streamGenerator();
  }
}
