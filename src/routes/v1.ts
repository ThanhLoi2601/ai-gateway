import { Hono } from 'hono';
import {
  createOpenAISseReadableStream,
  parseOpenAIChatRequest,
  serializeOpenAIChatResponse,
} from '../adapters/inbound/openai-chat.js';
import { GatewayError } from '../core/errors.js';
import type { GatewayExecutor } from '../core/executor.js';
import type { GatewayRouter } from '../core/router.js';
import type { GatewayRuntime } from '../core/runtime.js';
import type { AppDatabase } from '../db/client.js';
import {
  type GatewayVariables,
  createVirtualKeyAuthMiddleware,
} from '../middleware/virtual-key-auth.js';
import { sendErrorResponse } from './http-errors.js';

export interface V1RoutesOptions {
  db: AppDatabase;
  runtime?: GatewayRuntime;
  router?: GatewayRouter;
  executor: GatewayExecutor;
}

export function createV1Routes(options: V1RoutesOptions): Hono<{ Variables: GatewayVariables }> {
  const v1 = new Hono<{ Variables: GatewayVariables }>();

  v1.use('*', createVirtualKeyAuthMiddleware(options.db));

  v1.get('/models', (c) => {
    const virtualKey = c.get('virtualKey');
    const router = options.runtime ? options.runtime.getSnapshot().router : options.router;
    const data = router ? router.listAvailableModels(virtualKey) : [];
    return c.json({ object: 'list', data }, 200);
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
