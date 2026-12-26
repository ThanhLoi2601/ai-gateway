import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { LoginSessionManager } from './accounts/login-session.js';
import { AccountPool } from './accounts/pool.js';
import { AccountStore } from './accounts/store.js';
import { createBridgeApp } from './app.js';
import { loadBridgeConfig } from './config/loader.js';
import type { BridgeConfig } from './config/schema.js';
import { assertBindAddressSafety } from './core/auth.js';
import { ConcurrencyLimiter } from './core/concurrency.js';
import { type BridgeLogger, createBridgeLogger } from './core/types.js';
import { DriverRegistry } from './drivers/registry.js';
import { InstallJobManager } from './installer/job-manager.js';

export interface StartBridgeServerOptions {
  config?: BridgeConfig;
  logger?: BridgeLogger;
  baseEnv?: NodeJS.ProcessEnv;
  registerSignalHandlers?: boolean;
  onExit?: (code: number) => void;
  tempRootDir?: string;
}

export interface BridgeServerHandle {
  server: ReturnType<typeof serve>;
  app: ReturnType<typeof createBridgeApp>;
  config: BridgeConfig;
  registry: DriverRegistry;
  limiter: ConcurrencyLimiter;
  accountStore: AccountStore;
  accountPool: AccountPool;
  installJobManager: InstallJobManager;
  loginSessionManager: LoginSessionManager;
  logger: BridgeLogger;
  ready: Promise<{ address: string; port: number }>;
  shutdown: (signal?: NodeJS.Signals | 'manual') => Promise<void>;
}

interface ClosableServer {
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export async function startBridgeServer(
  options: StartBridgeServerOptions = {},
): Promise<BridgeServerHandle> {
  const baseEnv = options.baseEnv ?? process.env;
  const config = options.config ?? loadBridgeConfig({ env: baseEnv });
  assertBindAddressSafety(config.server.host, config.server.apiKey);

  const logger =
    options.logger ??
    createBridgeLogger(config.server.logLevel, config.server.apiKey ? [config.server.apiKey] : []);

  const registry = new DriverRegistry({ config, baseEnv });
  await registry.detectAll({ force: true });

  const limiter = new ConcurrencyLimiter({
    maxConcurrency: config.server.maxConcurrency,
    maxQueueSize: config.server.maxQueueSize,
    queueTimeoutMs: config.server.queueTimeoutMs,
  });

  const accountStore = new AccountStore({
    profilesDir: config.server.profilesDir,
  });
  const accountPool = new AccountPool({
    store: accountStore,
  });
  const extraSecrets = config.server.apiKey ? [config.server.apiKey] : [];
  const installJobManager = new InstallJobManager({
    registry,
    toolsDir: config.server.toolsDir,
    baseEnv,
    logger,
    extraSecrets,
  });
  const loginSessionManager = new LoginSessionManager({
    registry,
    store: accountStore,
    baseEnv,
    logger,
    extraSecrets,
    tempRootDir: options.tempRootDir,
  });

  const activeRequests = new Set<AbortController>();
  const app = createBridgeApp({
    config,
    registry,
    limiter,
    accountStore,
    accountPool,
    installJobManager,
    loginSessionManager,
    logger,
    baseEnv,
    activeRequests,
    tempRootDir: options.tempRootDir,
  });

  let resolveReady!: (info: { address: string; port: number }) => void;
  let rejectReady!: (error: unknown) => void;
  let settledReady = false;
  const ready = new Promise<{ address: string; port: number }>((resolve, reject) => {
    resolveReady = (info) => {
      if (!settledReady) {
        settledReady = true;
        resolve(info);
      }
    };
    rejectReady = (error) => {
      if (!settledReady) {
        settledReady = true;
        reject(error);
      }
    };
  });

  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.server.host,
      port: config.server.port,
    },
    (info) => {
      logger.info('cli_bridge_started', {
        host: info.address,
        port: info.port,
        drivers: registry.getAvailabilitySnapshot(),
      });
      resolveReady({ address: info.address, port: info.port });
    },
  );

  server.once('error', (error) => {
    rejectReady(error);
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = async (signal: NodeJS.Signals | 'manual' = 'manual'): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      logger.info('cli_bridge_stopping', { signal, activeRequests: activeRequests.size });
      installJobManager.shutdown();
      loginSessionManager.shutdown();
      for (const controller of activeRequests) {
        controller.abort();
      }
      activeRequests.clear();

      const closable = server as unknown as ClosableServer;
      closable.closeIdleConnections?.();
      closable.closeAllConnections?.();

      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    })();
    return shutdownPromise;
  };

  if (options.registerSignalHandlers !== false) {
    const onExit = options.onExit ?? ((code: number) => process.exit(code));
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.once(sig, () => {
        void shutdown(sig).then(() => onExit(0));
      });
    }
  }

  return {
    server,
    app,
    config,
    registry,
    limiter,
    accountStore,
    accountPool,
    installJobManager,
    loginSessionManager,
    logger,
    ready,
    shutdown,
  };
}

function isDirectEntrypoint(): boolean {
  const argvPath = process.argv[1];
  if (!argvPath) {
    return false;
  }
  try {
    return realpathSync(path.resolve(argvPath)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  void startBridgeServer()
    .then(async (handle) => {
      await handle.ready;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Fatal CLI Bridge startup error: ${message}\n`);
      process.exit(1);
    });
}
