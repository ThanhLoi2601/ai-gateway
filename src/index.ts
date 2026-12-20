import { serve } from '@hono/node-server';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import { loadAppConfig } from './config/loader.js';
import { createDatabase } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createLogger } from './security/redaction.js';

const SHUTDOWN_TIMEOUT_MS = 10000;

function main(): void {
  dotenv.config();

  const config = loadAppConfig();
  const logger = createLogger(config.env.LOG_LEVEL);
  const dbConn = createDatabase(config.env.DATABASE_PATH);

  let server: ReturnType<typeof serve>;
  try {
    runMigrations(dbConn.db);

    const app = createApp({
      db: dbConn.db,
      sqlite: dbConn.sqlite,
      config,
      logger,
    });

    server = serve(
      {
        fetch: app.fetch,
        hostname: config.env.HOST,
        port: config.env.PORT,
      },
      (info) => {
        logger.info('server_started', {
          host: info.address,
          port: info.port,
          providersLoaded: Object.keys(config.gateway.providers).length,
        });
      },
    );
  } catch (error) {
    dbConn.close();
    throw error;
  }

  let shuttingDown = false;
  server.once('error', (error) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.error('server_error', { error });
    dbConn.close();
    process.exit(1);
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('server_shutdown_started', { signal });

    const forceTimer = setTimeout(() => {
      logger.warn('server_shutdown_timeout', { signal, timeoutMs: SHUTDOWN_TIMEOUT_MS });
      dbConn.close();
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    server.close((error) => {
      clearTimeout(forceTimer);
      if (error) {
        logger.error('server_shutdown_error', { signal, error });
      }
      dbConn.close();
      logger.info('server_shutdown_completed', { signal });
      process.exit(error ? 1 : 0);
    });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main();
