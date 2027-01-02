import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import {
  type UpstreamAdapterRegistry,
  createDefaultUpstreamRegistry,
} from './adapters/upstream/registry.js';
import type { AppConfig } from './config/schema.js';
import { BudgetGuard, getUtcMonthStartMs } from './core/budget-guard.js';
import { GatewayError } from './core/errors.js';
import { GatewayExecutor } from './core/executor.js';
import type { KeyPool } from './core/key-pool.js';
import { PricingService } from './core/pricing.js';
import { SlidingWindowRateLimiter } from './core/rate-limiter.js';
import { GatewayRuntime } from './core/runtime.js';
import type { AppDatabase } from './db/client.js';
import { LogRetentionService } from './db/retention.js';
import { UsageQueue } from './db/usage-queue.js';
import type { GatewayVariables } from './middleware/virtual-key-auth.js';
import { createAdminCliBridgeRoutes } from './routes/admin-cli-bridge.js';
import { createAdminRoutes } from './routes/admin.js';
import { createHealthRoutes } from './routes/health.js';
import {
  isAnthropicMessagesPath,
  sendAnthropicErrorResponse,
  sendErrorResponse,
} from './routes/http-errors.js';
import { createV1Routes } from './routes/v1.js';
import type { LoginRateLimiter } from './security/admin-session.js';
import { type Logger, createLogger } from './security/redaction.js';

const REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_WEB_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../web/dist',
);

export interface CreateAppOptions {
  db: AppDatabase;
  sqlite: Database.Database;
  config: AppConfig;
  startedAtMs?: number;
  logger?: Logger;
  runtime?: GatewayRuntime;
  keyPool?: KeyPool;
  pricing?: PricingService;
  usageQueue?: UsageQueue;
  registry?: UpstreamAdapterRegistry;
  fetchImpl?: typeof fetch;
  rateLimiter?: LoginRateLimiter;
  vkeyRateLimiter?: SlidingWindowRateLimiter;
  budgetGuard?: BudgetGuard;
  logRetention?: LogRetentionService;
  credentialTestTimeoutMs?: number;
  webDistDir?: string;
  now?: () => number;
}

export function createApp(options: CreateAppOptions): Hono<{ Variables: GatewayVariables }> {
  const app = new Hono<{ Variables: GatewayVariables }>();
  const startedAtMs = options.startedAtMs ?? Date.now();
  const logger = options.logger ?? createLogger(options.config.env.LOG_LEVEL);
  const runtime =
    options.runtime ??
    new GatewayRuntime({
      db: options.db,
      yamlBaseline: options.config.gateway,
      encryptionMasterKey: options.config.env.ENCRYPTION_MASTER_KEY,
      logger,
      now: options.now,
      initialKeyPool: options.keyPool,
    });
  const pricing = options.pricing ?? new PricingService({ db: options.db });
  const usageQueue =
    options.usageQueue ??
    new UsageQueue({
      db: options.db,
      sqlite: options.sqlite,
      logger,
    });
  const now = options.now ?? (() => Date.now());
  const vkeyRateLimiter =
    options.vkeyRateLimiter ?? new SlidingWindowRateLimiter({ now, enableCleanupTimer: true });
  const budgetGuard = options.budgetGuard ?? new BudgetGuard({ db: options.db, usageQueue, now });
  budgetGuard.attachUsageQueue(usageQueue);
  usageQueue.addEnqueueListener((event) => {
    budgetGuard.recordSpend(event.virtualKeyId, event.costUsd, event.createdAt);
  });
  const logRetention =
    options.logRetention ??
    new LogRetentionService({
      db: options.db,
      sqlite: options.sqlite,
      envRetentionDays: options.config.env.LOG_RETENTION_DAYS,
      yamlRetentionDays: options.config.gateway.logs?.retentionDays,
      logger,
      now,
      onPruned: (cutoffMs) => {
        if (cutoffMs >= getUtcMonthStartMs(now())) {
          budgetGuard.invalidateAll();
        }
      },
    });
  const registry = options.registry ?? createDefaultUpstreamRegistry();
  const executor = new GatewayExecutor({
    runtime,
    registry,
    pricing,
    usageQueue,
    logger,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });

  app.use('*', async (c, next) => {
    const incomingRequestId = c.req.header('x-request-id');
    const requestId =
      incomingRequestId && REQUEST_ID_REGEX.test(incomingRequestId)
        ? incomingRequestId
        : randomUUID();

    c.set('requestId', requestId);
    c.header('X-Request-Id', requestId);

    const startMs = Date.now();
    await next();

    logger.info('http_request', {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - startMs,
    });
  });

  app.route(
    '/healthz',
    createHealthRoutes({
      sqlite: options.sqlite,
      getProvidersLoaded: () => runtime.getSnapshot().providers.size,
      startedAtMs,
    }),
  );

  app.route(
    '/v1',
    createV1Routes({
      db: options.db,
      runtime,
      executor,
      usageQueue,
      vkeyRateLimiter,
      budgetGuard,
      now,
    }),
  );

  app.route(
    '/admin/cli-bridge',
    createAdminCliBridgeRoutes({
      adminMasterKey: options.config.env.ADMIN_MASTER_KEY,
      runtime,
      cliBridgeUrl: options.config.env.CLI_BRIDGE_URL,
      cliBridgeApiKey: options.config.env.CLI_BRIDGE_API_KEY,
      fetchImpl: options.fetchImpl,
      now: options.now,
    }),
  );

  app.route(
    '/admin',
    createAdminRoutes({
      db: options.db,
      adminMasterKey: options.config.env.ADMIN_MASTER_KEY,
      cookieSecure: options.config.env.COOKIE_SECURE ?? false,
      trustProxy: options.config.env.TRUST_PROXY ?? false,
      rateLimiter: options.rateLimiter,
      vkeyRateLimiter,
      budgetGuard,
      logRetention,
      now,
      runtime,
      executor,
      fetchImpl: options.fetchImpl,
      credentialTestTimeoutMs: options.credentialTestTimeoutMs,
    }),
  );

  app.get('/', (c) => c.redirect('/ui/', 302));
  app.get('/ui', (c) => c.redirect('/ui/', 302));

  const webDistDir = path.resolve(options.webDistDir ?? DEFAULT_WEB_DIST_DIR);
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (existsSync(indexHtmlPath)) {
    const relativeRoot = path.relative(process.cwd(), webDistDir);
    const staticRoot =
      relativeRoot.length === 0 ? '.' : path.isAbsolute(relativeRoot) ? webDistDir : relativeRoot;

    app.use(
      '/ui/*',
      serveStatic({
        root: staticRoot,
        rewriteRequestPath: (requestPath) => requestPath.replace(/^\/ui/, '') || '/',
        onFound: (foundPath, c) => {
          if (foundPath.endsWith('index.html')) {
            c.header('Cache-Control', 'no-cache');
          }
        },
      }),
    );

    app.get('/ui/*', async (c) => {
      let decodedPath = c.req.path;
      try {
        decodedPath = decodeURIComponent(c.req.path);
      } catch {
        // Keep raw path for traversal check below.
      }
      if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(decodedPath)) {
        return sendErrorResponse(c, 400, {
          message: 'Invalid path',
          type: 'invalid_request_error',
          code: 'invalid_path',
        });
      }
      if (decodedPath.startsWith('/ui/assets/')) {
        return sendErrorResponse(c, 404, {
          message: 'Asset not found',
          type: 'not_found_error',
          code: 'not_found',
        });
      }
      const html = await readFile(indexHtmlPath, 'utf-8');
      c.header('Cache-Control', 'no-cache');
      return c.html(html, 200);
    });
  }

  app.notFound((c) => {
    if (isAnthropicMessagesPath(c.req.path)) {
      return sendAnthropicErrorResponse(c, 404, {
        message: 'Route not found',
        type: 'not_found_error',
        code: 'not_found',
      });
    }
    return sendErrorResponse(c, 404, {
      message: 'Route not found',
      type: 'not_found_error',
      code: 'not_found',
    });
  });

  app.onError((error, c) => {
    if (error instanceof GatewayError) {
      if (isAnthropicMessagesPath(c.req.path)) {
        return sendAnthropicErrorResponse(c, error.status, {
          message: error.message,
          type: error.type,
          code: error.code,
        });
      }
      return sendErrorResponse(c, error.status, {
        message: error.message,
        type: error.type,
        code: error.code,
        param: error.param,
      });
    }

    logger.error('unhandled_error', {
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      error,
    });

    if (isAnthropicMessagesPath(c.req.path)) {
      return sendAnthropicErrorResponse(c, 500, {
        message: 'Internal server error',
        type: 'api_error',
        code: 'internal_server_error',
      });
    }
    return sendErrorResponse(c, 500, {
      message: 'Internal server error',
      type: 'api_error',
      code: 'internal_server_error',
    });
  });

  return app;
}
