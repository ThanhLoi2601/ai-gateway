import { type Context, Hono } from 'hono';
import type { GatewayRuntime } from '../core/runtime.js';
import { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import type { GatewayVariables } from '../middleware/virtual-key-auth.js';
import { sendErrorResponse } from './http-errors.js';

const DEFAULT_CLI_BRIDGE_URL = 'http://127.0.0.1:8790';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const SAFE_PARAM_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const PATH_TRAVERSAL_REGEX = /(?:\.\.|%2e%2e|%2e|%2f|%5c)/i;

export interface AdminCliBridgeRoutesOptions {
  adminMasterKey: string;
  runtime: GatewayRuntime;
  cliBridgeUrl?: string;
  cliBridgeApiKey?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  now?: () => number;
}

interface ResolvedBridgeTarget {
  baseUrl: string;
  apiKey: string | undefined;
}

interface BridgeOpenAIModelItem {
  id: string;
  object: string;
  owned_by: string;
}

interface NormalizedCliBridgeModel {
  id: string;
  driver: string;
  model: string | null;
}

function parseBridgeModelItem(item: unknown): {
  raw: BridgeOpenAIModelItem;
  normalized: NormalizedCliBridgeModel;
} | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const record = item as Record<string, unknown>;
  if (typeof record.id !== 'string') {
    return null;
  }
  const id = record.id.trim();
  if (id.length === 0) {
    return null;
  }
  const object =
    typeof record.object === 'string' && record.object.trim().length > 0 ? record.object : 'model';
  const ownedBy = typeof record.owned_by === 'string' ? record.owned_by.trim() : '';

  const slashIdx = id.indexOf('/');
  const head = slashIdx >= 0 ? id.slice(0, slashIdx) : id;
  const atIdx = head.indexOf('@');
  const headDriver = (atIdx >= 0 ? head.slice(0, atIdx) : head).trim();

  let driver = headDriver;
  if (ownedBy.startsWith('cli-bridge:')) {
    const fromOwnedBy = ownedBy.slice('cli-bridge:'.length).trim();
    if (fromOwnedBy.length > 0) {
      driver = fromOwnedBy;
    }
  }

  let model: string | null = null;
  if (slashIdx >= 0) {
    const suffix = id.slice(slashIdx + 1).trim();
    model = suffix.length > 0 ? suffix : null;
  }

  return {
    raw: {
      id,
      object,
      owned_by: ownedBy || `cli-bridge:${driver}`,
    },
    normalized: {
      id,
      driver,
      model,
    },
  };
}

function normalizeBridgeBaseUrl(rawUrl: string): string {
  const withoutTrailingSlash = rawUrl.trim().replace(/\/+$/, '');
  return withoutTrailingSlash.replace(/\/v1$/i, '').replace(/\/+$/, '');
}

function resolveProviderApiKey(runtime: GatewayRuntime, providerId: string): string | undefined {
  const snapshot = runtime.getSnapshot();
  const keys = snapshot.gatewayConfig.providers[providerId]?.keys;
  if (!keys || keys.length === 0) {
    return undefined;
  }
  return keys[0]?.apiKey;
}

function resolveBridgeTarget(
  runtime: GatewayRuntime,
  envUrl?: string,
  envApiKey?: string,
): ResolvedBridgeTarget {
  if (envUrl && envUrl.trim().length > 0) {
    return {
      baseUrl: normalizeBridgeBaseUrl(envUrl),
      apiKey: envApiKey ?? resolveProviderApiKey(runtime, 'host-cli-bridge'),
    };
  }

  const snapshot = runtime.getSnapshot();
  const directProvider = snapshot.providers.get('host-cli-bridge');
  if (directProvider) {
    return {
      baseUrl: normalizeBridgeBaseUrl(directProvider.baseUrl),
      apiKey: envApiKey ?? resolveProviderApiKey(runtime, directProvider.id),
    };
  }

  for (const provider of snapshot.providers.values()) {
    if (provider.presetId === 'host-cli-bridge') {
      return {
        baseUrl: normalizeBridgeBaseUrl(provider.baseUrl),
        apiKey: envApiKey ?? resolveProviderApiKey(runtime, provider.id),
      };
    }
  }

  return {
    baseUrl: DEFAULT_CLI_BRIDGE_URL,
    apiKey: envApiKey,
  };
}

function extractRawPathname(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  const afterOrigin = schemeIdx >= 0 ? rawUrl.indexOf('/', schemeIdx + 3) : rawUrl.indexOf('/');
  if (afterOrigin < 0) {
    return '/';
  }
  const queryIdx = rawUrl.indexOf('?', afterOrigin);
  return queryIdx >= 0 ? rawUrl.slice(afterOrigin, queryIdx) : rawUrl.slice(afterOrigin);
}

function offlineResponse(c: Context, targetUrl: string): Response {
  return c.json(
    {
      error: {
        code: 'cli_bridge_offline',
        type: 'api_error',
        param: null,
        message: 'Host CLI Bridge is not reachable.',
        targetUrl,
        hint: 'Run `pnpm dev:bridge` on the host machine.',
      },
    },
    503,
  );
}

function notFoundResponse(c: Context): Response {
  return sendErrorResponse(c, 404, {
    message: 'CLI Bridge proxy route not found',
    type: 'not_found_error',
    code: 'route_not_found',
  });
}

function isSafeSegment(value: string): boolean {
  return SAFE_PARAM_REGEX.test(value);
}

function buildUpstreamHeaders(
  c: Context<{ Variables: GatewayVariables }>,
  apiKey: string | undefined,
  options: { accept: string; hasBody?: boolean },
): Headers {
  const headers = new Headers();
  headers.set('Accept', options.accept);
  if (options.hasBody) {
    const contentType = c.req.header('content-type') ?? 'application/json';
    headers.set('Content-Type', contentType);
  }
  const requestId = c.get('requestId');
  if (requestId) {
    headers.set('X-Request-Id', requestId);
  }
  // Never forward incoming browser Cookie or ADMIN_MASTER_KEY Authorization headers.
  if (apiKey) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }
  return headers;
}

export function createAdminCliBridgeRoutes(
  options: AdminCliBridgeRoutesOptions,
): Hono<{ Variables: GatewayVariables }> {
  const router = new Hono<{ Variables: GatewayVariables }>();
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  router.use(
    '*',
    createAdminAuthMiddleware({
      adminMasterKey: options.adminMasterKey,
      now: options.now,
    }),
  );

  router.use('*', async (c, next) => {
    const rawPathname = extractRawPathname(c.req.url);
    if (PATH_TRAVERSAL_REGEX.test(rawPathname) || PATH_TRAVERSAL_REGEX.test(c.req.path)) {
      return notFoundResponse(c);
    }
    await next();
  });

  const proxyJson = async (
    c: Context<{ Variables: GatewayVariables }>,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    upstreamPath: string,
    query?: string,
  ): Promise<Response> => {
    const target = resolveBridgeTarget(
      options.runtime,
      options.cliBridgeUrl,
      options.cliBridgeApiKey,
    );
    const fullUrl = `${target.baseUrl}${upstreamPath}${query ? `?${query}` : ''}`;

    const upstreamController = new AbortController();
    const clientSignal = c.req.raw.signal;
    const onClientAbort = (): void => {
      upstreamController.abort(clientSignal.reason);
    };
    if (clientSignal.aborted) {
      return new Response(null, { status: 499 });
    }
    clientSignal.addEventListener('abort', onClientAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      upstreamController.abort(new Error('CLI Bridge request timeout'));
    }, requestTimeoutMs);
    if (typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    try {
      let bodyText: string | undefined;
      const canHaveBody = method === 'POST' || method === 'PATCH';
      if (canHaveBody) {
        const incoming = await c.req.text();
        if (incoming.length > 0) {
          bodyText = incoming;
        }
      }

      const upstreamRes = await fetchImpl(fullUrl, {
        method,
        headers: buildUpstreamHeaders(c, target.apiKey, {
          accept: 'application/json',
          hasBody: bodyText !== undefined,
        }),
        body: bodyText,
        signal: upstreamController.signal,
      });

      const responseBody = await upstreamRes.text();
      const contentType =
        upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8';
      return new Response(responseBody, {
        status: upstreamRes.status,
        headers: {
          'Content-Type': contentType,
        },
      });
    } catch {
      if (clientSignal.aborted) {
        return new Response(null, { status: 499 });
      }
      return offlineResponse(c, target.baseUrl);
    } finally {
      clearTimeout(timeoutTimer);
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  };

  const proxySse = async (
    c: Context<{ Variables: GatewayVariables }>,
    upstreamPath: string,
  ): Promise<Response> => {
    const target = resolveBridgeTarget(
      options.runtime,
      options.cliBridgeUrl,
      options.cliBridgeApiKey,
    );
    const fullUrl = `${target.baseUrl}${upstreamPath}`;

    const upstreamController = new AbortController();
    const clientSignal = c.req.raw.signal;
    const onClientAbort = (): void => {
      upstreamController.abort(clientSignal.reason);
    };
    if (clientSignal.aborted) {
      return new Response(null, { status: 499 });
    }
    clientSignal.addEventListener('abort', onClientAbort, { once: true });

    let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      upstreamController.abort(new Error('CLI Bridge SSE connect timeout'));
    }, connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') {
      connectTimer.unref();
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(fullUrl, {
        method: 'GET',
        headers: buildUpstreamHeaders(c, target.apiKey, { accept: 'text/event-stream' }),
        signal: upstreamController.signal,
      });
    } catch {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      clientSignal.removeEventListener('abort', onClientAbort);
      if (clientSignal.aborted) {
        return new Response(null, { status: 499 });
      }
      return offlineResponse(c, target.baseUrl);
    }

    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }

    if (!upstreamRes.ok || !upstreamRes.body) {
      try {
        const text = await upstreamRes.text();
        return new Response(text, {
          status: upstreamRes.status,
          headers: {
            'Content-Type':
              upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
          },
        });
      } finally {
        clientSignal.removeEventListener('abort', onClientAbort);
      }
    }

    const upstreamBody = upstreamRes.body;
    const reader = upstreamBody.getReader();

    const passthrough = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (value) {
              controller.enqueue(value);
            }
          }
        } catch {
          // Upstream closed or client aborted.
        } finally {
          clientSignal.removeEventListener('abort', onClientAbort);
          try {
            reader.releaseLock();
          } catch {
            // Lock already released.
          }
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
        }
      },
      cancel() {
        clientSignal.removeEventListener('abort', onClientAbort);
        upstreamController.abort();
        void reader.cancel().catch(() => {});
      },
    });

    return new Response(passthrough, {
      status: upstreamRes.status,
      headers: {
        'Content-Type':
          upstreamRes.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  };

  router.get('/healthz', (c) => {
    const refresh = c.req.query('refresh');
    const query = refresh === '1' || refresh === 'true' ? `refresh=${refresh}` : undefined;
    return proxyJson(c, 'GET', '/healthz', query);
  });

  router.get('/clis', (c) => proxyJson(c, 'GET', '/admin/clis'));
  router.post('/clis/refresh', (c) => proxyJson(c, 'POST', '/admin/clis/refresh'));

  router.get('/models', async (c) => {
    const target = resolveBridgeTarget(
      options.runtime,
      options.cliBridgeUrl,
      options.cliBridgeApiKey,
    );
    const fullUrl = `${target.baseUrl}/v1/models`;

    const upstreamController = new AbortController();
    const clientSignal = c.req.raw.signal;
    const onClientAbort = (): void => {
      upstreamController.abort(clientSignal.reason);
    };
    if (clientSignal.aborted) {
      return new Response(null, { status: 499 });
    }
    clientSignal.addEventListener('abort', onClientAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      upstreamController.abort(new Error('CLI Bridge request timeout'));
    }, requestTimeoutMs);
    if (typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    try {
      const upstreamRes = await fetchImpl(fullUrl, {
        method: 'GET',
        headers: buildUpstreamHeaders(c, target.apiKey, { accept: 'application/json' }),
        signal: upstreamController.signal,
      });

      const responseBody = await upstreamRes.text();

      if (!upstreamRes.ok) {
        try {
          const parsedErr: unknown = JSON.parse(responseBody);
          if (parsedErr && typeof parsedErr === 'object') {
            return new Response(responseBody, {
              status: upstreamRes.status,
              headers: {
                'Content-Type':
                  upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
              },
            });
          }
        } catch {
          // Non-JSON upstream error body; fall through to clean 502 JSON error.
        }
        return sendErrorResponse(c, 502, {
          message: `CLI Bridge returned HTTP ${upstreamRes.status} from /v1/models.`,
          type: 'api_error',
          code: 'cli_bridge_upstream_error',
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(responseBody);
      } catch {
        return sendErrorResponse(c, 502, {
          message: 'CLI Bridge returned an invalid JSON payload from /v1/models.',
          type: 'api_error',
          code: 'cli_bridge_invalid_response',
        });
      }

      if (!parsed || typeof parsed !== 'object') {
        return sendErrorResponse(c, 502, {
          message: 'CLI Bridge returned an invalid models payload.',
          type: 'api_error',
          code: 'cli_bridge_invalid_response',
        });
      }

      const record = parsed as Record<string, unknown>;
      const sourceItems = Array.isArray(record.data)
        ? record.data
        : Array.isArray(record.models)
          ? record.models
          : null;

      if (!sourceItems) {
        return sendErrorResponse(c, 502, {
          message: 'CLI Bridge models payload is missing a data array.',
          type: 'api_error',
          code: 'cli_bridge_invalid_response',
        });
      }

      const data: BridgeOpenAIModelItem[] = [];
      const models: NormalizedCliBridgeModel[] = [];
      const seen = new Set<string>();

      for (const item of sourceItems) {
        const parsedItem = parseBridgeModelItem(item);
        if (!parsedItem || seen.has(parsedItem.normalized.id)) {
          continue;
        }
        seen.add(parsedItem.normalized.id);
        data.push(parsedItem.raw);
        models.push(parsedItem.normalized);
      }

      return c.json(
        {
          object: 'list',
          data,
          models,
        },
        200,
      );
    } catch {
      if (clientSignal.aborted) {
        return new Response(null, { status: 499 });
      }
      return offlineResponse(c, target.baseUrl);
    } finally {
      clearTimeout(timeoutTimer);
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  });

  router.post('/clis/:driver/install', (c) => {
    const driver = c.req.param('driver');
    if (!isSafeSegment(driver)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'POST', `/admin/clis/${encodeURIComponent(driver)}/install`);
  });

  router.get('/clis/jobs/:jobId/stream', (c) => {
    const jobId = c.req.param('jobId');
    if (!isSafeSegment(jobId)) {
      return notFoundResponse(c);
    }
    return proxySse(c, `/admin/clis/jobs/${encodeURIComponent(jobId)}/stream`);
  });

  router.post('/clis/jobs/:jobId/cancel', (c) => {
    const jobId = c.req.param('jobId');
    if (!isSafeSegment(jobId)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'POST', `/admin/clis/jobs/${encodeURIComponent(jobId)}/cancel`);
  });

  router.get('/accounts', (c) => {
    const driver = c.req.query('driver')?.trim();
    if (driver !== undefined && driver.length > 0) {
      if (!isSafeSegment(driver)) {
        return notFoundResponse(c);
      }
      return proxyJson(c, 'GET', '/admin/accounts', `driver=${encodeURIComponent(driver)}`);
    }
    return proxyJson(c, 'GET', '/admin/accounts');
  });

  router.post('/accounts', (c) => proxyJson(c, 'POST', '/admin/accounts'));

  router.patch('/accounts/:id', (c) => {
    const id = c.req.param('id');
    if (!isSafeSegment(id)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'PATCH', `/admin/accounts/${encodeURIComponent(id)}`);
  });

  router.delete('/accounts/:id', (c) => {
    const id = c.req.param('id');
    if (!isSafeSegment(id)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'DELETE', `/admin/accounts/${encodeURIComponent(id)}`);
  });

  router.post('/accounts/:id/status', (c) => {
    const id = c.req.param('id');
    if (!isSafeSegment(id)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'POST', `/admin/accounts/${encodeURIComponent(id)}/status`);
  });

  router.post('/accounts/:id/login/start', (c) => {
    const id = c.req.param('id');
    if (!isSafeSegment(id)) {
      return notFoundResponse(c);
    }
    return proxyJson(c, 'POST', `/admin/accounts/${encodeURIComponent(id)}/login/start`);
  });

  router.get('/accounts/:id/login/:sessionId/stream', (c) => {
    const id = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    if (!isSafeSegment(id) || !isSafeSegment(sessionId)) {
      return notFoundResponse(c);
    }
    return proxySse(
      c,
      `/admin/accounts/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}/stream`,
    );
  });

  router.post('/accounts/:id/login/:sessionId/input', (c) => {
    const id = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    if (!isSafeSegment(id) || !isSafeSegment(sessionId)) {
      return notFoundResponse(c);
    }
    return proxyJson(
      c,
      'POST',
      `/admin/accounts/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}/input`,
    );
  });

  router.post('/accounts/:id/login/:sessionId/cancel', (c) => {
    const id = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    if (!isSafeSegment(id) || !isSafeSegment(sessionId)) {
      return notFoundResponse(c);
    }
    return proxyJson(
      c,
      'POST',
      `/admin/accounts/${encodeURIComponent(id)}/login/${encodeURIComponent(sessionId)}/cancel`,
    );
  });

  router.all('*', (c) => notFoundResponse(c));

  return router;
}
