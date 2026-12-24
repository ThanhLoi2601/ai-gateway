import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Hono } from 'hono';
import { z } from 'zod';
import type { BridgeConfig } from './config/schema.js';
import { createBearerAuthMiddleware } from './core/auth.js';
import { ConcurrencyLimitError, ConcurrencyLimiter } from './core/concurrency.js';
import { NdjsonStreamParser, estimateHeuristicUsage } from './core/ndjson-parser.js';
import { runCliProcess } from './core/process-runner.js';
import { type PromptMessage, formatPromptForStdin } from './core/prompt-formatter.js';
import {
  type BridgeLogger,
  type BridgeStreamEvent,
  createBridgeLogger,
  isRecord,
  redactSecrets,
} from './core/types.js';
import { DriverRegistry, DriverRegistryError } from './drivers/registry.js';

const RATE_LIMIT_STDERR_REGEX =
  /\b(429|rate[ -]?limit|too many requests|quota exceeded|resource_exhausted|overloaded|capacity|throttl)/i;

const textPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

const chatMessageSchema = z.object({
  role: z.enum(['system', 'developer', 'user', 'assistant']),
  content: z.union([z.string(), z.array(textPartSchema)]),
});

const chatCompletionRequestSchema = z.object({
  model: z.string().trim().min(1, 'model must be a non-empty string'),
  messages: z.array(chatMessageSchema).min(1, 'messages must contain at least one message'),
  stream: z.boolean().optional().default(false),
  stream_options: z
    .object({
      include_usage: z.boolean().optional(),
    })
    .optional(),
});

interface NodeServerBindings {
  outgoing?: ServerResponse;
}

export interface BridgeAppOptions {
  config: BridgeConfig;
  registry?: DriverRegistry;
  limiter?: ConcurrencyLimiter;
  logger?: BridgeLogger;
  baseEnv?: NodeJS.ProcessEnv;
  startedAtMs?: number;
  activeRequests?: Set<AbortController>;
  tempRootDir?: string;
}

function openAIError(message: string, type: string, code: string, param: string | null = null) {
  return {
    error: {
      message,
      type,
      param,
      code,
    },
  };
}

function checkToolsRejection(rawBody: Record<string, unknown>): Response | null {
  if (Array.isArray(rawBody.tools) && rawBody.tools.length > 0) {
    return new Response(
      JSON.stringify(
        openAIError(
          'CLI Bridge only supports text chat completions and does not support client-side tool calling (tools/functions).',
          'invalid_request_error',
          'tools_not_supported',
          'tools',
        ),
      ),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      },
    );
  }

  if (Array.isArray(rawBody.functions) && rawBody.functions.length > 0) {
    return new Response(
      JSON.stringify(
        openAIError(
          'CLI Bridge only supports text chat completions and does not support client-side tool calling (tools/functions).',
          'invalid_request_error',
          'tools_not_supported',
          'functions',
        ),
      ),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      },
    );
  }

  if (Array.isArray(rawBody.messages)) {
    for (const msg of rawBody.messages) {
      if (!isRecord(msg)) {
        continue;
      }
      const role = typeof msg.role === 'string' ? msg.role : '';
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      const hasFunctionCall = msg.function_call !== undefined && msg.function_call !== null;
      if (role === 'tool' || role === 'function' || hasToolCalls || hasFunctionCall) {
        return new Response(
          JSON.stringify(
            openAIError(
              'CLI Bridge only supports text chat completions and does not support tool messages or tool_calls history.',
              'invalid_request_error',
              'tools_not_supported',
              'messages',
            ),
          ),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          },
        );
      }
    }
  }

  return null;
}

function checkMultimodalRejection(rawBody: Record<string, unknown>): Response | null {
  if (!Array.isArray(rawBody.messages)) {
    return null;
  }
  for (const msg of rawBody.messages) {
    if (!isRecord(msg) || !Array.isArray(msg.content)) {
      continue;
    }
    for (const part of msg.content) {
      if (isRecord(part) && part.type !== 'text') {
        return new Response(
          JSON.stringify(
            openAIError(
              `CLI Bridge only supports text message parts and does not support content type "${String(part.type)}".`,
              'invalid_request_error',
              'multimodal_not_supported',
              'messages',
            ),
          ),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          },
        );
      }
    }
  }
  return null;
}

function classifyProcessFailure(
  stderr: string,
  exitCode: number | null,
  abortReason: 'client' | 'timeout' | null,
  driverId: string,
  apiKey: string | undefined,
): { status: 429 | 502 | 504; type: string; code: string; message: string; retryAfter?: string } {
  const safeStderr = redactSecrets(stderr.trim(), apiKey ? [apiKey] : []);
  if (abortReason === 'timeout') {
    return {
      status: 504,
      type: 'api_error',
      code: 'cli_timeout',
      message: `CLI driver "${driverId}" timed out.`,
    };
  }

  if (RATE_LIMIT_STDERR_REGEX.test(safeStderr)) {
    return {
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      message: safeStderr
        ? `CLI driver "${driverId}" rate limited: ${safeStderr.slice(0, 300)}`
        : `CLI driver "${driverId}" reported a rate limit or quota error.`,
      retryAfter: '30',
    };
  }

  return {
    status: 502,
    type: 'api_error',
    code: 'cli_execution_failed',
    message: safeStderr
      ? `CLI driver "${driverId}" exited with code ${exitCode ?? 'unknown'}: ${safeStderr.slice(0, 300)}`
      : `CLI driver "${driverId}" exited with code ${exitCode ?? 'unknown'}.`,
  };
}

function formatSseData(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

const SSE_DONE_BYTES = new TextEncoder().encode('data: [DONE]\n\n');

function wireRequestAbort(
  reqSignal: AbortSignal,
  outgoing: ServerResponse | undefined,
  activeRequests: Set<AbortController>,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  activeRequests.add(controller);

  const onReqAbort = (): void => {
    controller.abort(reqSignal.reason);
  };

  if (reqSignal.aborted) {
    controller.abort(reqSignal.reason);
  } else {
    reqSignal.addEventListener('abort', onReqAbort, { once: true });
  }

  const onOutgoingClose = (): void => {
    if (outgoing && !outgoing.writableEnded) {
      controller.abort();
    }
  };

  if (outgoing) {
    outgoing.once('close', onOutgoingClose);
  }

  return {
    controller,
    cleanup: () => {
      activeRequests.delete(controller);
      reqSignal.removeEventListener('abort', onReqAbort);
      if (outgoing) {
        outgoing.removeListener('close', onOutgoingClose);
      }
    },
  };
}

export function createBridgeApp(options: BridgeAppOptions): Hono<{ Bindings: NodeServerBindings }> {
  const { config } = options;
  const startedAtMs = options.startedAtMs ?? Date.now();
  const baseEnv = options.baseEnv ?? process.env;
  const apiKey = config.server.apiKey;
  const logger =
    options.logger ?? createBridgeLogger(config.server.logLevel, apiKey ? [apiKey] : []);
  const registry =
    options.registry ??
    new DriverRegistry({
      config,
      baseEnv,
    });
  const limiter =
    options.limiter ??
    new ConcurrencyLimiter({
      maxConcurrency: config.server.maxConcurrency,
      maxQueueSize: config.server.maxQueueSize,
      queueTimeoutMs: config.server.queueTimeoutMs,
    });
  const activeRequests = options.activeRequests ?? new Set<AbortController>();

  const app = new Hono<{ Bindings: NodeServerBindings }>();

  app.get('/healthz', async (c) => {
    const refreshParam = c.req.query('refresh');
    if (refreshParam === '1' || refreshParam === 'true') {
      await registry.refreshIfAllowed();
    }
    const uptimeSec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    return c.json(
      {
        status: 'ok',
        uptimeSec,
        concurrency: limiter.getStats(),
        drivers: registry.getAvailabilitySnapshot(),
      },
      200,
    );
  });

  app.use('/v1/*', createBearerAuthMiddleware(apiKey));

  app.get('/v1/models', async (c) => {
    const data = await registry.listModels();
    return c.json({ object: 'list', data }, 200);
  });

  app.post('/v1/chat/completions', async (c) => {
    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json(
        openAIError('Invalid JSON request body.', 'invalid_request_error', 'invalid_json'),
        400,
      );
    }

    if (!isRecord(rawJson)) {
      return c.json(
        openAIError('Request body must be a JSON object.', 'invalid_request_error', 'invalid_body'),
        400,
      );
    }

    const toolsRejection = checkToolsRejection(rawJson);
    if (toolsRejection) {
      return toolsRejection;
    }

    const multimodalRejection = checkMultimodalRejection(rawJson);
    if (multimodalRejection) {
      return multimodalRejection;
    }

    const parsedBody = chatCompletionRequestSchema.safeParse(rawJson);
    if (!parsedBody.success) {
      const issue = parsedBody.error.issues[0];
      const param = issue?.path.join('.') || null;
      return c.json(
        openAIError(
          issue ? `${param ?? 'body'}: ${issue.message}` : 'Invalid chat completions request.',
          'invalid_request_error',
          'invalid_request_body',
          param,
        ),
        400,
      );
    }

    let target: ReturnType<DriverRegistry['parseModelTarget']>;
    try {
      target = registry.parseModelTarget(parsedBody.data.model);
    } catch (error) {
      if (error instanceof DriverRegistryError) {
        return c.json(
          openAIError(error.message, error.type, error.code, error.param),
          error.status,
        );
      }
      throw error;
    }

    const promptMessages: PromptMessage[] = parsedBody.data.messages.map((msg) => ({
      role: msg.role,
      content:
        typeof msg.content === 'string'
          ? msg.content
          : msg.content.map((part) => part.text).join(''),
    }));
    const { prompt, promptChars } = formatPromptForStdin(promptMessages);

    const requestId = randomUUID();
    const completionId = `chatcmpl-cli-${requestId}`;
    const created = Math.floor(Date.now() / 1000);
    const includeUsage = parsedBody.data.stream_options?.include_usage === true;

    const outgoing = c.env?.outgoing;
    const abortHandle = wireRequestAbort(c.req.raw.signal, outgoing, activeRequests);

    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await limiter.acquire(abortHandle.controller.signal);
    } catch (error) {
      abortHandle.cleanup();
      if (error instanceof ConcurrencyLimitError) {
        c.header('Retry-After', '5');
        return c.json(openAIError(error.message, error.type, error.code), 429);
      }
      if (abortHandle.controller.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      throw error;
    }

    let cleanedUp = false;
    let activeIncremented = false;
    const cleanupResources = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      if (activeIncremented) {
        registry.decrementActive(target.driverId);
      }
      releaseSlot?.();
      abortHandle.cleanup();
    };

    try {
      const driverRunOptions = {
        model: target.upstreamModel,
        timeoutMs: target.driverConfig.timeoutMs,
        requestId,
        signal: abortHandle.controller.signal,
        config: target.driverConfig,
        prompt,
      };
      const args = target.driver.buildArgs(driverRunOptions);
      const envOverrides = target.driver.buildEnv?.(driverRunOptions);

      registry.incrementActive(target.driverId);
      activeIncremented = true;

      const proc = await runCliProcess({
        binaryPath: target.binaryPath,
        args,
        prompt,
        requestId,
        timeoutMs: target.driverConfig.timeoutMs,
        signal: abortHandle.controller.signal,
        envOverrides,
        baseEnv,
        extraSecrets: apiKey ? [apiKey] : [],
        tempRootDir: options.tempRootDir,
      });

      const parser = new NdjsonStreamParser(target.driver, target.driverConfig.outputMode);

      if (!parsedBody.data.stream) {
        const textParts: string[] = [];
        const reasoningParts: string[] = [];
        let streamError: string | undefined;

        for await (const chunk of proc.stdout) {
          for (const event of parser.push(chunk)) {
            if (event.type === 'text_delta') {
              textParts.push(event.text);
            } else if (event.type === 'reasoning_delta') {
              reasoningParts.push(event.text);
            } else if (event.type === 'error') {
              streamError = event.message;
            }
          }
        }
        for (const event of parser.flush()) {
          if (event.type === 'text_delta') {
            textParts.push(event.text);
          } else if (event.type === 'reasoning_delta') {
            reasoningParts.push(event.text);
          } else if (event.type === 'error') {
            streamError = event.message;
          }
        }

        const result = await proc.done;
        cleanupResources();

        if (result.abortReason === 'client') {
          return new Response(null, { status: 499 });
        }
        if (result.abortReason === 'timeout' || result.exitCode !== 0 || streamError) {
          const failure = classifyProcessFailure(
            streamError ?? result.stderr,
            result.exitCode,
            result.abortReason,
            target.driverId,
            apiKey,
          );
          logger.warn('cli_request_failed', {
            requestId,
            driver: target.driverId,
            status: failure.status,
            exitCode: result.exitCode,
            abortReason: result.abortReason,
          });
          if (failure.retryAfter) {
            c.header('Retry-After', failure.retryAfter);
          }
          return c.json(openAIError(failure.message, failure.type, failure.code), failure.status);
        }

        const outputText = textParts.join('');
        const reasoningText = reasoningParts.join('');
        const state = parser.getState();
        const hasReportedUsage = state.inputTokens > 0 || state.outputTokens > 0;
        const usage = hasReportedUsage
          ? { promptTokens: state.inputTokens, completionTokens: state.outputTokens }
          : estimateHeuristicUsage(promptChars, outputText.length + reasoningText.length);

        const message: Record<string, unknown> = {
          role: 'assistant',
          content: outputText,
        };
        if (reasoningText.length > 0) {
          message.reasoning_content = reasoningText;
        }

        logger.info('cli_request_completed', {
          requestId,
          driver: target.driverId,
          model: target.responseModel,
          stream: false,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
        });

        return c.json(
          {
            id: completionId,
            object: 'chat.completion',
            created,
            model: target.responseModel,
            choices: [
              {
                index: 0,
                message,
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.promptTokens + usage.completionTokens,
            },
          },
          200,
        );
      }

      // Streaming mode: buffer ONLY until the first meaningful event (or EOF)
      // so pre-first-byte errors return proper HTTP 429/502/504 status codes.
      const stdoutIterator = proc.stdout[Symbol.asyncIterator]();
      const pendingEvents: BridgeStreamEvent[] = [];
      let stdoutExhausted = false;
      let firstEvent: BridgeStreamEvent | undefined;
      let preFirstByteError: string | undefined;
      let outputChars = 0;

      while (!firstEvent && !preFirstByteError) {
        while (pendingEvents.length > 0) {
          const event = pendingEvents.shift();
          if (!event) {
            continue;
          }
          if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
            firstEvent = event;
            break;
          }
          if (event.type === 'error') {
            preFirstByteError = event.message;
            break;
          }
        }
        if (firstEvent || preFirstByteError || stdoutExhausted) {
          break;
        }
        const next = await stdoutIterator.next();
        if (next.done) {
          stdoutExhausted = true;
          pendingEvents.push(...parser.flush());
        } else {
          pendingEvents.push(...parser.push(next.value));
        }
      }

      if (!firstEvent) {
        const result = await proc.done;
        cleanupResources();

        if (result.abortReason === 'client') {
          return new Response(null, { status: 499 });
        }
        if (result.abortReason === 'timeout' || result.exitCode !== 0 || preFirstByteError) {
          const failure = classifyProcessFailure(
            preFirstByteError ?? result.stderr,
            result.exitCode,
            result.abortReason,
            target.driverId,
            apiKey,
          );
          logger.warn('cli_stream_pre_first_byte_failed', {
            requestId,
            driver: target.driverId,
            status: failure.status,
            exitCode: result.exitCode,
            abortReason: result.abortReason,
          });
          if (failure.retryAfter) {
            c.header('Retry-After', failure.retryAfter);
          }
          return c.json(openAIError(failure.message, failure.type, failure.code), failure.status);
        }
      }

      const sseBody = new ReadableStream<Uint8Array>({
        async start(streamController) {
          let emittedRole = false;
          let streamError: string | undefined;
          let cancelled = false;

          const enqueueSafe = (bytes: Uint8Array): void => {
            if (cancelled) {
              return;
            }
            try {
              streamController.enqueue(bytes);
            } catch {
              cancelled = true;
            }
          };

          const emitDelta = (event: BridgeStreamEvent): void => {
            if (event.type === 'text_delta') {
              outputChars += event.text.length;
              const delta: Record<string, unknown> = { content: event.text };
              if (!emittedRole) {
                emittedRole = true;
                delta.role = 'assistant';
              }
              enqueueSafe(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [{ index: 0, delta, finish_reason: null }],
                }),
              );
            } else if (event.type === 'reasoning_delta') {
              outputChars += event.text.length;
              const delta: Record<string, unknown> = { reasoning_content: event.text };
              if (!emittedRole) {
                emittedRole = true;
                delta.role = 'assistant';
              }
              enqueueSafe(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [{ index: 0, delta, finish_reason: null }],
                }),
              );
            } else if (event.type === 'error') {
              streamError = event.message;
            }
          };

          try {
            if (firstEvent) {
              emitDelta(firstEvent);
            }
            while (pendingEvents.length > 0 && !cancelled && !streamError) {
              const event = pendingEvents.shift();
              if (event) {
                emitDelta(event);
              }
            }

            while (!stdoutExhausted && !cancelled && !streamError) {
              const next = await stdoutIterator.next();
              if (next.done) {
                stdoutExhausted = true;
                for (const event of parser.flush()) {
                  emitDelta(event);
                  if (streamError) {
                    break;
                  }
                }
                break;
              }
              for (const event of parser.push(next.value)) {
                emitDelta(event);
                if (streamError) {
                  break;
                }
              }
            }

            const result = await proc.done;
            if (cancelled || result.abortReason === 'client') {
              return;
            }

            if (result.abortReason === 'timeout' || result.exitCode !== 0 || streamError) {
              const failure = classifyProcessFailure(
                streamError ?? result.stderr,
                result.exitCode,
                result.abortReason,
                target.driverId,
                apiKey,
              );
              enqueueSafe(formatSseData(openAIError(failure.message, failure.type, failure.code)));
              enqueueSafe(SSE_DONE_BYTES);
              return;
            }

            if (!emittedRole) {
              enqueueSafe(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [
                    { index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null },
                  ],
                }),
              );
            }

            enqueueSafe(
              formatSseData({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: target.responseModel,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              }),
            );

            const state = parser.getState();
            const hasReportedUsage = state.inputTokens > 0 || state.outputTokens > 0;
            const usage = hasReportedUsage
              ? { promptTokens: state.inputTokens, completionTokens: state.outputTokens }
              : estimateHeuristicUsage(promptChars, outputChars);

            if (includeUsage) {
              enqueueSafe(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [],
                  usage: {
                    prompt_tokens: usage.promptTokens,
                    completion_tokens: usage.completionTokens,
                    total_tokens: usage.promptTokens + usage.completionTokens,
                  },
                }),
              );
            }

            enqueueSafe(SSE_DONE_BYTES);
            logger.info('cli_request_completed', {
              requestId,
              driver: target.driverId,
              model: target.responseModel,
              stream: true,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
            });
          } finally {
            cleanupResources();
            if (!cancelled) {
              try {
                streamController.close();
              } catch {
                // Stream already closed or cancelled.
              }
            }
          }
        },
        cancel() {
          abortHandle.controller.abort();
          cleanupResources();
        },
      });

      return new Response(sseBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Request-Id': requestId,
        },
      });
    } catch (error) {
      cleanupResources();
      if (abortHandle.controller.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      logger.error('cli_request_unexpected_error', {
        requestId,
        driver: target.driverId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(
        openAIError(
          error instanceof Error
            ? redactSecrets(error.message, apiKey ? [apiKey] : [])
            : 'Internal CLI Bridge error.',
          'api_error',
          'cli_internal_error',
        ),
        502,
      );
    }
  });

  return app;
}
