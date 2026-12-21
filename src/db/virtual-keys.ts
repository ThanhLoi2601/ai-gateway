import { randomUUID } from 'node:crypto';
import { desc, eq, ne } from 'drizzle-orm';
import { generateVirtualKey } from '../security/hash.js';
import type { AppDatabase } from './client.js';
import { type VirtualKeyRow, virtualKeys } from './schema.js';

export const ADMIN_PLAYGROUND_VIRTUAL_KEY_ID = '__admin_playground__';
export const ADMIN_PLAYGROUND_KEY_NAME = 'Admin Playground';
export const ADMIN_PLAYGROUND_KEY_PREFIX = 'internal';
export const ADMIN_PLAYGROUND_KEY_HASH = 'system_non_authable_playground';

export function ensureSystemVirtualKeys(db: AppDatabase): void {
  db.insert(virtualKeys)
    .values({
      id: ADMIN_PLAYGROUND_VIRTUAL_KEY_ID,
      name: ADMIN_PLAYGROUND_KEY_NAME,
      keyPrefix: ADMIN_PLAYGROUND_KEY_PREFIX,
      keyHash: ADMIN_PLAYGROUND_KEY_HASH,
      allowedModelsJson: null,
      rateLimitRpm: null,
      monthlyBudgetUsd: null,
      isActive: 0,
      createdAt: Date.now(),
      revokedAt: null,
      lastUsedAt: null,
    })
    .onConflictDoUpdate({
      target: virtualKeys.id,
      set: {
        name: ADMIN_PLAYGROUND_KEY_NAME,
        keyPrefix: ADMIN_PLAYGROUND_KEY_PREFIX,
        keyHash: ADMIN_PLAYGROUND_KEY_HASH,
        allowedModelsJson: null,
        rateLimitRpm: null,
        monthlyBudgetUsd: null,
        isActive: 0,
        revokedAt: null,
      },
    })
    .run();
}

export interface CreateVirtualKeyInput {
  name: string;
  allowedModels?: string[] | null;
  rateLimitRpm?: number | null;
  monthlyBudgetUsd?: number | null;
}

export interface CreatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  apiKey: string;
  allowedModels: string[] | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  createdAt: number;
}

export interface VirtualKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  isActive: boolean;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export type RevokeVirtualKeyResult =
  | { status: 'not_found' }
  | { status: 'revoked' | 'already_revoked'; id: string; revokedAt: number };

export function parseAllowedModels(allowedModelsJson: string | null): string[] | null {
  if (allowedModelsJson === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(allowedModelsJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const validStrings = parsed.filter((item): item is string => typeof item === 'string');
    return validStrings.length === parsed.length ? validStrings : [];
  } catch {
    // Fail closed if persisted JSON is malformed.
    return [];
  }
}

export function createVirtualKey(db: AppDatabase, input: CreateVirtualKeyInput): CreatedVirtualKey {
  const id = randomUUID();
  const createdAt = Date.now();
  const generated = generateVirtualKey();
  const allowedModels = input.allowedModels ?? null;
  const allowedModelsJson = allowedModels === null ? null : JSON.stringify(allowedModels);
  const rateLimitRpm = input.rateLimitRpm ?? null;
  const monthlyBudgetUsd = input.monthlyBudgetUsd ?? null;

  db.insert(virtualKeys)
    .values({
      id,
      name: input.name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      allowedModelsJson,
      rateLimitRpm,
      monthlyBudgetUsd,
      isActive: 1,
      createdAt,
      revokedAt: null,
      lastUsedAt: null,
    })
    .run();

  return {
    id,
    name: input.name,
    keyPrefix: generated.keyPrefix,
    apiKey: generated.apiKey,
    allowedModels,
    rateLimitRpm,
    monthlyBudgetUsd,
    createdAt,
  };
}

export function listVirtualKeys(db: AppDatabase): VirtualKeySummary[] {
  const rows = db
    .select({
      id: virtualKeys.id,
      name: virtualKeys.name,
      keyPrefix: virtualKeys.keyPrefix,
      allowedModelsJson: virtualKeys.allowedModelsJson,
      rateLimitRpm: virtualKeys.rateLimitRpm,
      monthlyBudgetUsd: virtualKeys.monthlyBudgetUsd,
      isActive: virtualKeys.isActive,
      createdAt: virtualKeys.createdAt,
      revokedAt: virtualKeys.revokedAt,
      lastUsedAt: virtualKeys.lastUsedAt,
    })
    .from(virtualKeys)
    .where(ne(virtualKeys.id, ADMIN_PLAYGROUND_VIRTUAL_KEY_ID))
    .orderBy(desc(virtualKeys.createdAt))
    .all();

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    allowedModels: parseAllowedModels(row.allowedModelsJson),
    rateLimitRpm: row.rateLimitRpm,
    monthlyBudgetUsd: row.monthlyBudgetUsd,
    isActive: row.isActive === 1,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
  }));
}

export function revokeVirtualKey(db: AppDatabase, id: string): RevokeVirtualKeyResult {
  if (id === ADMIN_PLAYGROUND_VIRTUAL_KEY_ID) {
    return { status: 'not_found' };
  }

  const existing = db
    .select({
      id: virtualKeys.id,
      isActive: virtualKeys.isActive,
      revokedAt: virtualKeys.revokedAt,
    })
    .from(virtualKeys)
    .where(eq(virtualKeys.id, id))
    .get();

  if (!existing) {
    return { status: 'not_found' };
  }

  if (existing.isActive === 0 && existing.revokedAt !== null) {
    return { status: 'already_revoked', id: existing.id, revokedAt: existing.revokedAt };
  }

  const revokedAt = Date.now();
  db.update(virtualKeys)
    .set({
      isActive: 0,
      revokedAt,
    })
    .where(eq(virtualKeys.id, id))
    .run();

  return { status: 'revoked', id: existing.id, revokedAt };
}

export function findVirtualKeyByHash(db: AppDatabase, keyHash: string): VirtualKeyRow | undefined {
  return db.select().from(virtualKeys).where(eq(virtualKeys.keyHash, keyHash)).get();
}
