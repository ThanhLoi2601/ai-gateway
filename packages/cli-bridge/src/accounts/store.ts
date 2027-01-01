import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { removeDirWithRetry } from '../core/process-runner.js';
import { ACCOUNT_LABEL_REGEX, CLI_DRIVER_IDS, type CliDriverId } from '../core/types.js';

export const ACCOUNT_STATUSES = ['pending', 'authenticated', 'expired', 'error'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export interface CliAccount {
  id: string;
  driver: CliDriverId;
  label: string;
  profileDir: string;
  status: AccountStatus;
  isActive: boolean;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SerializedCliAccount extends CliAccount {
  health: 'healthy' | 'cooldown';
  cooldownRemainingSec: number;
  activeLoginSessionId: string | null;
}

export interface AccountDriverSummary {
  total: number;
  authenticated: number;
  healthy: number;
}

const cliAccountSchema = z.object({
  id: z.string().regex(/^acc_[a-zA-Z0-9_-]+$/),
  driver: z.enum(CLI_DRIVER_IDS),
  label: z.string().regex(ACCOUNT_LABEL_REGEX),
  profileDir: z.string().min(1),
  status: z.enum(ACCOUNT_STATUSES),
  isActive: z.boolean(),
  cooldownUntil: z.number().nullable(),
  consecutiveErrors: z.number().int().min(0),
  lastErrorCode: z.string().nullable(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const accountsFileSchema = z.object({
  version: z.literal(1),
  accounts: z.array(cliAccountSchema),
});

export class AccountStoreError extends Error {
  readonly status: 400 | 404 | 409 | 500;
  readonly code: string;

  constructor(options: { status: 400 | 404 | 409 | 500; code: string; message: string }) {
    super(options.message);
    this.name = 'AccountStoreError';
    this.status = options.status;
    this.code = options.code;
  }
}

export function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);

  const normalizedParent =
    process.platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent;
  const normalizedCandidate =
    process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;

  const rel = path.relative(normalizedParent, normalizedCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function assertSafeProfileDir(profilesDir: string, profileDir: string): string {
  const resolvedParent = path.resolve(profilesDir);
  const resolvedCandidate = path.resolve(profileDir);

  if (!isPathInsideDir(resolvedParent, resolvedCandidate)) {
    throw new AccountStoreError({
      status: 400,
      code: 'unsafe_profile_path',
      message: 'Account profile directory escapes configured profilesDir.',
    });
  }

  const rel = path.relative(resolvedParent, resolvedCandidate);
  const segments = rel.split(/[\\/]+/).filter((part) => part.length > 0);
  if (segments.length !== 2) {
    throw new AccountStoreError({
      status: 400,
      code: 'unsafe_profile_path',
      message: 'Account profile directory must reside exactly at <profilesDir>/<driver>/<id>.',
    });
  }

  return resolvedCandidate;
}

function enforcePosixMode(targetPath: string, mode: number): void {
  if (process.platform === 'win32') {
    return;
  }
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems without POSIX permission bits (e.g. FAT/WSL drvFS).
  }
}

function isRetryableRenameError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = String(error.code);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

export interface AccountStoreOptions {
  profilesDir: string;
  now?: () => number;
}

export class AccountStore {
  readonly profilesDir: string;
  readonly storePath: string;
  private readonly now: () => number;
  private readonly accounts = new Map<string, CliAccount>();
  private lastCreatedAt = 0;

  constructor(options: AccountStoreOptions) {
    this.profilesDir = path.resolve(options.profilesDir);
    this.storePath = path.join(this.profilesDir, 'accounts.json');
    this.now = options.now ?? (() => Date.now());
    this.loadIfExists();
  }

  private loadIfExists(): void {
    if (!existsSync(this.storePath)) {
      return;
    }

    const rawText = readFileSync(this.storePath, 'utf8');
    if (rawText.trim().length === 0) {
      return;
    }

    const parsedJson: unknown = JSON.parse(rawText);
    const parsed = accountsFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'accounts'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid accounts.json metadata at "${this.storePath}": ${details}`);
    }

    for (const account of parsed.data.accounts) {
      const safeDir = assertSafeProfileDir(this.profilesDir, account.profileDir);
      this.accounts.set(account.id, { ...account, profileDir: safeDir });
      if (account.createdAt > this.lastCreatedAt) {
        this.lastCreatedAt = account.createdAt;
      }
    }
  }

  private persist(): void {
    mkdirSync(this.profilesDir, { recursive: true, mode: 0o700 });
    enforcePosixMode(this.profilesDir, 0o700);
    const ordered = this.list();
    const payload = JSON.stringify({ version: 1, accounts: ordered }, null, 2);
    const tmpPath = path.join(
      this.profilesDir,
      `accounts.json.${randomBytes(6).toString('hex')}.tmp`,
    );

    try {
      writeFileSync(tmpPath, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      enforcePosixMode(tmpPath, 0o600);
      let lastError: unknown;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          renameSync(tmpPath, this.storePath);
          return;
        } catch (error) {
          lastError = error;
          if (!isRetryableRenameError(error) || attempt === 4) {
            throw error;
          }
        }
      }
      throw lastError;
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure for tmp file.
      }
      throw error;
    }
  }

  list(driver?: CliDriverId): CliAccount[] {
    const items: CliAccount[] = [];
    for (const account of this.accounts.values()) {
      if (driver && account.driver !== driver) {
        continue;
      }
      items.push({ ...account });
    }
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

  getById(id: string): CliAccount | undefined {
    const account = this.accounts.get(id);
    return account ? { ...account } : undefined;
  }

  getByDriverAndLabel(driver: CliDriverId, label: string): CliAccount | undefined {
    const targetLower = label.toLowerCase();
    for (const account of this.accounts.values()) {
      if (account.driver === driver && account.label.toLowerCase() === targetLower) {
        return { ...account };
      }
    }
    return undefined;
  }

  create(input: { driver: string; label: string }): CliAccount {
    if (!(CLI_DRIVER_IDS as readonly string[]).includes(input.driver)) {
      throw new AccountStoreError({
        status: 400,
        code: 'invalid_driver',
        message: `Unknown CLI driver "${input.driver}". Supported drivers: ${CLI_DRIVER_IDS.join(', ')}.`,
      });
    }
    const driver = input.driver as CliDriverId;
    const label = input.label.trim();
    if (!ACCOUNT_LABEL_REGEX.test(label)) {
      throw new AccountStoreError({
        status: 400,
        code: 'invalid_account_label',
        message: `Account label must match ${ACCOUNT_LABEL_REGEX.source}.`,
      });
    }

    if (this.getByDriverAndLabel(driver, label)) {
      throw new AccountStoreError({
        status: 409,
        code: 'account_label_exists',
        message: `An account with label "${label}" already exists for driver "${driver}".`,
      });
    }

    const id = `acc_${randomBytes(6).toString('hex')}`;
    const profileDir = assertSafeProfileDir(
      this.profilesDir,
      path.join(this.profilesDir, driver, id),
    );
    const driverDir = path.dirname(profileDir);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    enforcePosixMode(this.profilesDir, 0o700);
    enforcePosixMode(driverDir, 0o700);
    enforcePosixMode(profileDir, 0o700);

    const rawNow = this.now();
    const ts = rawNow > this.lastCreatedAt ? rawNow : this.lastCreatedAt + 1;
    this.lastCreatedAt = ts;
    const account: CliAccount = {
      id,
      driver,
      label,
      profileDir,
      status: 'pending',
      isActive: true,
      cooldownUntil: null,
      consecutiveErrors: 0,
      lastErrorCode: null,
      lastUsedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    this.accounts.set(id, account);
    this.persist();
    return { ...account };
  }

  update(id: string, patch: { label?: string; isActive?: boolean }): CliAccount {
    const existing = this.accounts.get(id);
    if (!existing) {
      throw new AccountStoreError({
        status: 404,
        code: 'account_not_found',
        message: `Account "${id}" not found.`,
      });
    }

    let nextLabel = existing.label;
    if (patch.label !== undefined) {
      const trimmed = patch.label.trim();
      if (!ACCOUNT_LABEL_REGEX.test(trimmed)) {
        throw new AccountStoreError({
          status: 400,
          code: 'invalid_account_label',
          message: `Account label must match ${ACCOUNT_LABEL_REGEX.source}.`,
        });
      }
      const conflict = this.getByDriverAndLabel(existing.driver, trimmed);
      if (conflict && conflict.id !== existing.id) {
        throw new AccountStoreError({
          status: 409,
          code: 'account_label_exists',
          message: `An account with label "${trimmed}" already exists for driver "${existing.driver}".`,
        });
      }
      nextLabel = trimmed;
    }

    const nextAccount: CliAccount = {
      ...existing,
      label: nextLabel,
      isActive: patch.isActive ?? existing.isActive,
      updatedAt: this.now(),
    };
    this.accounts.set(id, nextAccount);
    this.persist();
    return { ...nextAccount };
  }

  updateRuntimeState(
    id: string,
    patch: Partial<
      Pick<
        CliAccount,
        'status' | 'cooldownUntil' | 'consecutiveErrors' | 'lastErrorCode' | 'lastUsedAt'
      >
    >,
    options: { persist?: boolean } = {},
  ): CliAccount | undefined {
    const existing = this.accounts.get(id);
    if (!existing) {
      return undefined;
    }
    const updated: CliAccount = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.cooldownUntil !== undefined ? { cooldownUntil: patch.cooldownUntil } : {}),
      ...(patch.consecutiveErrors !== undefined
        ? { consecutiveErrors: patch.consecutiveErrors }
        : {}),
      ...(patch.lastErrorCode !== undefined ? { lastErrorCode: patch.lastErrorCode } : {}),
      ...(patch.lastUsedAt !== undefined ? { lastUsedAt: patch.lastUsedAt } : {}),
      updatedAt: this.now(),
    };
    this.accounts.set(id, updated);
    if (options.persist !== false) {
      this.persist();
    }
    return { ...updated };
  }

  async delete(id: string): Promise<CliAccount> {
    const existing = this.accounts.get(id);
    if (!existing) {
      throw new AccountStoreError({
        status: 404,
        code: 'account_not_found',
        message: `Account "${id}" not found.`,
      });
    }

    const safeDir = assertSafeProfileDir(this.profilesDir, existing.profileDir);
    this.accounts.delete(id);
    this.persist();
    await removeDirWithRetry(safeDir);
    return { ...existing };
  }

  getDriverSummary(driver: CliDriverId, nowMs: number = this.now()): AccountDriverSummary {
    let total = 0;
    let authenticated = 0;
    let healthy = 0;

    for (const account of this.accounts.values()) {
      if (account.driver !== driver) {
        continue;
      }
      total += 1;
      if (account.status === 'authenticated') {
        authenticated += 1;
        const inCooldown = account.cooldownUntil !== null && account.cooldownUntil > nowMs;
        if (account.isActive && !inCooldown) {
          healthy += 1;
        }
      }
    }

    return { total, authenticated, healthy };
  }

  serializeAccount(
    account: CliAccount,
    activeLoginSessionId: string | null = null,
    nowMs: number = this.now(),
  ): SerializedCliAccount {
    const inCooldown = account.cooldownUntil !== null && account.cooldownUntil > nowMs;
    const cooldownRemainingSec =
      inCooldown && account.cooldownUntil !== null
        ? Math.max(1, Math.ceil((account.cooldownUntil - nowMs) / 1000))
        : 0;

    return {
      ...account,
      cooldownUntil: inCooldown ? account.cooldownUntil : null,
      health: inCooldown ? 'cooldown' : 'healthy',
      cooldownRemainingSec,
      activeLoginSessionId,
    };
  }
}
