import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { type AppDatabase, createDatabase } from './client.js';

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
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  dotenv.config();
  const databasePath = process.env.DATABASE_PATH ?? './data/gateway.sqlite';
  const conn = createDatabase(databasePath);
  try {
    runMigrations(conn.db);
    process.stdout.write(`Migrations applied successfully to ${databasePath}\n`);
  } finally {
    conn.close();
  }
}
