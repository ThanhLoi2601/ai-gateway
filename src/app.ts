import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { AppConfig } from './config/schema.js';
import type { AppDatabase } from './db/client.js';
import type { GatewayVariables } from './middleware/virtual-key-auth.js';
import { createAdminRoutes } from './routes/admin.js';
import { createHealthRoutes } from './routes/health.js';
import { sendErrorResponse } from './routes/http-errors.js';
import { type Logger, createLogger } from './security/redaction.js';

const REQUEST_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

export interface CreateAppOptions {
  db: AppDatabase;
  sqlite: Database.Database;
  config: AppConfig;
  startedAtMs?: number;
  logger?: Logger;
}

export function createApp(options: CreateAppOptions): Hono<{ Variables: GatewayVariables }> {
  const app = new Hono<{ Variables: GatewayVariables }>();
  const startedAtMs = options.startedAtMs ?? Date.now();
  const logger = options.logger ?? createLogger(options.config.env.LOG_LEVEL);
  const providersLoaded = Object.keys(options.config.gateway.providers).length;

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
      providersLoaded,
      startedAtMs,
    }),
  );

  app.route(
    '/admin',
    createAdminRoutes({
      db: options.db,
      adminMasterKey: options.config.env.ADMIN_MASTER_KEY,
    }),
  );

  app.notFound((c) => {
    return sendErrorResponse(c, 404, {
      message: 'Route not found',
      type: 'not_found_error',
      code: 'not_found',
    });
  });

  app.onError((error, c) => {
    logger.error('unhandled_error', {
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      error,
    });

    return sendErrorResponse(c, 500, {
      message: 'Internal server error',
      type: 'api_error',
      code: 'internal_server_error',
    });
  });

  return app;
}
