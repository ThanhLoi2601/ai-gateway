import { Hono } from 'hono';
import { z } from 'zod';
import type { KeyPool } from '../core/key-pool.js';
import type { AppDatabase } from '../db/client.js';
import { queryUsageSummary } from '../db/usage.js';
import { createVirtualKey, listVirtualKeys, revokeVirtualKey } from '../db/virtual-keys.js';
import { createAdminAuthMiddleware } from '../middleware/admin-auth.js';
import type { GatewayVariables } from '../middleware/virtual-key-auth.js';
import { sendErrorResponse } from './http-errors.js';

const createVirtualKeyBodySchema = z.object({
  name: z.string().trim().min(1, 'name must not be empty').max(128),
  allowedModels: z.array(z.string().trim().min(1)).nullable().optional(),
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  monthlyBudgetUsd: z.number().nonnegative().nullable().optional(),
});

export interface AdminRoutesOptions {
  db: AppDatabase;
  adminMasterKey: string;
  keyPool?: KeyPool;
}

function parseDateQueryParam(raw: string | undefined): number | undefined | null {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(num) ? num : null;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed;
}

export function createAdminRoutes(options: AdminRoutesOptions): Hono<{
  Variables: GatewayVariables;
}> {
  const admin = new Hono<{ Variables: GatewayVariables }>();

  admin.use('*', createAdminAuthMiddleware(options.adminMasterKey));

  admin.post('/virtual-keys', async (c) => {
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

    const parsed = createVirtualKeyBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join('.') || null;
      return sendErrorResponse(c, 400, {
        message: firstIssue
          ? `${fieldPath ?? 'body'}: ${firstIssue.message}`
          : 'Invalid request body',
        type: 'invalid_request_error',
        code: 'invalid_request_body',
        param: fieldPath,
      });
    }

    const created = createVirtualKey(options.db, parsed.data);
    return c.json(created, 201);
  });

  admin.get('/virtual-keys', (c) => {
    const keys = listVirtualKeys(options.db);
    return c.json({ data: keys }, 200);
  });

  admin.delete('/virtual-keys/:id', (c) => {
    const id = c.req.param('id');
    const result = revokeVirtualKey(options.db, id);
    if (result.status === 'not_found') {
      return sendErrorResponse(c, 404, {
        message: 'Virtual key not found',
        type: 'not_found_error',
        code: 'virtual_key_not_found',
      });
    }

    return c.json(
      {
        id: result.id,
        isActive: false,
        revokedAt: result.revokedAt,
      },
      200,
    );
  });

  admin.get('/usage', (c) => {
    const fromParam = c.req.query('from');
    const toParam = c.req.query('to');
    const virtualKeyId = c.req.query('virtualKeyId')?.trim() || undefined;
    const provider = c.req.query('provider')?.trim() || undefined;

    const fromMs = parseDateQueryParam(fromParam);
    if (fromMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "from" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const toMs = parseDateQueryParam(toParam);
    if (toMs === null) {
      return sendErrorResponse(c, 400, {
        message: 'Invalid "to" query parameter; expected ISO-8601 date or epoch milliseconds',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'to',
      });
    }

    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      return sendErrorResponse(c, 400, {
        message: '"from" must be earlier than or equal to "to"',
        type: 'invalid_request_error',
        code: 'invalid_query_param',
        param: 'from',
      });
    }

    const report = queryUsageSummary(options.db, {
      fromMs,
      toMs,
      virtualKeyId,
      provider,
    });
    return c.json(report, 200);
  });

  admin.get('/providers/status', (c) => {
    const providers = options.keyPool?.getProvidersStatus() ?? [];
    return c.json({ providers }, 200);
  });

  return admin;
}
