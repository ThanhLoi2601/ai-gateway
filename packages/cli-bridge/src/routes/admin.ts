import { Hono } from 'hono';
import { z } from 'zod';
import {
  LoginSessionError,
  type LoginSessionManager,
  type LoginSseEvent,
} from '../accounts/login-session.js';
import { type AccountStore, AccountStoreError } from '../accounts/store.js';
import { CLI_DRIVER_IDS, type CliDriverId, isRecord } from '../core/types.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { CLI_CATALOG, isWhitelistedDriverId } from '../installer/catalog.js';
import {
  InstallJobError,
  type InstallJobManager,
  type InstallSseEvent,
} from '../installer/job-manager.js';

const createAccountBodySchema = z.object({
  driver: z.string().trim().min(1, 'driver is required'),
  label: z.string().trim().min(1, 'label is required'),
});

const patchAccountBodySchema = z
  .object({
    label: z.string().trim().min(1).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => data.label !== undefined || data.isActive !== undefined, {
    message: 'At least one of label or isActive must be provided.',
  });

const loginInputBodySchema = z.object({
  input: z.string().min(1, 'input must be a non-empty string'),
});

function formatSseChunk(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function createEventStreamResponse(
  signal: AbortSignal,
  subscribeFn: (
    send: (event: string, data: unknown) => void,
    close: () => void,
  ) => {
    unsubscribe: () => void;
    finished: boolean;
  },
): Response {
  let closed = false;
  let unsubscribe = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
        unsubscribe();
      };

      const close = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      };

      const onAbort = (): void => {
        close();
      };

      const send = (event: string, data: unknown): void => {
        if (closed) {
          return;
        }
        try {
          controller.enqueue(formatSseChunk(event, data));
        } catch {
          close();
        }
      };

      if (signal.aborted) {
        close();
        return;
      }

      const sub = subscribeFn(send, close);
      unsubscribe = sub.unsubscribe;

      if (sub.finished) {
        close();
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });
    },
    cancel() {
      closed = true;
      unsubscribe();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

function buildClisResponse(
  registry: DriverRegistry,
  jobManager: InstallJobManager,
  accountStore: AccountStore,
) {
  const availability = registry.getAvailabilitySnapshot();
  const clis = CLI_DRIVER_IDS.map((driverId) => {
    const entry = CLI_CATALOG[driverId];
    const info = availability[driverId];
    return {
      driver: driverId,
      displayName: entry.displayName,
      status: info.status,
      binaryPath: info.binaryPath,
      version: info.version,
      activeProcesses: info.activeProcesses,
      ...(info.disabled ? { disabled: true } : {}),
      installMethod: entry.installMethod,
      packageName: entry.packageName,
      manualInstallUrl: entry.manualInstallUrl,
      multiAccountSupport: entry.multiAccountSupport,
      activeJobId: jobManager.getActiveJobId(driverId),
      accounts: accountStore.getDriverSummary(driverId),
    };
  });

  return {
    toolsDir: registry.getToolsDir(),
    clis,
  };
}

export interface BridgeAdminRoutesOptions {
  registry: DriverRegistry;
  jobManager: InstallJobManager;
  accountStore: AccountStore;
  loginManager: LoginSessionManager;
}

export function createBridgeAdminRoutes(options: BridgeAdminRoutesOptions): Hono {
  const { registry, jobManager, accountStore, loginManager } = options;
  const admin = new Hono();

  admin.get('/clis', (c) => {
    return c.json(buildClisResponse(registry, jobManager, accountStore), 200);
  });

  admin.post('/clis/refresh', async (c) => {
    await registry.refreshAll();
    return c.json(buildClisResponse(registry, jobManager, accountStore), 200);
  });

  admin.post('/clis/:driver/install', (c) => {
    const driver = c.req.param('driver');
    try {
      const started = jobManager.startInstall(driver);
      return c.json(started, 202);
    } catch (error) {
      if (error instanceof InstallJobError) {
        return c.json(
          {
            error: {
              code: error.code,
              message: error.message,
              ...(error.jobId ? { jobId: error.jobId } : {}),
              ...(error.activeJobId ? { activeJobId: error.activeJobId } : {}),
              ...(error.manualInstallUrl !== undefined
                ? { manualInstallUrl: error.manualInstallUrl }
                : {}),
            },
          },
          error.status,
        );
      }
      throw error;
    }
  });

  admin.get('/clis/jobs/:jobId/stream', (c) => {
    const jobId = c.req.param('jobId');
    if (!jobManager.getJob(jobId)) {
      return c.json(
        {
          error: {
            code: 'job_not_found',
            message: `Install job "${jobId}" was not found or has expired.`,
          },
        },
        404,
      );
    }

    return createEventStreamResponse(c.req.raw.signal, (send, close) => {
      return jobManager.subscribe(jobId, (evt: InstallSseEvent) => {
        send(evt.event, evt.data);
        if (evt.event === 'done') {
          close();
        }
      });
    });
  });

  admin.post('/clis/jobs/:jobId/cancel', (c) => {
    const jobId = c.req.param('jobId');
    try {
      const result = jobManager.cancelJob(jobId);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof InstallJobError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.get('/accounts', (c) => {
    const driverQuery = c.req.query('driver')?.trim();
    let filterDriver: CliDriverId | undefined;
    if (driverQuery) {
      if (!isWhitelistedDriverId(driverQuery)) {
        return c.json(
          {
            error: {
              code: 'invalid_driver',
              message: `Unknown CLI driver "${driverQuery}".`,
            },
          },
          400,
        );
      }
      filterDriver = driverQuery;
    }

    const accounts = accountStore
      .list(filterDriver)
      .map((acc) => accountStore.serializeAccount(acc, loginManager.getActiveSessionId(acc.id)));
    return c.json({ accounts }, 200);
  });

  admin.post('/accounts', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        { error: { code: 'invalid_json', message: 'Invalid JSON request body.' } },
        400,
      );
    }
    if (!isRecord(rawBody)) {
      return c.json(
        { error: { code: 'invalid_body', message: 'Request body must be a JSON object.' } },
        400,
      );
    }

    const parsed = createAccountBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json(
        {
          error: {
            code: 'invalid_request_body',
            message: issue ? issue.message : 'Invalid account payload.',
          },
        },
        400,
      );
    }

    try {
      const created = accountStore.create(parsed.data);
      return c.json(accountStore.serializeAccount(created, null), 201);
    } catch (error) {
      if (error instanceof AccountStoreError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.patch('/accounts/:id', async (c) => {
    const id = c.req.param('id');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        { error: { code: 'invalid_json', message: 'Invalid JSON request body.' } },
        400,
      );
    }
    if (!isRecord(rawBody)) {
      return c.json(
        { error: { code: 'invalid_body', message: 'Request body must be a JSON object.' } },
        400,
      );
    }

    const parsed = patchAccountBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json(
        {
          error: {
            code: 'invalid_request_body',
            message: issue ? issue.message : 'Invalid account update payload.',
          },
        },
        400,
      );
    }

    try {
      const updated = accountStore.update(id, parsed.data);
      return c.json(
        accountStore.serializeAccount(updated, loginManager.getActiveSessionId(updated.id)),
        200,
      );
    } catch (error) {
      if (error instanceof AccountStoreError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.delete('/accounts/:id', async (c) => {
    const id = c.req.param('id');
    if (!accountStore.getById(id)) {
      return c.json(
        { error: { code: 'account_not_found', message: `Account "${id}" not found.` } },
        404,
      );
    }

    await loginManager.cancelForAccount(id);
    try {
      const deleted = await accountStore.delete(id);
      return c.json({ id: deleted.id, deleted: true }, 200);
    } catch (error) {
      if (error instanceof AccountStoreError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.post('/accounts/:id/status', async (c) => {
    const id = c.req.param('id');
    try {
      const result = await loginManager.checkAccountStatus(id);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof LoginSessionError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.post('/accounts/:id/login/start', async (c) => {
    const id = c.req.param('id');
    try {
      const started = await loginManager.startLogin(id);
      return c.json(started, 202);
    } catch (error) {
      if (error instanceof LoginSessionError) {
        return c.json(
          {
            error: {
              code: error.code,
              message: error.message,
              ...(error.sessionId ? { sessionId: error.sessionId } : {}),
            },
          },
          error.status,
        );
      }
      throw error;
    }
  });

  admin.get('/accounts/:id/login/:sessionId/stream', (c) => {
    const accountId = c.req.param('id');
    const sessionId = c.req.param('sessionId');

    try {
      // Probe existence before creating the ReadableStream so 404 returns JSON cleanly.
      const probe = loginManager.subscribe(accountId, sessionId, () => {});
      probe.unsubscribe();
    } catch (error) {
      if (error instanceof LoginSessionError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }

    return createEventStreamResponse(c.req.raw.signal, (send, close) => {
      return loginManager.subscribe(accountId, sessionId, (evt: LoginSseEvent) => {
        send(evt.event, evt.data);
        if (evt.event === 'done') {
          close();
        }
      });
    });
  });

  admin.post('/accounts/:id/login/:sessionId/input', async (c) => {
    const accountId = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        { error: { code: 'invalid_json', message: 'Invalid JSON request body.' } },
        400,
      );
    }

    const parsed = loginInputBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json(
        {
          error: {
            code: 'invalid_login_input',
            message: issue ? issue.message : 'input must be a non-empty string.',
          },
        },
        400,
      );
    }

    try {
      loginManager.sendInput(accountId, sessionId, parsed.data.input);
      return c.json({ ok: true }, 200);
    } catch (error) {
      if (error instanceof LoginSessionError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  admin.post('/accounts/:id/login/:sessionId/cancel', (c) => {
    const accountId = c.req.param('id');
    const sessionId = c.req.param('sessionId');
    try {
      const result = loginManager.cancelSession(accountId, sessionId);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof LoginSessionError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    }
  });

  return admin;
}
