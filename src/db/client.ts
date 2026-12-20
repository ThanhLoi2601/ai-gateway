import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export interface DatabaseConnection {
  sqlite: Database.Database;
  db: AppDatabase;
  close: () => void;
}

function ensureParentDirectory(databasePath: string): void {
  if (databasePath === ':memory:' || databasePath.startsWith('file:')) {
    return;
  }
  const dir = path.dirname(path.resolve(databasePath));
  mkdirSync(dir, { recursive: true });
}

export function createDatabase(databasePath: string): DatabaseConnection {
  ensureParentDirectory(databasePath);
  const sqlite = new Database(databasePath);

  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');

  const db = drizzle(sqlite, { schema });
  let closed = false;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    sqlite.close();
  };

  return { sqlite, db, close };
}

export function checkDatabaseHealth(sqlite: Database.Database): boolean {
  try {
    const row = sqlite.prepare('SELECT 1 AS ok').get() as { ok?: unknown } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  }
}
