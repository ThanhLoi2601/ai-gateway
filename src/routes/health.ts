import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { checkDatabaseHealth } from '../db/client.js';

export interface HealthRoutesOptions {
  sqlite: Database.Database;
  providersLoaded?: number;
  getProvidersLoaded?: () => number;
  startedAtMs: number;
}

export function createHealthRoutes(options: HealthRoutesOptions): Hono {
  const health = new Hono();

  health.get('/', (c) => {
    const dbOk = checkDatabaseHealth(options.sqlite);
    const uptimeSec = Math.max(0, Math.floor((Date.now() - options.startedAtMs) / 1000));
    const providersLoaded = options.getProvidersLoaded
      ? options.getProvidersLoaded()
      : (options.providersLoaded ?? 0);

    return c.json(
      {
        status: dbOk ? 'ok' : 'degraded',
        uptimeSec,
        db: dbOk ? 'ok' : 'error',
        providersLoaded,
      },
      dbOk ? 200 : 503,
    );
  });

  return health;
}
