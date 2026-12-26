import type { CliDriverId } from '../core/types.js';
import type { AccountStore, CliAccount } from './store.js';

export const DEFAULT_BASE_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000;

export const RATE_LIMIT_STDERR_REGEX =
  /\b(429|rate[ -]?limit|too many requests|quota(?: exceeded)?|usage[ -]?limit|resource_exhausted|overloaded|capacity|throttl)/i;

export const AUTH_EXPIRED_STDERR_REGEX =
  /\b(401|not logged in|unauthenticated|unauthorized|token expired|session expired|login required|authentication required|invalid credentials|please log ?in)/i;

export type CliFailureKind =
  | 'client_abort'
  | 'timeout'
  | 'rate_limit'
  | 'auth_expired'
  | 'execution_error';

export function classifyCliError(
  stderr: string,
  _exitCode: number | null,
  abortReason: 'client' | 'timeout' | null,
): CliFailureKind {
  if (abortReason === 'client') {
    return 'client_abort';
  }
  if (abortReason === 'timeout') {
    return 'timeout';
  }
  if (RATE_LIMIT_STDERR_REGEX.test(stderr)) {
    return 'rate_limit';
  }
  if (AUTH_EXPIRED_STDERR_REGEX.test(stderr)) {
    return 'auth_expired';
  }
  return 'execution_error';
}

export class AccountPoolError extends Error {
  readonly status: 404 | 429 | 503;
  readonly type: string;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(options: {
    status: 404 | 429 | 503;
    type: string;
    code: string;
    message: string;
    retryAfterSec?: number;
  }) {
    super(options.message);
    this.name = 'AccountPoolError';
    this.status = options.status;
    this.type = options.type;
    this.code = options.code;
    this.retryAfterSec = options.retryAfterSec;
  }
}

export type PoolSelection =
  | { mode: 'system-default'; accounts: [] }
  | { mode: 'pinned'; accounts: [CliAccount] }
  | { mode: 'pool'; accounts: CliAccount[] };

export interface AccountPoolOptions {
  store: AccountStore;
  now?: () => number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
}

export class AccountPool {
  private readonly store: AccountStore;
  private readonly now: () => number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly nextCursorByDriver = new Map<CliDriverId, number>();

  constructor(options: AccountPoolOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
  }

  selectCandidates(driver: CliDriverId, pinnedLabel?: string): PoolSelection {
    const nowMs = this.now();

    if (pinnedLabel !== undefined) {
      const account = this.store.getByDriverAndLabel(driver, pinnedLabel);
      if (!account) {
        throw new AccountPoolError({
          status: 404,
          type: 'not_found_error',
          code: 'account_not_found',
          message: `Account "${pinnedLabel}" not found for driver "${driver}".`,
        });
      }
      if (!account.isActive) {
        throw new AccountPoolError({
          status: 503,
          type: 'api_error',
          code: 'account_disabled',
          message: `Account "${account.label}" for driver "${driver}" is disabled.`,
        });
      }
      if (account.status !== 'authenticated') {
        throw new AccountPoolError({
          status: 503,
          type: 'api_error',
          code: 'account_not_authenticated',
          message: `Account "${account.label}" for driver "${driver}" is not authenticated (status: ${account.status}).`,
        });
      }
      if (account.cooldownUntil !== null && account.cooldownUntil > nowMs) {
        const retryAfterSec = Math.max(1, Math.ceil((account.cooldownUntil - nowMs) / 1000));
        throw new AccountPoolError({
          status: 429,
          type: 'rate_limit_error',
          code: 'account_in_cooldown',
          message: `Account "${account.label}" for driver "${driver}" is in cooldown for ${retryAfterSec}s.`,
          retryAfterSec,
        });
      }
      return { mode: 'pinned', accounts: [account] };
    }

    const allAccounts = this.store.list(driver);
    if (allAccounts.length === 0) {
      return { mode: 'system-default', accounts: [] };
    }

    const isEligible = (account: CliAccount): boolean =>
      account.isActive &&
      account.status === 'authenticated' &&
      (account.cooldownUntil === null || account.cooldownUntil <= nowMs);

    const rawCursor = this.nextCursorByDriver.get(driver) ?? 0;
    const startIdx = rawCursor % allAccounts.length;

    const orderedEligible: CliAccount[] = [];
    let firstChosenIdx = -1;

    for (let offset = 0; offset < allAccounts.length; offset += 1) {
      const idx = (startIdx + offset) % allAccounts.length;
      const candidate = allAccounts[idx];
      if (!candidate || !isEligible(candidate)) {
        continue;
      }
      if (firstChosenIdx === -1) {
        firstChosenIdx = idx;
      }
      orderedEligible.push(candidate);
    }

    if (orderedEligible.length === 0) {
      let minRemainingMs = Number.POSITIVE_INFINITY;
      for (const account of allAccounts) {
        if (
          account.isActive &&
          account.status === 'authenticated' &&
          account.cooldownUntil !== null &&
          account.cooldownUntil > nowMs
        ) {
          minRemainingMs = Math.min(minRemainingMs, account.cooldownUntil - nowMs);
        }
      }

      if (Number.isFinite(minRemainingMs)) {
        const retryAfterSec = Math.max(1, Math.ceil(minRemainingMs / 1000));
        throw new AccountPoolError({
          status: 429,
          type: 'rate_limit_error',
          code: 'all_accounts_in_cooldown',
          message: `All active authenticated accounts for driver "${driver}" are currently in cooldown.`,
          retryAfterSec,
        });
      }

      throw new AccountPoolError({
        status: 503,
        type: 'api_error',
        code: 'no_authenticated_accounts',
        message: `Driver "${driver}" has configured accounts, but none are active and authenticated.`,
      });
    }

    this.nextCursorByDriver.set(driver, (firstChosenIdx + 1) % allAccounts.length);
    return { mode: 'pool', accounts: orderedEligible };
  }

  recordSuccess(accountId: string): void {
    this.store.updateRuntimeState(accountId, {
      cooldownUntil: null,
      consecutiveErrors: 0,
      lastErrorCode: null,
      lastUsedAt: this.now(),
    });
  }

  recordRateLimit(accountId: string): { cooldownMs: number; cooldownUntil: number } {
    const account = this.store.getById(accountId);
    const nextStreak = (account?.consecutiveErrors ?? 0) + 1;
    const exponent = Math.min(nextStreak - 1, 10);
    const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** exponent);
    const cooldownUntil = this.now() + cooldownMs;

    this.store.updateRuntimeState(accountId, {
      cooldownUntil,
      consecutiveErrors: nextStreak,
      lastErrorCode: '429',
    });

    return { cooldownMs, cooldownUntil };
  }

  recordAuthExpired(accountId: string): void {
    const account = this.store.getById(accountId);
    const nextStreak = (account?.consecutiveErrors ?? 0) + 1;

    this.store.updateRuntimeState(accountId, {
      status: 'expired',
      cooldownUntil: null,
      consecutiveErrors: nextStreak,
      lastErrorCode: '401',
    });
  }
}
