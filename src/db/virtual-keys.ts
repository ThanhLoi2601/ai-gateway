import { randomUUID } from 'node:crypto';
import { desc, eq, ne } from 'drizzle-orm';
import { generateVirtualKey } from '../security/hash.js';
import type { AppDatabase } from './client.js';
import { type VirtualKeyRow, virtualKeys } from './schema.js';

export const ADMIN_PLAYGROUND_VIRTUAL_KEY_ID = '__admin_playground__';
export const ADMIN_PLAYGROUND_KEY_NAME = 'Admin Playground';
export const ADMIN_PLAYGROUND_KEY_PREFIX = 'internal';
export const ADMIN_PLAYGROUND_KEY_HASH = 'system_non_authable_playground';

export function resolveEffectiveRpmLimit(
  row: Pick<VirtualKeyRow, 'rpmLimit' | 'rateLimitRpm'>,
): number | null {
  return row.rpmLimit ?? row.rateLimitRpm ?? null;
}

export function resolveEffectiveMaxUsdPerDay(
  row: Pick<VirtualKeyRow, 'maxUsdPerDay'>,
): number | null {
  return row.maxUsdPerDay ?? null;
}

export function resolveEffectiveMaxUsdPerMonth(
  row: Pick<VirtualKeyRow, 'maxUsdPerMonth' | 'monthlyBudgetUsd'>,
): number | null {
  return row.maxUsdPerMonth ?? row.monthlyBudgetUsd ?? null;
}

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
      rpmLimit: null,
      maxUsdPerDay: null,
      maxUsdPerMonth: null,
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
        rpmLimit: null,
        maxUsdPerDay: null,
        maxUsdPerMonth: null,
        isActive: 0,
        revokedAt: null,
      },
    })
    .run();
}

export interface CreateVirtualKeyInput {
  name: string;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
  maxUsdPerDay?: number | null;
  maxUsdPerMonth?: number | null;
  rateLimitRpm?: number | null;
  monthlyBudgetUsd?: number | null;
}

export interface UpdateVirtualKeyInput {
  name?: string;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
  maxUsdPerDay?: number | null;
  maxUsdPerMonth?: number | null;
  rateLimitRpm?: number | null;
  monthlyBudgetUsd?: number | null;
  isActive?: boolean;
}

export interface CreatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  apiKey: string;
  allowedModels: string[] | null;
  rpmLimit: number | null;
  maxUsdPerDay: number | null;
  maxUsdPerMonth: number | null;
  rateLimitRpm: number | null;
  monthlyBudgetUsd: number | null;
  createdAt: number;
}

export interface VirtualKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  allowedModels: string[] | null;
  rpmLimit: number | null;
  maxUsdPerDay: number | null;
  maxUsdPerMonth: number | null;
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

function toSummary(row: VirtualKeyRow): VirtualKeySummary {
  const effectiveRpm = resolveEffectiveRpmLimit(row);
  const effectiveDay = resolveEffectiveMaxUsdPerDay(row);
  const effectiveMonth = resolveEffectiveMaxUsdPerMonth(row);
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    allowedModels: parseAllowedModels(row.allowedModelsJson),
    rpmLimit: effectiveRpm,
    maxUsdPerDay: effectiveDay,
    maxUsdPerMonth: effectiveMonth,
    rateLimitRpm: effectiveRpm,
    monthlyBudgetUsd: effectiveMonth,
    isActive: row.isActive === 1,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
  };
}

export function createVirtualKey(db: AppDatabase, input: CreateVirtualKeyInput): CreatedVirtualKey {
  const id = randomUUID();
  const createdAt = Date.now();
  const generated = generateVirtualKey();
  const allowedModels = input.allowedModels ?? null;
  const allowedModelsJson = allowedModels === null ? null : JSON.stringify(allowedModels);

  const hasExplicitRpmLimit = input.rpmLimit !== undefined;
  const effectiveRpmLimit = hasExplicitRpmLimit
    ? (input.rpmLimit ?? null)
    : (input.rateLimitRpm ?? null);

  const maxUsdPerDay = input.maxUsdPerDay ?? null;

  const hasExplicitMaxMonth = input.maxUsdPerMonth !== undefined;
  const effectiveMaxMonth = hasExplicitMaxMonth
    ? (input.maxUsdPerMonth ?? null)
    : (input.monthlyBudgetUsd ?? null);

  db.insert(virtualKeys)
    .values({
      id,
      name: input.name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      allowedModelsJson,
      // When created via legacy fields only (without v1.5 fields), keep v1.5 columns null
      // so legacy direct-column updates still take effect via fallback resolution.
      rateLimitRpm: effectiveRpmLimit,
      monthlyBudgetUsd: effectiveMaxMonth,
      rpmLimit: hasExplicitRpmLimit ? effectiveRpmLimit : null,
      maxUsdPerDay,
      maxUsdPerMonth: hasExplicitMaxMonth ? effectiveMaxMonth : null,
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
    rpmLimit: effectiveRpmLimit,
    maxUsdPerDay,
    maxUsdPerMonth: effectiveMaxMonth,
    rateLimitRpm: effectiveRpmLimit,
    monthlyBudgetUsd: effectiveMaxMonth,
    createdAt,
  };
}

export function updateVirtualKey(
  db: AppDatabase,
  id: string,
  input: UpdateVirtualKeyInput,
  nowMs: number = Date.now(),
): VirtualKeySummary | null {
  if (id === ADMIN_PLAYGROUND_VIRTUAL_KEY_ID) {
    return null;
  }

  const existing = db.select().from(virtualKeys).where(eq(virtualKeys.id, id)).get();
  if (!existing) {
    return null;
  }

  const nextName = input.name !== undefined ? input.name : existing.name;
  const nextAllowedModelsJson =
    input.allowedModels !== undefined
      ? input.allowedModels === null
        ? null
        : JSON.stringify(input.allowedModels)
      : existing.allowedModelsJson;

  const rpmProvided = input.rpmLimit !== undefined || input.rateLimitRpm !== undefined;
  const nextRpm = rpmProvided
    ? ((input.rpmLimit !== undefined ? input.rpmLimit : input.rateLimitRpm) ?? null)
    : resolveEffectiveRpmLimit(existing);

  const nextMaxUsdPerDay =
    input.maxUsdPerDay !== undefined ? input.maxUsdPerDay : resolveEffectiveMaxUsdPerDay(existing);

  const monthProvided = input.maxUsdPerMonth !== undefined || input.monthlyBudgetUsd !== undefined;
  const nextMaxUsdPerMonth = monthProvided
    ? ((input.maxUsdPerMonth !== undefined ? input.maxUsdPerMonth : input.monthlyBudgetUsd) ?? null)
    : resolveEffectiveMaxUsdPerMonth(existing);

  let nextIsActive = existing.isActive;
  let nextRevokedAt = existing.revokedAt;
  if (input.isActive !== undefined) {
    nextIsActive = input.isActive ? 1 : 0;
    nextRevokedAt = input.isActive ? null : (existing.revokedAt ?? nowMs);
  }

  db.update(virtualKeys)
    .set({
      name: nextName,
      allowedModelsJson: nextAllowedModelsJson,
      rpmLimit: nextRpm,
      rateLimitRpm: nextRpm,
      maxUsdPerDay: nextMaxUsdPerDay,
      maxUsdPerMonth: nextMaxUsdPerMonth,
      monthlyBudgetUsd: nextMaxUsdPerMonth,
      isActive: nextIsActive,
      revokedAt: nextRevokedAt,
    })
    .where(eq(virtualKeys.id, id))
    .run();

  const updated = db.select().from(virtualKeys).where(eq(virtualKeys.id, id)).get();
  return updated ? toSummary(updated) : null;
}

export function listVirtualKeys(db: AppDatabase): VirtualKeySummary[] {
  const rows = db
    .select()
    .from(virtualKeys)
    .where(ne(virtualKeys.id, ADMIN_PLAYGROUND_VIRTUAL_KEY_ID))
    .orderBy(desc(virtualKeys.createdAt))
    .all();

  return rows.map(toSummary);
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
