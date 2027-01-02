import { Hono } from 'hono';
import {
  createAnthropicSseReadableStream,
  serializeAnthropicMessageResponse,
  validateAnthropicCountTokensRequest,
  validateAnthropicFastPathRequest,
} from '../adapters/inbound/anthropic-messages.js';
import {
  createOpenAISseReadableStream,
  parseOpenAIChatRequest,
  serializeOpenAIChatResponse,
} from '../adapters/inbound/openai-chat.js';
import { extractWhitelistedAnthropicHeaders } from '../core/anthropic-passthrough.js';
import type { BudgetGuard } from '../core/budget-guard.js';
import { GatewayError } from '../core/errors.js';
import type { GatewayExecutor } from '../core/executor.js';
import { validateOpenAIResponsesRequest } from '../core/openai-responses-passthrough.js';
import type { SlidingWindowRateLimiter } from '../core/rate-limiter.js';
import type { GatewayRouter } from '../core/router.js';
import type { GatewayRuntime } from '../core/runtime.js';
import type { AppDatabase } from '../db/client.js';
import type { UsageQueue } from '../db/usage-queue.js';
import {
  type GatewayVariables,
  createVirtualKeyAuthMiddleware,
} from '../middleware/virtual-key-auth.js';
import { sendAnthropicErrorResponse, sendErrorResponse } from './http-errors.js';

export interface V1RoutesOptions {
  db: AppDatabase;
  runtime?: GatewayRuntime;
  router?: GatewayRouter;
  executor: GatewayExecutor;
  usageQueue?: UsageQueue;
  vkeyRateLimiter?: SlidingWindowRateLimiter;
  budgetGuard?: BudgetGuard;
  now?: () => number;
}

export function createV1Routes(options: V1RoutesOptions): Hono<{ Variables: GatewayVariables }> {
  const v1 = new Hono<{ Variables: GatewayVariables }>();

  v1.use(
    '*',
    createVirtualKeyAuthMiddleware(options.db, {
      errorFormat: 'auto',
      usageQueue: options.usageQueue,
      rateLimiter: options.vkeyRateLimiter,
      budgetGuard: options.budgetGuard,
      now: options.now,
    }),
  );

  v1.get('/models', (c) => {
    const virtualKey = c.get('virtualKey');
    const router = options.runtime ? options.runtime.getSnapshot().router : options.router;
    const data = router ? router.listAvailableModels(virtualKey) : [];
    return c.json({ object: 'list', data }, 200);
  });

  v1.post('/messages', async (c) => {
    const requestId = c.get('requestId');
    const virtualKey = c.get('virtualKey');

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendAnthropicErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    try {
      const parsed = validateAnthropicFastPathRequest(rawBody);
      const clientHeaders = extractWhitelistedAnthropicHeaders(c.req.raw.headers);

      const result = await options.executor.executeAnthropicMessages({
        requestId,
        requestedModel: parsed.requestedModel,
        rawPayload: parsed.rawPayload,
        stream: parsed.stream,
        clientHeaders,
        virtualKey,
        signal: c.req.raw.signal,
      });

      if (result.mode === 'passthrough_json') {
        return new Response(result.rawBody, {
          status: 200,
          headers: {
            'Content-Type': result.contentType,
            'X-Request-Id': requestId,
            'X-Gateway-Provider': result.providerId,
            'X-Gateway-Model': result.resolvedModel,
            'X-Gateway-Fallback-Count': String(result.fallbackCount),
          },
        });
      }

      if (result.mode === 'passthrough_stream') {
        return new Response(result.body, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Request-Id': requestId,
            'X-Gateway-Provider': result.providerId,
            'X-Gateway-Model': result.resolvedModel,
            'X-Gateway-Fallback-Count': String(result.fallbackCount),
          },
        });
      }

      if (result.mode === 'canonical_json') {
        c.header('X-Request-Id', requestId);
        c.header('X-Gateway-Provider', result.providerId);
        c.header('X-Gateway-Model', result.resolvedModel);
        c.header('X-Gateway-Fallback-Count', String(result.fallbackCount));
        return c.json(
          serializeAnthropicMessageResponse(result.response, parsed.requestedModel),
          200,
        );
      }

      const sseStream = createAnthropicSseReadableStream(result.stream, {
        requestId,
        model: parsed.requestedModel,
        signal: c.req.raw.signal,
      });

      return new Response(sseStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Request-Id': requestId,
          'X-Gateway-Provider': result.providerId,
          'X-Gateway-Model': result.resolvedModel,
          'X-Gateway-Fallback-Count': String(result.fallbackCount),
        },
      });
    } catch (error) {
      if (error instanceof GatewayError) {
        if (error.failureKind === 'client_abort' || c.req.raw.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        if (error.status === 429 && error.retryAfterMs !== undefined) {
          c.header('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        }
        return sendAnthropicErrorResponse(c, error.status, {
          message: error.message,
          type: error.type,
          code: error.code,
        });
      }

      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }

      throw error;
    }
  });

  v1.post('/messages/count_tokens', async (c) => {
    const requestId = c.get('requestId');
    const virtualKey = c.get('virtualKey');

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return sendAnthropicErrorResponse(c, 400, {
        message: 'Invalid JSON request body',
        type: 'invalid_request_error',
        code: 'invalid_json',
      });
    }

    try {
      const parsed = validateAnthropicCountTokensRequest(rawBody);
      const clientHeaders = extractWhitelistedAnthropicHeaders(c.req.raw.headers);

      const result = await options.executor.executeAnthropicCountTokens({
        requestId,
        requestedModel: parsed.requestedModel,
        rawPayload: parsed.rawPayload,
        clientHeaders,
        virtualKey,
        signal: c.req.raw.signal,
      });

      c.header('X-Request-Id', requestId);
      c.header('X-Gateway-Provider', result.providerId);
      c.header('X-Gateway-Model', result.resolvedModel);

      if (result.mode === 'heuristic') {
        c.header('X-Gateway-Token-Count-Mode', 'heuristic');
        return c.json({ input_tokens: result.inputTokens }, 200);
      }

      return c.json(result.body, 200);
    } catch (error) {
      if (error instanceof GatewayError) {
        if (error.failureKind === 'client_abort' || c.req.raw.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        if (error.status === 429 && error.retryAfterMs !== undefined) {
          c.header('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        }
        return sendAnthropicErrorResponse(c, error.status, {
          message: error.message,
          type: error.type,
          code: error.code,
        });
      }

      if (c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }

      throw error;
    }
  });

  v1.post('/responses', async (c) => {
    const requestId = c.get('requestId');
    const virtualKey = c.get('virtualKey');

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

    try {
      const parsed = validateOpenAIResponsesRequest(rawBody);

      const result = await options.executor.executeOpenAIResponses({
        requestId,
        requestedModel: parsed.requestedModel,
        rawPayload: parsed.rawPayload,
        stream: parsed.stream,
        virtualKey,
        signal: c.req.raw.signal,
      });

      if (result.mode === 'passthrough_json') {
        return new Response(result.rawBody, {
          status: 200,
          headers: {
            'Content-Type': result.contentType,
            'X-Request-Id': requestId,
            'X-Gateway-Provider': result.providerId,
            'X-Gateway-Model': result.resolvedModel,
            'X-Gateway-Fallback-Count': String(result.fallbackCount),
          },
        });
      }

      return new Response(result.body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Request-Id': requestId,
          'X-Gateway-Provider': result.providerId,
          'X-Gateway-Model': result.resolvedModel,
          'X-Gateway-Fallback-Count': String(result.fallbackCount),
        },
      });
    } catch (error) {
      if (error instanceof GatewayError) {
        if (error.failureKind === 'client_abort' || c.req.raw.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        if (error.status === 429 && error.retryAfterMs !== undefined) {
          c.header('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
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
  });

  v1.post('/chat/completions', async (c) => {
    const requestId = c.get('requestId');
    const virtualKey = c.get('virtualKey');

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

    try {
      const parsed = parseOpenAIChatRequest(rawBody, requestId);

      if (parsed.canonicalRequest.stream) {
        const result = await options.executor.executeStream({
          canonicalRequest: parsed.canonicalRequest,
          requestedModel: parsed.requestedModel,
          virtualKey,
          signal: c.req.raw.signal,
        });

        const sseStream = createOpenAISseReadableStream(result.stream, {
          requestId,
          model: parsed.requestedModel,
          includeUsage: parsed.includeUsage,
          signal: c.req.raw.signal,
        });

        return new Response(sseStream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Request-Id': requestId,
            'X-Gateway-Provider': result.providerId,
            'X-Gateway-Model': result.resolvedModel,
            'X-Gateway-Fallback-Count': String(result.fallbackCount),
          },
        });
      }

      const result = await options.executor.executeNonStream({
        canonicalRequest: parsed.canonicalRequest,
        requestedModel: parsed.requestedModel,
        virtualKey,
        signal: c.req.raw.signal,
      });

      c.header('X-Request-Id', requestId);
      c.header('X-Gateway-Provider', result.providerId);
      c.header('X-Gateway-Model', result.resolvedModel);
      c.header('X-Gateway-Fallback-Count', String(result.fallbackCount));

      return c.json(serializeOpenAIChatResponse(result.response, parsed.requestedModel), 200);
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
  });

  return v1;
}
