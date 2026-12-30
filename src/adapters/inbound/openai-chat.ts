import { z } from 'zod';
import type {
  CanonicalContentBlock,
  CanonicalFinishReason,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalResponseFormat,
  CanonicalStreamEvent,
  CanonicalToolChoice,
  CanonicalToolDefinition,
  CanonicalUsage,
} from '../../core/canonical.js';
import { GatewayError, isClientAbortError } from '../../core/errors.js';
import { redactString } from '../../security/redaction.js';

const textPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

const imageUrlPartSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string().min(1),
    detail: z.enum(['auto', 'low', 'high']).optional(),
  }),
});

const contentPartSchema = z.union([textPartSchema, imageUrlPartSchema]);

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
});

const messageSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('system'),
    content: z.union([z.string(), z.array(textPartSchema)]),
  }),
  z.object({
    role: z.literal('developer'),
    content: z.union([z.string(), z.array(textPartSchema)]),
  }),
  z.object({
    role: z.literal('user'),
    content: z.union([z.string(), z.array(contentPartSchema)]),
  }),
  z.object({
    role: z.literal('assistant'),
    content: z.union([z.string(), z.array(textPartSchema), z.null()]).optional(),
    reasoning_content: z.string().optional(),
    tool_calls: z.array(toolCallSchema).optional(),
  }),
  z.object({
    role: z.literal('tool'),
    tool_call_id: z.string().min(1),
    name: z.string().optional(),
    content: z.union([z.string(), z.array(textPartSchema)]),
  }),
]);

const toolDefinitionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().optional(),
  }),
});

const toolChoiceSchema = z.union([
  z.enum(['auto', 'none', 'required']),
  z.object({
    type: z.literal('function'),
    function: z.object({
      name: z.string().min(1),
    }),
  }),
]);

const responseFormatSchema = z.union([
  z.object({ type: z.enum(['text', 'json_object']) }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.record(z.string(), z.unknown()),
  }),
]);

export const openAIChatRequestSchema = z.object({
  model: z.string().trim().min(1, 'model must be a non-empty string'),
  messages: z.array(messageSchema).min(1, 'messages must contain at least one message'),
  tools: z.array(toolDefinitionSchema).optional(),
  tool_choice: toolChoiceSchema.optional(),
  stream: z.boolean().optional().default(false),
  stream_options: z
    .object({
      include_usage: z.boolean().optional(),
    })
    .optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  response_format: responseFormatSchema.optional(),
  reasoning_effort: z.enum(['none', 'minimal', 'low', 'medium', 'high']).optional(),
});

export interface ParsedOpenAIChatRequest {
  canonicalRequest: CanonicalRequest;
  requestedModel: string;
  includeUsage: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseToolCallArguments(raw: string, toolCallId: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new GatewayError({
      message: `Invalid JSON arguments for tool call "${toolCallId}"`,
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_tool_arguments',
      param: 'messages',
      failureKind: 'client_error',
    });
  }
  if (!isRecord(parsed)) {
    throw new GatewayError({
      message: `Tool call arguments for "${toolCallId}" must be a JSON object`,
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_tool_arguments',
      param: 'messages',
      failureKind: 'client_error',
    });
  }
  return parsed;
}

export function parseOpenAIChatRequest(
  rawBody: unknown,
  requestId: string,
): ParsedOpenAIChatRequest {
  const parsed = openAIChatRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') || null;
    throw new GatewayError({
      message: firstIssue
        ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
        : 'Invalid chat completions request body',
      status: 400,
      type: 'invalid_request_error',
      code: 'invalid_request_body',
      param: fieldPath,
      failureKind: 'client_error',
    });
  }

  const data = parsed.data;
  const toolNameByCallId = new Map<string, string>();
  const messages: CanonicalMessage[] = [];

  for (const msg of data.messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const content: CanonicalContentBlock[] =
        typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : msg.content.map((part) => ({ type: 'text', text: part.text }));
      messages.push({ role: 'system', content });
      continue;
    }

    if (msg.role === 'user') {
      const content: CanonicalContentBlock[] =
        typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : msg.content.map((part) => {
              if (part.type === 'text') {
                return { type: 'text', text: part.text };
              }
              return {
                type: 'image_url',
                url: part.image_url.url,
                detail: part.image_url.detail,
              };
            });
      messages.push({ role: 'user', content });
      continue;
    }

    if (msg.role === 'assistant') {
      const content: CanonicalContentBlock[] = [];
      if (msg.reasoning_content !== undefined && msg.reasoning_content.length > 0) {
        content.push({ type: 'thinking', thinking: msg.reasoning_content });
      }
      if (typeof msg.content === 'string') {
        if (msg.content.length > 0 || !msg.tool_calls || msg.tool_calls.length === 0) {
          content.push({ type: 'text', text: msg.content });
        }
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          content.push({ type: 'text', text: part.text });
        }
      }
      if (msg.tool_calls) {
        for (const toolCall of msg.tool_calls) {
          toolNameByCallId.set(toolCall.id, toolCall.function.name);
          content.push({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.function.name,
            input: parseToolCallArguments(toolCall.function.arguments, toolCall.id),
          });
        }
      }
      messages.push({ role: 'assistant', content });
      continue;
    }

    // tool role
    const textContent =
      typeof msg.content === 'string' ? msg.content : msg.content.map((part) => part.text).join('');
    const resolvedToolName = msg.name ?? toolNameByCallId.get(msg.tool_call_id);
    messages.push({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolUseId: msg.tool_call_id,
          toolName: resolvedToolName,
          content: textContent,
        },
      ],
    });
  }

  const tools: CanonicalToolDefinition[] | undefined = data.tools?.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    inputSchema: tool.function.parameters ?? { type: 'object', properties: {} },
    strict: tool.function.strict,
  }));

  const toolChoice: CanonicalToolChoice | undefined =
    data.tool_choice === undefined
      ? undefined
      : typeof data.tool_choice === 'string'
        ? data.tool_choice
        : { type: 'tool', name: data.tool_choice.function.name };

  const responseFormat: CanonicalResponseFormat | undefined =
    data.response_format === undefined
      ? undefined
      : data.response_format.type === 'json_schema'
        ? { type: 'json_schema', jsonSchema: data.response_format.json_schema }
        : { type: data.response_format.type };

  const stopSequences =
    data.stop === undefined ? undefined : typeof data.stop === 'string' ? [data.stop] : data.stop;

  const canonicalRequest: CanonicalRequest = {
    requestId,
    model: data.model,
    messages,
    tools,
    toolChoice,
    stream: data.stream,
    temperature: data.temperature,
    topP: data.top_p,
    maxTokens: data.max_completion_tokens ?? data.max_tokens,
    stopSequences,
    responseFormat,
    reasoningEffort: data.reasoning_effort,
  };

  return {
    canonicalRequest,
    requestedModel: data.model,
    includeUsage: data.stream_options?.include_usage === true,
  };
}

function serializeUsage(usage: CanonicalUsage): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
  if (usage.cacheReadTokens !== undefined) {
    payload.prompt_tokens_details = {
      cached_tokens: usage.cacheReadTokens,
    };
  }
  if (usage.reasoningTokens !== undefined) {
    payload.completion_tokens_details = {
      reasoning_tokens: usage.reasoningTokens,
    };
  }
  return payload;
}

function serializeFinishReason(reason: CanonicalFinishReason): string {
  return reason === 'error' ? 'stop' : reason;
}

export function serializeOpenAIChatResponse(
  response: CanonicalResponse,
  requestedModel?: string,
): Record<string, unknown> {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const block of response.content) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'thinking') {
      reasoningParts.push(block.thinking);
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

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
  };
  if (reasoningParts.length > 0) {
    message.reasoning_content = reasoningParts.join('');
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    id: response.id,
    object: 'chat.completion',
    created: response.createdAt ?? Math.floor(Date.now() / 1000),
    model: requestedModel ?? response.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: serializeFinishReason(response.finishReason),
      },
    ],
    usage: serializeUsage(response.usage),
  };
}

export interface OpenAIStreamSerializerOptions {
  requestId: string;
  model: string;
  includeUsage: boolean;
  created?: number;
  signal?: AbortSignal;
}

export async function* serializeOpenAIChatStream(
  events: AsyncIterable<CanonicalStreamEvent>,
  options: OpenAIStreamSerializerOptions,
): AsyncIterable<string> {
  let id = `chatcmpl-${options.requestId}`;
  const model = options.model;
  const created = options.created ?? Math.floor(Date.now() / 1000);
  let roleSent = false;
  let latestUsage: CanonicalUsage | undefined;
  let doneSent = false;
  let errored = false;
  let aborted = false;

  const makeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
  ): string => {
    const payload = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  };

  const ensureRoleChunk = (): string | null => {
    if (roleSent) {
      return null;
    }
    roleSent = true;
    return makeChunk({ role: 'assistant', content: '' });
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
          id = event.id;
          const roleChunk = ensureRoleChunk();
          if (roleChunk) {
            yield roleChunk;
          }
          break;
        }
        case 'reasoning_delta': {
          if (event.text.length === 0) {
            break;
          }
          const roleChunk = ensureRoleChunk();
          if (roleChunk) {
            yield roleChunk;
          }
          yield makeChunk({ reasoning_content: event.text });
          break;
        }
        case 'text_delta': {
          const roleChunk = ensureRoleChunk();
          if (roleChunk) {
            yield roleChunk;
          }
          yield makeChunk({ content: event.text });
          break;
        }
        case 'tool_call_start': {
          const roleChunk = ensureRoleChunk();
          if (roleChunk) {
            yield roleChunk;
          }
          yield makeChunk({
            tool_calls: [
              {
                index: event.index,
                id: event.id,
                type: 'function',
                function: {
                  name: event.name,
                  arguments: '',
                },
              },
            ],
          });
          break;
        }
        case 'tool_call_delta': {
          const roleChunk = ensureRoleChunk();
          if (roleChunk) {
            yield roleChunk;
          }
          yield makeChunk({
            tool_calls: [
              {
                index: event.index,
                function: {
                  arguments: event.argumentsDelta,
                },
              },
            ],
          });
          break;
        }
        case 'tool_call_end': {
          break;
        }
        case 'usage': {
          latestUsage = event.usage;
          break;
        }
        case 'done': {
          if (!doneSent) {
            doneSent = true;
            yield makeChunk({}, serializeFinishReason(event.finishReason));
          }
          break;
        }
        case 'error': {
          errored = true;
          const errorPayload = {
            error: {
              message: redactString(event.message),
              type: 'api_error',
              param: null,
              code: event.code,
            },
          };
          yield `event: error\ndata: ${JSON.stringify(errorPayload)}\n\n`;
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

  if (!doneSent) {
    yield makeChunk({}, 'stop');
  }

  if (options.includeUsage && latestUsage) {
    const usagePayload = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage: serializeUsage(latestUsage),
    };
    yield `data: ${JSON.stringify(usagePayload)}\n\n`;
  }

  yield 'data: [DONE]\n\n';
}

export function createOpenAISseReadableStream(
  events: AsyncIterable<CanonicalStreamEvent>,
  options: OpenAIStreamSerializerOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const eventIterator = events[Symbol.asyncIterator]();
  const wrappedEvents: AsyncIterable<CanonicalStreamEvent> = {
    [Symbol.asyncIterator]: () => eventIterator,
  };
  const serializerIterator = serializeOpenAIChatStream(wrappedEvents, options)[
    Symbol.asyncIterator
  ]();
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
        const errorPayload = {
          error: {
            message,
            type: 'api_error',
            param: null,
            code: 'stream_error',
          },
        };
        controller.enqueue(
          encoder.encode(`event: error\ndata: ${JSON.stringify(errorPayload)}\n\n`),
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
