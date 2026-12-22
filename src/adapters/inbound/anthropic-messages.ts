import { z } from 'zod';
import type {
  CanonicalCacheControl,
  CanonicalContentBlock,
  CanonicalFinishReason,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalToolChoice,
  CanonicalToolDefinition,
  CanonicalUsage,
} from '../../core/canonical.js';
import { GatewayError, isClientAbortError } from '../../core/errors.js';
import { buildAnthropicErrorPayload } from '../../routes/http-errors.js';
import { redactString } from '../../security/redaction.js';

const cacheControlSchema = z
  .object({
    type: z.string(),
  })
  .passthrough();

const anthropicFastPathMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
  })
  .passthrough();

export const anthropicFastPathRequestSchema = z
  .object({
    model: z.string().trim().min(1, 'model must be a non-empty string'),
    max_tokens: z.number().int().positive('max_tokens must be a positive integer'),
    messages: z
      .array(anthropicFastPathMessageSchema)
      .min(1, 'messages must contain at least one message'),
    stream: z.boolean().optional().default(false),
  })
  .passthrough();

export const anthropicCountTokensRequestSchema = z
  .object({
    model: z.string().trim().min(1, 'model must be a non-empty string'),
    messages: z
      .array(anthropicFastPathMessageSchema)
      .min(1, 'messages must contain at least one message'),
  })
  .passthrough();

const anthropicSystemBlockSchema = z
  .object({
    type: z.literal('text'),
    text: z.string(),
    cache_control: cacheControlSchema.optional(),
  })
  .passthrough();

const anthropicToolSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    input_schema: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const anthropicToolChoiceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auto') }).passthrough(),
  z.object({ type: z.literal('any') }).passthrough(),
  z.object({ type: z.literal('none') }).passthrough(),
  z
    .object({
      type: z.literal('tool'),
      name: z.string().min(1),
    })
    .passthrough(),
]);

const anthropicTranslationRequestSchema = z
  .object({
    model: z.string().trim().min(1, 'model must be a non-empty string'),
    max_tokens: z.number().int().positive('max_tokens must be a positive integer'),
    messages: z
      .array(anthropicFastPathMessageSchema)
      .min(1, 'messages must contain at least one message'),
    system: z.union([z.string(), z.array(anthropicSystemBlockSchema)]).optional(),
    tools: z.array(anthropicToolSchema).optional(),
    tool_choice: anthropicToolChoiceSchema.optional(),
    stream: z.boolean().optional().default(false),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stop_sequences: z.array(z.string()).optional(),
    thinking: z.record(z.string(), z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export interface ValidatedAnthropicFastPathRequest {
  requestedModel: string;
  stream: boolean;
  rawPayload: Record<string, unknown>;
}

export interface ValidatedAnthropicCountTokensRequest {
  requestedModel: string;
  rawPayload: Record<string, unknown>;
}

export interface ParsedAnthropicMessagesRequest {
  canonicalRequest: CanonicalRequest;
  requestedModel: string;
}

export interface AnthropicStreamSerializerOptions {
  requestId: string;
  model: string;
  signal?: AbortSignal;
}

type ActiveSseBlock =
  | { index: number; kind: 'thinking' }
  | { index: number; kind: 'text' }
  | { index: number; kind: 'tool_use'; toolIndex: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function throwInvalidRequest(message: string, param: string | null): never {
  throw new GatewayError({
    message,
    status: 400,
    type: 'invalid_request_error',
    code: 'invalid_request_body',
    param,
    failureKind: 'client_error',
  });
}

function parseCacheControl(raw: unknown): CanonicalCacheControl | undefined {
  if (isRecord(raw) && raw.type === 'ephemeral') {
    return { type: 'ephemeral' };
  }
  return undefined;
}

function extractToolResultText(rawContent: unknown): string {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (!Array.isArray(rawContent)) {
    return '';
  }
  const textParts: string[] = [];
  for (const part of rawContent) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text);
    }
  }
  return textParts.join('\n');
}

function parseImageBlock(block: Record<string, unknown>): CanonicalContentBlock | null {
  const source = isRecord(block.source) ? block.source : undefined;
  if (!source || typeof source.type !== 'string') {
    return null;
  }

  if (
    source.type === 'base64' &&
    typeof source.media_type === 'string' &&
    source.media_type.length > 0 &&
    typeof source.data === 'string' &&
    source.data.length > 0
  ) {
    return {
      type: 'image_url',
      url: `data:${source.media_type};base64,${source.data}`,
    };
  }

  if (source.type === 'url' && typeof source.url === 'string' && source.url.length > 0) {
    return {
      type: 'image_url',
      url: source.url,
    };
  }

  return null;
}

export function validateAnthropicFastPathRequest(
  rawBody: unknown,
): ValidatedAnthropicFastPathRequest {
  const parsed = anthropicFastPathRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') || null;
    throwInvalidRequest(
      firstIssue ? `${fieldPath ?? 'body'}: ${firstIssue.message}` : 'Invalid Anthropic request',
      fieldPath,
    );
  }

  return {
    requestedModel: parsed.data.model,
    stream: parsed.data.stream,
    rawPayload: rawBody as Record<string, unknown>,
  };
}

export function validateAnthropicCountTokensRequest(
  rawBody: unknown,
): ValidatedAnthropicCountTokensRequest {
  const parsed = anthropicCountTokensRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') || null;
    throwInvalidRequest(
      firstIssue
        ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
        : 'Invalid Anthropic count_tokens request',
      fieldPath,
    );
  }

  return {
    requestedModel: parsed.data.model,
    rawPayload: rawBody as Record<string, unknown>,
  };
}

export function parseAnthropicMessagesRequest(
  rawBody: unknown,
  requestId: string,
): ParsedAnthropicMessagesRequest {
  const parsed = anthropicTranslationRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') || null;
    throwInvalidRequest(
      firstIssue ? `${fieldPath ?? 'body'}: ${firstIssue.message}` : 'Invalid Anthropic request',
      fieldPath,
    );
  }

  const data = parsed.data;
  const messages: CanonicalMessage[] = [];
  const toolNameByCallId = new Map<string, string>();

  if (data.system !== undefined) {
    if (typeof data.system === 'string') {
      if (data.system.length > 0) {
        messages.push({
          role: 'system',
          content: [{ type: 'text', text: data.system }],
        });
      }
    } else {
      const systemContent: CanonicalContentBlock[] = [];
      for (const block of data.system) {
        const cacheControl = parseCacheControl(block.cache_control);
        systemContent.push(
          cacheControl
            ? { type: 'text', text: block.text, cacheControl }
            : { type: 'text', text: block.text },
        );
      }
      if (systemContent.length > 0) {
        messages.push({ role: 'system', content: systemContent });
      }
    }
  }

  for (const msg of data.messages) {
    if (msg.role === 'assistant') {
      if (typeof msg.content === 'string') {
        messages.push({
          role: 'assistant',
          content: [{ type: 'text', text: msg.content }],
        });
        continue;
      }

      const content: CanonicalContentBlock[] = [];
      for (const block of msg.content) {
        const blockType = typeof block.type === 'string' ? block.type : undefined;
        if (blockType === 'text' && typeof block.text === 'string') {
          const cacheControl = parseCacheControl(block.cache_control);
          content.push(
            cacheControl
              ? { type: 'text', text: block.text, cacheControl }
              : { type: 'text', text: block.text },
          );
        } else if (blockType === 'thinking' && typeof block.thinking === 'string') {
          const signature =
            typeof block.signature === 'string' && block.signature.length > 0
              ? block.signature
              : undefined;
          content.push(
            signature !== undefined
              ? { type: 'thinking', thinking: block.thinking, signature }
              : { type: 'thinking', thinking: block.thinking },
          );
        } else if (
          blockType === 'tool_use' &&
          typeof block.id === 'string' &&
          block.id.length > 0 &&
          typeof block.name === 'string' &&
          block.name.length > 0
        ) {
          toolNameByCallId.set(block.id, block.name);
          content.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: isRecord(block.input) ? block.input : {},
          });
        }
        // Gracefully ignore redacted_thinking or unknown assistant block types during translation.
      }
      if (content.length > 0) {
        messages.push({ role: 'assistant', content });
      }
      continue;
    }

    // user role
    if (typeof msg.content === 'string') {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: msg.content }],
      });
      continue;
    }

    let pendingUserBlocks: CanonicalContentBlock[] = [];
    const flushUserBlocks = (): void => {
      if (pendingUserBlocks.length > 0) {
        messages.push({ role: 'user', content: pendingUserBlocks });
        pendingUserBlocks = [];
      }
    };

    for (const block of msg.content) {
      const blockType = typeof block.type === 'string' ? block.type : undefined;
      if (blockType === 'tool_result' && typeof block.tool_use_id === 'string') {
        flushUserBlocks();
        const toolUseId = block.tool_use_id;
        const toolName = toolNameByCallId.get(toolUseId);
        const toolResultContent = extractToolResultText(block.content);
        const isError = typeof block.is_error === 'boolean' ? block.is_error : undefined;
        const resultBlock: Extract<CanonicalContentBlock, { type: 'tool_result' }> = {
          type: 'tool_result',
          toolUseId,
          content: toolResultContent,
          ...(toolName !== undefined ? { toolName } : {}),
          ...(isError !== undefined ? { isError } : {}),
        };
        messages.push({
          role: 'tool',
          content: [resultBlock],
        });
      } else if (blockType === 'text' && typeof block.text === 'string') {
        const cacheControl = parseCacheControl(block.cache_control);
        pendingUserBlocks.push(
          cacheControl
            ? { type: 'text', text: block.text, cacheControl }
            : { type: 'text', text: block.text },
        );
      } else if (blockType === 'image') {
        const imageBlock = parseImageBlock(block);
        if (imageBlock) {
          pendingUserBlocks.push(imageBlock);
        }
      }
    }
    flushUserBlocks();
  }

  const tools: CanonicalToolDefinition[] | undefined = data.tools?.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input_schema ?? { type: 'object', properties: {} },
  }));

  let toolChoice: CanonicalToolChoice | undefined;
  if (data.tool_choice) {
    if (data.tool_choice.type === 'auto') {
      toolChoice = 'auto';
    } else if (data.tool_choice.type === 'any') {
      toolChoice = 'required';
    } else if (data.tool_choice.type === 'none') {
      toolChoice = 'none';
    } else {
      toolChoice = { type: 'tool', name: data.tool_choice.name };
    }
  }

  const vendorExtensions: Record<string, unknown> = {};
  if (data.thinking !== undefined) {
    vendorExtensions.thinking = data.thinking;
  }
  if (data.metadata !== undefined) {
    vendorExtensions.metadata = data.metadata;
  }

  const canonicalRequest: CanonicalRequest = {
    requestId,
    model: data.model,
    messages,
    tools,
    toolChoice,
    stream: data.stream,
    temperature: data.temperature,
    topP: data.top_p,
    maxTokens: data.max_tokens,
    stopSequences: data.stop_sequences,
    ...(Object.keys(vendorExtensions).length > 0 ? { metadata: { vendorExtensions } } : {}),
  };

  return {
    canonicalRequest,
    requestedModel: data.model,
  };
}

export function mapCanonicalFinishReasonToAnthropic(reason: CanonicalFinishReason): string {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    case 'error':
      return 'end_turn';
  }
}

function serializeAnthropicUsage(usage: CanonicalUsage): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
  };
  if (usage.cacheWriteTokens !== undefined) {
    payload.cache_creation_input_tokens = usage.cacheWriteTokens;
  }
  if (usage.cacheReadTokens !== undefined) {
    payload.cache_read_input_tokens = usage.cacheReadTokens;
  }
  return payload;
}

export function serializeAnthropicMessageResponse(
  response: CanonicalResponse,
  requestedModel?: string,
): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];

  for (const block of response.content) {
    if (block.type === 'thinking') {
      const serialized: Record<string, unknown> = {
        type: 'thinking',
        thinking: block.thinking,
      };
      if (block.signature !== undefined) {
        serialized.signature = block.signature;
      }
      content.push(serialized);
    } else if (block.type === 'text') {
      content.push({
        type: 'text',
        text: block.text,
      });
    } else if (block.type === 'tool_use') {
      content.push({
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      });
    }
  }

  return {
    id: response.id,
    type: 'message',
    role: 'assistant',
    model: requestedModel ?? response.model,
    content,
    stop_reason: mapCanonicalFinishReasonToAnthropic(response.finishReason),
    stop_sequence: null,
    usage: serializeAnthropicUsage(response.usage),
  };
}

function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function* serializeAnthropicSse(
  events: AsyncIterable<CanonicalStreamEvent>,
  options: AnthropicStreamSerializerOptions,
): AsyncIterable<string> {
  let messageId = `msg_${options.requestId}`;
  const model = options.model;
  let messageStarted = false;
  let nextBlockIndex = 0;
  let activeBlock: ActiveSseBlock | null = null;
  let latestUsage: CanonicalUsage | undefined;
  let finishReason: CanonicalFinishReason | undefined;
  let sawToolUse = false;
  let errored = false;
  let aborted = false;

  const ensureMessageStart = (): string | null => {
    if (messageStarted) {
      return null;
    }
    messageStarted = true;
    const initialUsage: Record<string, unknown> = latestUsage
      ? serializeAnthropicUsage({ ...latestUsage, outputTokens: 0 })
      : { input_tokens: 0, output_tokens: 0 };

    return formatSseFrame('message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: initialUsage,
      },
    });
  };

  const closeActiveBlock = (): string | null => {
    if (!activeBlock) {
      return null;
    }
    const index = activeBlock.index;
    activeBlock = null;
    return formatSseFrame('content_block_stop', {
      type: 'content_block_stop',
      index,
    });
  };

  if (options.signal?.aborted) {
    return;
  }

  try {
    for await (const event of events) {
      if (options.signal?.aborted) {
        aborted = true;
        return;
      }

      switch (event.type) {
        case 'message_start': {
          messageId = event.id;
          const startFrame = ensureMessageStart();
          if (startFrame) {
            yield startFrame;
          }
          break;
        }
        case 'reasoning_delta': {
          const hasText = event.text.length > 0;
          const hasSignature = event.signature !== undefined && event.signature.length > 0;
          if (!hasText && !hasSignature) {
            break;
          }
          const startFrame = ensureMessageStart();
          if (startFrame) {
            yield startFrame;
          }
          if (activeBlock?.kind !== 'thinking') {
            const stopFrame = closeActiveBlock();
            if (stopFrame) {
              yield stopFrame;
            }
            const index = nextBlockIndex;
            nextBlockIndex += 1;
            activeBlock = { index, kind: 'thinking' };
            yield formatSseFrame('content_block_start', {
              type: 'content_block_start',
              index,
              content_block: {
                type: 'thinking',
                thinking: '',
              },
            });
          }
          if (hasText) {
            yield formatSseFrame('content_block_delta', {
              type: 'content_block_delta',
              index: activeBlock.index,
              delta: {
                type: 'thinking_delta',
                thinking: event.text,
              },
            });
          }
          if (hasSignature && event.signature !== undefined) {
            yield formatSseFrame('content_block_delta', {
              type: 'content_block_delta',
              index: activeBlock.index,
              delta: {
                type: 'signature_delta',
                signature: event.signature,
              },
            });
          }
          break;
        }
        case 'text_delta': {
          if (event.text.length === 0) {
            break;
          }
          const startFrame = ensureMessageStart();
          if (startFrame) {
            yield startFrame;
          }
          if (activeBlock?.kind !== 'text') {
            const stopFrame = closeActiveBlock();
            if (stopFrame) {
              yield stopFrame;
            }
            const index = nextBlockIndex;
            nextBlockIndex += 1;
            activeBlock = { index, kind: 'text' };
            yield formatSseFrame('content_block_start', {
              type: 'content_block_start',
              index,
              content_block: {
                type: 'text',
                text: '',
              },
            });
          }
          yield formatSseFrame('content_block_delta', {
            type: 'content_block_delta',
            index: activeBlock.index,
            delta: {
              type: 'text_delta',
              text: event.text,
            },
          });
          break;
        }
        case 'tool_call_start': {
          const startFrame = ensureMessageStart();
          if (startFrame) {
            yield startFrame;
          }
          const stopFrame = closeActiveBlock();
          if (stopFrame) {
            yield stopFrame;
          }
          sawToolUse = true;
          const index = nextBlockIndex;
          nextBlockIndex += 1;
          activeBlock = { index, kind: 'tool_use', toolIndex: event.index };
          yield formatSseFrame('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: {
              type: 'tool_use',
              id: event.id,
              name: event.name,
              input: {},
            },
          });
          break;
        }
        case 'tool_call_delta': {
          if (
            event.argumentsDelta.length > 0 &&
            activeBlock?.kind === 'tool_use' &&
            activeBlock.toolIndex === event.index
          ) {
            yield formatSseFrame('content_block_delta', {
              type: 'content_block_delta',
              index: activeBlock.index,
              delta: {
                type: 'input_json_delta',
                partial_json: event.argumentsDelta,
              },
            });
          }
          break;
        }
        case 'tool_call_end': {
          if (activeBlock?.kind === 'tool_use' && activeBlock.toolIndex === event.index) {
            const stopFrame = closeActiveBlock();
            if (stopFrame) {
              yield stopFrame;
            }
          }
          break;
        }
        case 'usage': {
          latestUsage = event.usage;
          break;
        }
        case 'done': {
          finishReason = event.finishReason;
          break;
        }
        case 'error': {
          errored = true;
          yield formatSseFrame(
            'error',
            buildAnthropicErrorPayload(502, {
              message: event.message,
              code: event.code,
            }),
          );
          return;
        }
      }
    }
  } catch (error) {
    if (isClientAbortError(error, options.signal)) {
      aborted = true;
      return;
    }
    throw error;
  }

  if (errored || aborted || options.signal?.aborted) {
    return;
  }

  const startFrame = ensureMessageStart();
  if (startFrame) {
    yield startFrame;
  }
  const stopFrame = closeActiveBlock();
  if (stopFrame) {
    yield stopFrame;
  }

  const resolvedFinishReason: CanonicalFinishReason =
    finishReason ?? (sawToolUse ? 'tool_calls' : 'stop');
  const deltaUsage: Record<string, unknown> = {
    output_tokens: latestUsage?.outputTokens ?? 0,
  };
  if (latestUsage?.cacheWriteTokens !== undefined) {
    deltaUsage.cache_creation_input_tokens = latestUsage.cacheWriteTokens;
  }
  if (latestUsage?.cacheReadTokens !== undefined) {
    deltaUsage.cache_read_input_tokens = latestUsage.cacheReadTokens;
  }

  yield formatSseFrame('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: mapCanonicalFinishReasonToAnthropic(resolvedFinishReason),
      stop_sequence: null,
    },
    usage: deltaUsage,
  });
  yield formatSseFrame('message_stop', {
    type: 'message_stop',
  });
}

export function createAnthropicSseReadableStream(
  events: AsyncIterable<CanonicalStreamEvent>,
  options: AnthropicStreamSerializerOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const eventIterator = events[Symbol.asyncIterator]();
  const wrappedEvents: AsyncIterable<CanonicalStreamEvent> = {
    [Symbol.asyncIterator]: () => eventIterator,
  };
  const serializerIterator = serializeAnthropicSse(wrappedEvents, options)[Symbol.asyncIterator]();
  let closed = false;

  const teardown = async (): Promise<void> => {
    try {
      await serializerIterator.return?.();
    } catch {
      // Ignore teardown errors when client disconnects.
    }
    try {
      await eventIterator.return?.();
    } catch {
      // Ignore teardown errors when client disconnects.
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        return;
      }
      if (options.signal?.aborted) {
        closed = true;
        await teardown();
        controller.close();
        return;
      }
      try {
        const result = await serializerIterator.next();
        if (closed) {
          return;
        }
        if (result.done) {
          closed = true;
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(result.value));
      } catch (error) {
        if (closed) {
          return;
        }
        closed = true;
        if (isClientAbortError(error, options.signal)) {
          await teardown();
          controller.close();
          return;
        }
        const message =
          error instanceof Error ? redactString(error.message) : 'Streaming failed unexpectedly';
        controller.enqueue(
          encoder.encode(
            formatSseFrame(
              'error',
              buildAnthropicErrorPayload(502, {
                message,
                code: 'stream_error',
              }),
            ),
          ),
        );
        controller.close();
      }
    },
    async cancel() {
      closed = true;
      await teardown();
    },
  });
}

function countCharsInToolResultContent(rawContent: unknown): number {
  if (typeof rawContent === 'string') {
    return rawContent.length;
  }
  if (!Array.isArray(rawContent)) {
    return 0;
  }
  let total = 0;
  for (const part of rawContent) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      total += part.text.length;
    }
  }
  return total;
}

export function estimateAnthropicInputTokens(rawPayload: Record<string, unknown>): number {
  let totalChars = 0;

  if (typeof rawPayload.system === 'string') {
    totalChars += rawPayload.system.length;
  } else if (Array.isArray(rawPayload.system)) {
    for (const block of rawPayload.system) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        totalChars += block.text.length;
      }
    }
  }

  const messages = Array.isArray(rawPayload.messages) ? rawPayload.messages : [];
  for (const msg of messages) {
    if (!isRecord(msg)) {
      continue;
    }
    if (typeof msg.content === 'string') {
      totalChars += msg.content.length;
      continue;
    }
    if (!Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isRecord(block) || typeof block.type !== 'string') {
        continue;
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        totalChars += block.text.length;
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        totalChars += block.thinking.length;
      } else if (block.type === 'tool_use') {
        if (typeof block.name === 'string') {
          totalChars += block.name.length;
        }
        if (block.input !== undefined) {
          totalChars += JSON.stringify(block.input).length;
        }
      } else if (block.type === 'tool_result') {
        totalChars += countCharsInToolResultContent(block.content);
      } else if (block.type === 'image' && isRecord(block.source)) {
        if (typeof block.source.url === 'string') {
          totalChars += block.source.url.length;
        } else if (typeof block.source.media_type === 'string') {
          totalChars += block.source.media_type.length;
        }
      }
    }
  }

  if (Array.isArray(rawPayload.tools)) {
    for (const tool of rawPayload.tools) {
      if (!isRecord(tool)) {
        continue;
      }
      if (typeof tool.name === 'string') {
        totalChars += tool.name.length;
      }
      if (typeof tool.description === 'string') {
        totalChars += tool.description.length;
      }
      if (tool.input_schema !== undefined) {
        totalChars += JSON.stringify(tool.input_schema).length;
      }
    }
  }

  return Math.ceil(totalChars / 4) + messages.length * 4;
}
