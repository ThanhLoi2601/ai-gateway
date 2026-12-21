import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { loadDotEnvIfExists } from '../config/loader.js';
import { type AppDatabase, createDatabase } from './client.js';
import { ensureSystemVirtualKeys } from './virtual-keys.js';

export function resolveMigrationsFolder(customFolder?: string): string {
  if (customFolder) {
    return customFolder;
  }
  return fileURLToPath(new URL('../../drizzle', import.meta.url));
}

export function runMigrations(db: AppDatabase, migrationsFolder?: string): void {
  migrate(db, {
    migrationsFolder: resolveMigrationsFolder(migrationsFolder),
  });
  ensureSystemVirtualKeys(db);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const resolvedEntry = path.resolve(entry);
  const currentFile = fileURLToPath(import.meta.url);
  if (process.platform === 'win32') {
    return resolvedEntry.toLowerCase() === currentFile.toLowerCase();
  }
  return resolvedEntry === currentFile;
}

if (isMainModule()) {
  loadDotEnvIfExists();
  const databasePath = process.env.DATABASE_PATH ?? './data/gateway.sqlite';
  const conn = createDatabase(databasePath);
  try {
    runMigrations(conn.db);
    process.stdout.write(`Migrations applied successfully to ${databasePath}\n`);
  } finally {
    conn.close();
  }
}
