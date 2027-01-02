import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadAppConfig, loadDotEnvIfExists } from './config/loader.js';
import type { AppConfig } from './config/schema.js';
import { BudgetGuard, getUtcMonthStartMs } from './core/budget-guard.js';
import { SlidingWindowRateLimiter } from './core/rate-limiter.js';
import { GatewayRuntime } from './core/runtime.js';
import { type DatabaseConnection, createDatabase } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { LogRetentionService } from './db/retention.js';
import { UsageQueue, type UsageQueueOptions } from './db/usage-queue.js';
import { type Logger, createLogger } from './security/redaction.js';

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;

type ShutdownSignal = NodeJS.Signals | 'manual';

interface ClosableHttpServer {
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface SignalTarget {
  once: (event: NodeJS.Signals, listener: () => void) => unknown;
  off: (event: NodeJS.Signals, listener: () => void) => unknown;
}

export interface StartServerOptions {
  config?: AppConfig;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  usageQueueOptions?: Pick<UsageQueueOptions, 'batchSize' | 'flushIntervalMs' | 'maxQueueSize'>;
  shutdownTimeoutMs?: number;
  registerSignalHandlers?: boolean;
  signalTarget?: SignalTarget;
  onExit?: (code: number) => void;
}

export interface GatewayServerHandle {
  server: ReturnType<typeof serve>;
  app: ReturnType<typeof createApp>;
  runtime: GatewayRuntime;
  dbConn: DatabaseConnection;
  usageQueue: UsageQueue;
  logger: Logger;
  ready: Promise<{ address: string; port: number }>;
  shutdown: (signal?: ShutdownSignal) => Promise<number>;
}

export function startServer(options: StartServerOptions = {}): GatewayServerHandle {
  const config = options.config ?? loadAppConfig();
  const logger = options.logger ?? createLogger(config.env.LOG_LEVEL);
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const dbConn = createDatabase(config.env.DATABASE_PATH);

  let server: ReturnType<typeof serve>;
  let app: ReturnType<typeof createApp>;
  let runtime: GatewayRuntime;
  let usageQueue: UsageQueue;
  let vkeyRateLimiter: SlidingWindowRateLimiter | undefined;
  let logRetention: LogRetentionService | undefined;
  let resolveReady!: (info: { address: string; port: number }) => void;
  let rejectReady!: (error: unknown) => void;
  let readySettled = false;

  const ready = new Promise<{ address: string; port: number }>((resolve, reject) => {
    resolveReady = (info) => {
      if (!readySettled) {
        readySettled = true;
        resolve(info);
      }
    };
    rejectReady = (error) => {
      if (!readySettled) {
        readySettled = true;
        reject(error);
      }
    };
  });

  try {
    runMigrations(dbConn.db);
    usageQueue = new UsageQueue({
      db: dbConn.db,
      sqlite: dbConn.sqlite,
      logger,
      batchSize: options.usageQueueOptions?.batchSize,
      flushIntervalMs: options.usageQueueOptions?.flushIntervalMs,
      maxQueueSize: options.usageQueueOptions?.maxQueueSize,
    });

    vkeyRateLimiter = new SlidingWindowRateLimiter({ enableCleanupTimer: true });
    const budgetGuard = new BudgetGuard({
      db: dbConn.db,
      usageQueue,
    });
    logRetention = new LogRetentionService({
      db: dbConn.db,
      sqlite: dbConn.sqlite,
      envRetentionDays: config.env.LOG_RETENTION_DAYS,
      yamlRetentionDays: config.gateway.logs?.retentionDays,
      logger,
      onPruned: (cutoffMs) => {
        if (cutoffMs >= getUtcMonthStartMs(Date.now())) {
          budgetGuard.invalidateAll();
        }
      },
    });
    logRetention.startScheduler();

    runtime = new GatewayRuntime({
      db: dbConn.db,
      yamlBaseline: config.gateway,
      encryptionMasterKey: config.env.ENCRYPTION_MASTER_KEY,
      logger,
    });

    app = createApp({
      db: dbConn.db,
      sqlite: dbConn.sqlite,
      config,
      logger,
      runtime,
      usageQueue,
      vkeyRateLimiter,
      budgetGuard,
      logRetention,
      fetchImpl: options.fetchImpl,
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
          providersLoaded: runtime.getSnapshot().providers.size,
        });
        resolveReady({ address: info.address, port: info.port });
      },
    );
  } catch (error) {
    dbConn.close();
    throw error;
  }

  let resourcesClosed = false;
  const closeResources = (): void => {
    if (resourcesClosed) {
      return;
    }
    resourcesClosed = true;
    logRetention?.stop();
    vkeyRateLimiter?.stop();
    usageQueue.stop();
    dbConn.close();
  };

  const closableServer = server as unknown as ClosableHttpServer;
  const signalTarget = options.signalTarget ?? process;
  let signalsRemoved = false;

  const onSigint = (): void => {
    void shutdown('SIGINT');
  };
  const onSigterm = (): void => {
    void shutdown('SIGTERM');
  };

  const removeSignalHandlers = (): void => {
    if (!options.registerSignalHandlers || signalsRemoved) {
      return;
    }
    signalsRemoved = true;
    signalTarget.off('SIGINT', onSigint);
    signalTarget.off('SIGTERM', onSigterm);
  };

  let shutdownPromise: Promise<number> | null = null;
  let shuttingDown = false;

  server.on('request', (_req, res) => {
    res.once('close', () => {
      if (shuttingDown) {
        closableServer.closeIdleConnections?.();
        queueMicrotask(() => {
          if (shuttingDown) {
            closableServer.closeIdleConnections?.();
          }
        });
      }
    });
  });

  const shutdown = (signal: ShutdownSignal = 'manual'): Promise<number> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shuttingDown = true;
    removeSignalHandlers();
    logger.info('server_shutdown_started', { signal });

    shutdownPromise = new Promise<number>((resolve) => {
      let settled = false;
      const finish = (code: number): void => {
        if (settled) {
          return;
        }
        settled = true;
        options.onExit?.(code);
        resolve(code);
      };

      const forceTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        logger.warn('server_shutdown_timeout', { signal, timeoutMs: shutdownTimeoutMs });
        closableServer.closeAllConnections?.();
        closeResources();
        finish(1);
      }, shutdownTimeoutMs);
      forceTimer.unref();

      server.close((error) => {
        clearTimeout(forceTimer);
        if (settled) {
          return;
        }
        if (error) {
          logger.error('server_shutdown_error', { signal, error });
        }
        closeResources();
        logger.info('server_shutdown_completed', { signal });
        finish(error ? 1 : 0);
      });

      closableServer.closeIdleConnections?.();
    });

    return shutdownPromise;
  };

  server.once('error', (error) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    shutdownPromise = Promise.resolve(1);
    removeSignalHandlers();
    logger.error('server_error', { error });
    closeResources();
    rejectReady(error);
    options.onExit?.(1);
  });

  if (options.registerSignalHandlers) {
    signalTarget.once('SIGINT', onSigint);
    signalTarget.once('SIGTERM', onSigterm);
  }

  return {
    server,
    app,
    runtime,
    dbConn,
    usageQueue,
    logger,
    ready,
    shutdown,
  };
}

function normalizeModulePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const resolvedEntry = normalizeModulePath(entry);
  const currentFile = normalizeModulePath(fileURLToPath(import.meta.url));
  if (process.platform === 'win32') {
    return resolvedEntry.toLowerCase() === currentFile.toLowerCase();
  }
  return resolvedEntry === currentFile;
}

function main(): void {
  loadDotEnvIfExists();
  startServer({
    registerSignalHandlers: true,
    onExit: (code) => {
      process.exit(code);
    },
  });
}

if (isMainModule()) {
  main();
}
