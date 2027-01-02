import type { AppDatabase } from '../db/client.js';
import type { UsageQueue } from '../db/usage-queue.js';
import { getVirtualKeySpendSince } from '../db/usage.js';

export function getUtcDayKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getUtcMonthKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function getUtcDayStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0);
}

export function getUtcNextDayStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0);
}

export function getUtcMonthStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0);
}

export function getUtcNextMonthStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 1e10) / 1e10;
}

interface KeySpendEntry {
  dayKey: string;
  spentTodayUsd: number;
  monthKey: string;
  spentMonthUsd: number;
}

export interface BudgetGuardOptions {
  db: AppDatabase;
  usageQueue?: UsageQueue;
  now?: () => number;
}

export interface VirtualKeySpendSnapshot {
  spentTodayUsd: number;
  spentMonthUsd: number;
}

export interface VirtualKeyBudgetLimits {
  maxUsdPerDay: number | null;
  maxUsdPerMonth: number | null;
}

export type BudgetCheckResult =
  | {
      allowed: true;
      spentTodayUsd: number;
      spentMonthUsd: number;
    }
  | {
      allowed: false;
      period: 'daily' | 'monthly';
      spentUsd: number;
      limitUsd: number;
      retryAfterSec: number;
    };

export class BudgetGuard {
  private readonly db: AppDatabase;
  private usageQueue?: UsageQueue;
  private readonly now: () => number;
  private readonly cache = new Map<string, KeySpendEntry>();

  constructor(options: BudgetGuardOptions) {
    this.db = options.db;
    this.usageQueue = options.usageQueue;
    this.now = options.now ?? (() => Date.now());
  }

  attachUsageQueue(usageQueue: UsageQueue): void {
    this.usageQueue = usageQueue;
  }

  getSpend(virtualKeyId: string): VirtualKeySpendSnapshot {
    const nowMs = this.now();
    const dayKey = getUtcDayKey(nowMs);
    const monthKey = getUtcMonthKey(nowMs);
    const existing = this.cache.get(virtualKeyId);

    if (existing && existing.dayKey === dayKey && existing.monthKey === monthKey) {
      return {
        spentTodayUsd: roundUsd(existing.spentTodayUsd),
        spentMonthUsd: roundUsd(existing.spentMonthUsd),
      };
    }

    const dayStartMs = getUtcDayStartMs(nowMs);
    const monthStartMs = getUtcMonthStartMs(nowMs);

    const spentTodayUsd =
      existing && existing.dayKey === dayKey
        ? existing.spentTodayUsd
        : roundUsd(
            getVirtualKeySpendSince(this.db, virtualKeyId, dayStartMs) +
              (this.usageQueue?.getPendingCostForVirtualKey(virtualKeyId, dayStartMs) ?? 0),
          );

    const spentMonthUsd =
      existing && existing.monthKey === monthKey
        ? existing.spentMonthUsd
        : roundUsd(
            getVirtualKeySpendSince(this.db, virtualKeyId, monthStartMs) +
              (this.usageQueue?.getPendingCostForVirtualKey(virtualKeyId, monthStartMs) ?? 0),
          );

    this.cache.set(virtualKeyId, {
      dayKey,
      spentTodayUsd,
      monthKey,
      spentMonthUsd,
    });

    return { spentTodayUsd, spentMonthUsd };
  }

  recordSpend(virtualKeyId: string, costUsd: number, createdAtMs: number): void {
    if (!Number.isFinite(costUsd) || costUsd <= 0) {
      return;
    }
    const existing = this.cache.get(virtualKeyId);
    if (!existing) {
      // Not cached yet; the next getSpend() will query SQLite + pending queue accurately.
      return;
    }
    const recordDayKey = getUtcDayKey(createdAtMs);
    const recordMonthKey = getUtcMonthKey(createdAtMs);
    if (recordDayKey === existing.dayKey) {
      existing.spentTodayUsd = roundUsd(existing.spentTodayUsd + costUsd);
    }
    if (recordMonthKey === existing.monthKey) {
      existing.spentMonthUsd = roundUsd(existing.spentMonthUsd + costUsd);
    }
  }

  checkBudget(virtualKeyId: string, limits: VirtualKeyBudgetLimits): BudgetCheckResult {
    if (limits.maxUsdPerDay === null && limits.maxUsdPerMonth === null) {
      return { allowed: true, spentTodayUsd: 0, spentMonthUsd: 0 };
    }

    const nowMs = this.now();
    const { spentTodayUsd, spentMonthUsd } = this.getSpend(virtualKeyId);

    if (limits.maxUsdPerDay !== null && spentTodayUsd >= limits.maxUsdPerDay) {
      const nextDayMs = getUtcNextDayStartMs(nowMs);
      const retryAfterSec = Math.max(1, Math.ceil((nextDayMs - nowMs) / 1000));
      return {
        allowed: false,
        period: 'daily',
        spentUsd: spentTodayUsd,
        limitUsd: limits.maxUsdPerDay,
        retryAfterSec,
      };
    }

    if (limits.maxUsdPerMonth !== null && spentMonthUsd >= limits.maxUsdPerMonth) {
      const nextMonthMs = getUtcNextMonthStartMs(nowMs);
      const retryAfterSec = Math.max(1, Math.ceil((nextMonthMs - nowMs) / 1000));
      return {
        allowed: false,
        period: 'monthly',
        spentUsd: spentMonthUsd,
        limitUsd: limits.maxUsdPerMonth,
        retryAfterSec,
      };
    }

    return { allowed: true, spentTodayUsd, spentMonthUsd };
  }

  invalidateKey(virtualKeyId: string): void {
    this.cache.delete(virtualKeyId);
  }

  invalidateAll(): void {
    this.cache.clear();
  }
}

export function formatBudgetExceededMessage(
  period: 'daily' | 'monthly',
  spentUsd: number,
  limitUsd: number,
): string {
  return `Virtual key ${period} USD budget exceeded ($${spentUsd.toFixed(4)} / $${limitUsd.toFixed(2)} UTC).`;
}
