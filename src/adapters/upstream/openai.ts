import type { ProviderConfig, ProviderType } from '../../config/schema.js';
import type {
  CanonicalContentBlock,
  CanonicalFinishReason,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
} from '../../core/canonical.js';
import { GatewayError, mapUpstreamHttpError } from '../../core/errors.js';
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

function mapFinishReason(raw: unknown): CanonicalFinishReason {
  if (typeof raw !== 'string') {
    return 'stop';
  }
  switch (raw) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function parseUsage(raw: unknown): CanonicalUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0;
  const outputTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0;
  const usage: CanonicalUsage = {
    inputTokens,
    outputTokens,
  };

  if (isRecord(raw.prompt_tokens_details)) {
    const cached = raw.prompt_tokens_details.cached_tokens;
    if (typeof cached === 'number') {
      usage.cacheReadTokens = cached;
    }
  }
  if (isRecord(raw.completion_tokens_details)) {
    const reasoning = raw.completion_tokens_details.reasoning_tokens;
    if (typeof reasoning === 'number') {
      usage.reasoningTokens = reasoning;
    }
  }

  return usage;
}

function serializeMessages(messages: CanonicalMessage[]): Array<Record<string, unknown>> {
  const serialized: Array<Record<string, unknown>> = [];

  for (const message of messages) {
    if (message.role === 'tool') {
      for (const block of message.content) {
        if (block.type === 'tool_result') {
          serialized.push({
            role: 'tool',
            tool_call_id: block.toolUseId,
            content: block.content,
          });
        }
      }
      continue;
    }

    if (message.role === 'assistant') {
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];

      for (const block of message.content) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'thinking') {
          thinkingParts.push(block.thinking);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }

      const payload: Record<string, unknown> = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
      };
      if (thinkingParts.length > 0) {
        payload.reasoning_content = thinkingParts.join('');
      }
      if (toolCalls.length > 0) {
        payload.tool_calls = toolCalls;
      }
      serialized.push(payload);
      continue;
    }

    if (message.role === 'system') {
      const text = message.content
        .filter((block): block is Extract<CanonicalContentBlock, { type: 'text' }> => {
          return block.type === 'text';
        })
        .map((block) => block.text)
        .join('');
      serialized.push({ role: 'system', content: text });
      continue;
    }

    // user role
    const hasImage = message.content.some((block) => block.type === 'image_url');
    if (!hasImage) {
      const text = message.content
        .filter((block): block is Extract<CanonicalContentBlock, { type: 'text' }> => {
          return block.type === 'text';
        })
        .map((block) => block.text)
        .join('');
      serialized.push({ role: 'user', content: text });
      continue;
    }

    const parts: Array<Record<string, unknown>> = [];
    for (const block of message.content) {
      if (block.type === 'text') {
        parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'image_url') {
        const imageObj: Record<string, unknown> = { url: block.url };
        if (block.detail !== undefined) {
          imageObj.detail = block.detail;
        }
        parts.push({ type: 'image_url', image_url: imageObj });
      }
    }
    serialized.push({ role: 'user', content: parts });
  }

  return serialized;
}

const MAX_COMPLETION_TOKENS_MODEL_RE = /^(o[1-9](?:[-.]|$)|gpt-(?:[5-9]|[1-9]\d+)(?:[-.]|$))/i;
const AUTO_NONE_REASONING_EFFORT_MODEL_RE = /^gpt-(?:[5-9]|[1-9]\d+)(?:[-.]|$)/i;

function normalizeModelName(model: string): string {
  return model.trim().replace(/^(?:[^/]+\/)+/, '');
}

function shouldUseMaxCompletionTokens(model: string, providerType: ProviderType): boolean {
  if (providerType === 'openai') {
    return true;
  }
  return MAX_COMPLETION_TOKENS_MODEL_RE.test(normalizeModelName(model));
}

function shouldAutoDisableReasoningForTools(model: string): boolean {
  return AUTO_NONE_REASONING_EFFORT_MODEL_RE.test(normalizeModelName(model));
}

export function buildOpenAIRequestBody(
  request: CanonicalRequest,
  providerConfig: ProviderConfig,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: serializeMessages(request.messages),
    stream: request.stream,
  };

  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => {
      const fn: Record<string, unknown> = {
        name: tool.name,
        parameters: tool.inputSchema,
      };
      if (tool.description !== undefined) {
        fn.description = tool.description;
      }
      if (tool.strict !== undefined) {
        fn.strict = tool.strict;
      }
      return {
        type: 'function',
        function: fn,
      };
    });
  }

  if (request.toolChoice !== undefined) {
    if (typeof request.toolChoice === 'string') {
      body.tool_choice = request.toolChoice;
    } else {
      body.tool_choice = {
        type: 'function',
        function: { name: request.toolChoice.name },
      };
    }
  }

  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP;
  }
  if (request.maxTokens !== undefined) {
    if (shouldUseMaxCompletionTokens(request.model, providerConfig.type)) {
      body.max_completion_tokens = request.maxTokens;
    } else {
      body.max_tokens = request.maxTokens;
    }
  }
  if (request.stopSequences && request.stopSequences.length > 0) {
    body.stop = request.stopSequences;
  }
  if (request.responseFormat !== undefined) {
    if (request.responseFormat.type === 'json_schema') {
      body.response_format = {
        type: 'json_schema',
        json_schema: request.responseFormat.jsonSchema,
      };
    } else {
      body.response_format = { type: request.responseFormat.type };
    }
  }

  if (request.reasoningEffort !== undefined) {
    body.reasoning_effort = request.reasoningEffort;
  } else if (
    request.tools &&
    request.tools.length > 0 &&
    shouldAutoDisableReasoningForTools(request.model)
  ) {
    body.reasoning_effort = 'none';
  }

  if (request.stream && (providerConfig.supportsStreamIncludeUsage ?? true)) {
    body.stream_options = { include_usage: true };
  }

  return body;
}

function buildUpstreamUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

export function buildUpstreamHeaders(
  providerConfig: ProviderConfig,
  apiKey: string,
  stream: boolean,
): Headers {
  return mergeHeaders(providerConfig.defaultHeaders, {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
    accept: stream ? 'text/event-stream' : 'application/json',
  });
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') {
    return isRecord(raw) ? raw : {};
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function parseNonStreamResponse(
  payload: unknown,
  fallbackId: string,
  fallbackModel: string,
): CanonicalResponse {
  if (!isRecord(payload)) {
    throw new GatewayError({
      message: 'Upstream returned a malformed JSON response',
      status: 502,
      type: 'api_error',
      code: 'upstream_invalid_response',
      failureKind: 'server_error',
    });
  }

  const id = typeof payload.id === 'string' ? payload.id : fallbackId;
  const model = typeof payload.model === 'string' ? payload.model : fallbackModel;
  const createdAt = typeof payload.created === 'number' ? payload.created : undefined;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = firstChoice && isRecord(firstChoice.message) ? firstChoice.message : undefined;

  const content: CanonicalContentBlock[] = [];
  if (message) {
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
      content.push({
        type: 'thinking',
        thinking: message.reasoning_content,
      });
    }
    if (typeof message.content === 'string' && message.content.length > 0) {
      content.push({
        type: 'text',
        text: message.content,
      });
    }
    if (Array.isArray(message.tool_calls)) {
      for (const toolCall of message.tool_calls) {
        if (!isRecord(toolCall)) {
          continue;
        }
        const fn = isRecord(toolCall.function) ? toolCall.function : undefined;
        const callId = typeof toolCall.id === 'string' ? toolCall.id : '';
        const name = fn && typeof fn.name === 'string' ? fn.name : '';
        if (!callId || !name) {
          continue;
        }
        content.push({
          type: 'tool_use',
          id: callId,
          name,
          input: parseToolArguments(fn?.arguments),
        });
      }
    }
  }

  const hasToolUse = content.some((block) => block.type === 'tool_use');
  const finishReason = hasToolUse
    ? mapFinishReason(firstChoice?.finish_reason ?? 'tool_calls')
    : mapFinishReason(firstChoice?.finish_reason);

  const usage = parseUsage(payload.usage) ?? { inputTokens: 0, outputTokens: 0 };

  return {
    id,
    model,
    content,
    finishReason,
    usage,
    createdAt,
  };
}

export function parseOpenAISseErrorPayload(
  payload: Record<string, unknown>,
  providerId: string,
  model: string,
  credentialLabel: string,
): GatewayError {
  const errObj = isRecord(payload.error) ? payload.error : payload;
  const message =
    typeof errObj.message === 'string' ? errObj.message : 'Upstream streaming error occurred';
  const rawCode = typeof errObj.code === 'string' ? errObj.code : undefined;
  const code = rawCode ?? 'upstream_stream_error';
  const rawType = typeof errObj.type === 'string' ? errObj.type : 'api_error';
  const rawStatus =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.status_code === 'number'
        ? errObj.status_code
        : typeof errObj.code === 'number'
          ? errObj.code
          : undefined;

  if (rawStatus === 429 || code === 'rate_limit_exceeded' || rawType === 'rate_limit_error') {
    return new GatewayError({
      message,
      status: 429,
      type: 'rate_limit_error',
      code,
      failureKind: 'rate_limit',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawStatus,
    });
  }

  if (
    rawStatus === 401 ||
    rawStatus === 403 ||
    rawType === 'authentication_error' ||
    rawType === 'permission_error' ||
    code === 'invalid_api_key'
  ) {
    return new GatewayError({
      message,
      status: 502,
      type:
        rawStatus === 403 || rawType === 'permission_error'
          ? 'permission_error'
          : 'authentication_error',
      code,
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawStatus,
    });
  }

  const isClientError =
    rawType === 'invalid_request_error' ||
    rawType === 'not_found_error' ||
    rawType === 'payload_too_large' ||
    rawType === 'unprocessable_entity' ||
    code === 'invalid_request_error' ||
    code === 'context_length_exceeded' ||
    code === 'invalid_value' ||
    code === 'bad_request' ||
    code === 'payload_too_large' ||
    code === 'unprocessable_entity' ||
    (rawStatus !== undefined &&
      rawStatus >= 400 &&
      rawStatus < 500 &&
      rawStatus !== 401 &&
      rawStatus !== 403 &&
      rawStatus !== 429);

  if (isClientError) {
    const gatewayStatus =
      rawStatus === 413 || rawType === 'payload_too_large' || code === 'payload_too_large'
        ? 413
        : rawStatus === 422 || rawType === 'unprocessable_entity' || code === 'unprocessable_entity'
          ? 422
          : rawStatus === 404 || rawType === 'not_found_error'
            ? 404
            : 400;
    return new GatewayError({
      message,
      status: gatewayStatus,
      type: rawType === 'api_error' ? 'invalid_request_error' : rawType,
      code: rawCode ?? 'invalid_request_error',
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: rawStatus,
    });
  }

  return new GatewayError({
    message,
    status: 502,
    type: rawType,
    code,
    failureKind: 'server_error',
    providerId,
    model,
    credentialLabel,
    upstreamStatus: rawStatus,
  });
}

export class OpenAIUpstreamAdapter implements UpstreamAdapter {
  readonly supportedTypes: readonly ProviderType[] = ['openai', 'openai_compat'];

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

    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(
      ctx.signal,
      connectTimeoutMs,
      ctx.serverConfig.requestTimeoutMs,
    );

    try {
      const response = await fetchFn(buildUpstreamUrl(ctx.providerConfig.baseUrl), {
        method: 'POST',
        headers: buildUpstreamHeaders(ctx.providerConfig, ctx.credential.apiKey, false),
        body: JSON.stringify(
          buildOpenAIRequestBody({ ...request, stream: false }, ctx.providerConfig),
        ),
        signal: abortState.controller.signal,
      });

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        throw mapUpstreamHttpError({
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
          message: 'Upstream returned invalid JSON response',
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

      return parseNonStreamResponse(rawJson, `chatcmpl-${request.requestId}`, request.model);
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

    const fetchFn = ctx.fetchImpl ?? fetch;
    const connectTimeoutMs = resolveProviderConnectTimeoutMs(ctx.providerConfig, ctx.serverConfig);
    const abortState = createAttemptAbortState(ctx.signal, connectTimeoutMs);

    let response: Response;
    try {
      response = await fetchFn(buildUpstreamUrl(ctx.providerConfig.baseUrl), {
        method: 'POST',
        headers: buildUpstreamHeaders(ctx.providerConfig, ctx.credential.apiKey, true),
        body: JSON.stringify(
          buildOpenAIRequestBody({ ...request, stream: true }, ctx.providerConfig),
        ),
        signal: abortState.controller.signal,
      });

      abortState.clearConnectTimer();

      if (!response.ok) {
        const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
        abortState.cleanup();
        throw mapUpstreamHttpError({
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
          message: 'Upstream returned an empty streaming response body',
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
    const fallbackId = `chatcmpl-${request.requestId}`;

    async function* streamGenerator(): AsyncIterable<CanonicalStreamEvent> {
      let started = false;
      let doneEmitted = false;
      let pendingFinishReason: CanonicalFinishReason | undefined;
      const openToolIndices = new Set<number>();

      try {
        for await (const frame of parseSseStream(body, abortState.controller.signal)) {
          const data = frame.data.trim();
          if (data.length === 0) {
            continue;
          }

          if (data === '[DONE]') {
            for (const index of openToolIndices) {
              yield { type: 'tool_call_end', index };
            }
            openToolIndices.clear();
            if (!doneEmitted) {
              doneEmitted = true;
              yield {
                type: 'done',
                finishReason: pendingFinishReason ?? 'stop',
              };
            }
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch (error) {
            throw new GatewayError({
              message: 'Upstream returned malformed JSON inside SSE frame',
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

          if (frame.event === 'error' || isRecord(parsed.error)) {
            throw parseOpenAISseErrorPayload(parsed, providerId, requestModel, credentialLabel);
          }

          if (!started) {
            started = true;
            yield {
              type: 'message_start',
              id: typeof parsed.id === 'string' ? parsed.id : fallbackId,
              model: typeof parsed.model === 'string' ? parsed.model : requestModel,
            };
          }

          const usage = parseUsage(parsed.usage);
          if (usage) {
            yield { type: 'usage', usage };
          }

          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
          if (!firstChoice) {
            continue;
          }

          const delta = isRecord(firstChoice.delta) ? firstChoice.delta : undefined;
          if (delta) {
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              yield { type: 'reasoning_delta', text: delta.reasoning_content };
            }

            if (typeof delta.content === 'string' && delta.content.length > 0) {
              yield { type: 'text_delta', text: delta.content };
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const toolCall of delta.tool_calls) {
                if (!isRecord(toolCall)) {
                  continue;
                }
                const index = typeof toolCall.index === 'number' ? toolCall.index : 0;
                const fn = isRecord(toolCall.function) ? toolCall.function : undefined;
                const id = typeof toolCall.id === 'string' ? toolCall.id : undefined;
                const name = fn && typeof fn.name === 'string' ? fn.name : undefined;
                const args = fn && typeof fn.arguments === 'string' ? fn.arguments : undefined;

                if (id && name && !openToolIndices.has(index)) {
                  openToolIndices.add(index);
                  yield {
                    type: 'tool_call_start',
                    index,
                    id,
                    name,
                  };
                }

                if (args !== undefined && args.length > 0) {
                  yield {
                    type: 'tool_call_delta',
                    index,
                    argumentsDelta: args,
                  };
                }
              }
            }
          }

          if (typeof firstChoice.finish_reason === 'string') {
            pendingFinishReason = mapFinishReason(firstChoice.finish_reason);
          }
        }

        if (started && !doneEmitted) {
          for (const index of openToolIndices) {
            yield { type: 'tool_call_end', index };
          }
          openToolIndices.clear();
          doneEmitted = true;
          yield {
            type: 'done',
            finishReason: pendingFinishReason ?? 'stop',
          };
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
