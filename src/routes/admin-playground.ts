import type { Context } from 'hono';
import { z } from 'zod';
import type {
  CanonicalFinishReason,
  CanonicalMessage,
  CanonicalRequest,
} from '../core/canonical.js';
import { GatewayError } from '../core/errors.js';
import type { GatewayExecutor } from '../core/executor.js';
import {
  ADMIN_PLAYGROUND_KEY_NAME,
  ADMIN_PLAYGROUND_KEY_PREFIX,
  ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
} from '../db/virtual-keys.js';
import type { AuthenticatedVirtualKey, GatewayVariables } from '../middleware/virtual-key-auth.js';
import { redactString } from '../security/redaction.js';
import { sendErrorResponse } from './http-errors.js';

const playgroundMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string(),
});

export const playgroundChatBodySchema = z.object({
  model: z.string().trim().min(1, 'model must be a non-empty string'),
  messages: z.array(playgroundMessageSchema).min(1, 'messages must contain at least one message'),
  system: z.string().optional(),
  stream: z.boolean().optional().default(false),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  protocol: z.enum(['openai', 'anthropic']).optional().default('openai'),
});

const PLAYGROUND_VIRTUAL_KEY: AuthenticatedVirtualKey = {
  id: ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
  name: ADMIN_PLAYGROUND_KEY_NAME,
  keyPrefix: ADMIN_PLAYGROUND_KEY_PREFIX,
  allowedModels: null,
  rpmLimit: null,
  maxUsdPerDay: null,
  maxUsdPerMonth: null,
  rateLimitRpm: null,
  monthlyBudgetUsd: null,
};

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function handlePlaygroundChat(
  c: Context<{ Variables: GatewayVariables }>,
  executor: GatewayExecutor | undefined,
): Promise<Response> {
  if (!executor) {
    return sendErrorResponse(c, 503, {
      message: 'Playground executor is not configured',
      type: 'api_error',
      code: 'playground_unavailable',
    });
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return sendErrorResponse(c, 400, {
      message: 'Invalid JSON request body',
      type: 'invalid_request_error',
      code: 'invalid_json',
    });
  }

  const parsed = playgroundChatBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') || null;
    return sendErrorResponse(c, 400, {
      message: firstIssue
        ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
        : 'Invalid request body',
      type: 'invalid_request_error',
      code: 'invalid_request_body',
      param: fieldPath,
    });
  }

  const requestId = c.get('requestId');
  const body = parsed.data;
  const messages: CanonicalMessage[] = [];
  if (body.system !== undefined && body.system.length > 0) {
    messages.push({
      role: 'system',
      content: [{ type: 'text', text: body.system }],
    });
  }
  for (const msg of body.messages) {
    messages.push({
      role: msg.role,
      content: [{ type: 'text', text: msg.content }],
    });
  }

  const canonicalRequest: CanonicalRequest = {
    requestId,
    model: body.model,
    messages,
    stream: body.stream,
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens } : {}),
    metadata: {
      vendorExtensions: {
        playgroundProtocol: body.protocol,
      },
    },
  };

  try {
    if (body.stream) {
      const result = await executor.executeStream({
        canonicalRequest,
        requestedModel: body.model,
        virtualKey: PLAYGROUND_VIRTUAL_KEY,
        usageSource: 'playground',
        traceEndpoint: '/admin/playground/chat',
        signal: c.req.raw.signal,
      });

      const encoder = new TextEncoder();
      const signal = c.req.raw.signal;
      let iterator: AsyncIterator<import('../core/canonical.js').CanonicalStreamEvent> | null =
        null;
      let finishReason: CanonicalFinishReason = 'stop';
      let sawError = false;
      let closed = false;

      const sseStream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const safeEnqueue = (chunk: string): void => {
            if (!closed && !signal.aborted) {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                closed = true;
              }
            }
          };

          const safeClose = (): void => {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                // Stream may already be closed/cancelled.
              }
            }
          };

          const onAbort = (): void => {
            const iter = iterator;
            iterator = null;
            if (iter) {
              void iter.return?.().catch(() => {});
            }
            safeClose();
          };

          signal.addEventListener('abort', onAbort, { once: true });

          try {
            iterator = result.stream[Symbol.asyncIterator]();
            while (!closed && !signal.aborted) {
              const step = await iterator.next();
              if (step.done) {
                break;
              }
              const event = step.value;
              if (event.type === 'text_delta') {
                safeEnqueue(formatSseEvent('delta', { type: 'text', text: event.text }));
              } else if (event.type === 'reasoning_delta') {
                safeEnqueue(formatSseEvent('delta', { type: 'reasoning', text: event.text }));
              } else if (event.type === 'done') {
                finishReason = event.finishReason;
              } else if (event.type === 'error') {
                sawError = true;
                safeEnqueue(
                  formatSseEvent('error', {
                    code: event.code,
                    message: redactString(event.message),
                  }),
                );
              }
            }

            if (!closed && !signal.aborted) {
              const metrics = result.getMetrics();
              safeEnqueue(
                formatSseEvent('meta', {
                  requestId,
                  provider: result.providerId,
                  resolvedModel: result.resolvedModel,
                  fallbackCount: result.fallbackCount,
                  ttftMs: metrics.ttftMs,
                  latencyMs: metrics.latencyMs,
                  usage: metrics.usage ?? null,
                  costUsd: metrics.costUsd,
                }),
              );
              if (!sawError) {
                safeEnqueue(formatSseEvent('done', { finishReason }));
              }
            }
          } catch (error) {
            if (!signal.aborted) {
              const code = error instanceof GatewayError ? error.code : 'stream_error';
              const message =
                error instanceof Error ? redactString(error.message) : 'Playground stream error';
              safeEnqueue(formatSseEvent('error', { code, message }));
            }
          } finally {
            signal.removeEventListener('abort', onAbort);
            const iter = iterator;
            iterator = null;
            if (iter) {
              await iter.return?.().catch(() => {});
            }
            safeClose();
          }
        },
        cancel: async () => {
          closed = true;
          const iter = iterator;
          iterator = null;
          if (iter) {
            await iter.return?.().catch(() => {});
          }
        },
      });

      return new Response(sseStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Request-Id': requestId,
        },
      });
    }

    const result = await executor.executeNonStream({
      canonicalRequest,
      requestedModel: body.model,
      virtualKey: PLAYGROUND_VIRTUAL_KEY,
      usageSource: 'playground',
      traceEndpoint: '/admin/playground/chat',
      signal: c.req.raw.signal,
    });

    const content = result.response.content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('');
    const reasoning = result.response.content
      .filter(
        (block): block is Extract<typeof block, { type: 'thinking' }> => block.type === 'thinking',
      )
      .map((block) => block.thinking)
      .join('');

    return c.json(
      {
        id: result.response.id,
        requestId,
        content,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        finishReason: result.response.finishReason,
        meta: {
          requestId,
          provider: result.providerId,
          resolvedModel: result.resolvedModel,
          fallbackCount: result.fallbackCount,
          ttftMs: result.latencyMs,
          latencyMs: result.latencyMs,
          usage: result.response.usage,
          costUsd: result.costUsd,
        },
      },
      200,
    );
  } catch (error) {
    if (error instanceof GatewayError) {
      if (error.failureKind === 'client_abort' || c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      return sendErrorResponse(c, error.status, {
        message: error.message,
        type: error.type,
        code: error.code,
        param: error.param,
      });
    }
    if (c.req.raw.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    throw error;
  }
}
