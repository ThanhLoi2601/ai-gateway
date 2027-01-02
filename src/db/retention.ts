import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { Logger } from '../security/redaction.js';
import type { AppDatabase } from './client.js';
import { gatewaySettings } from './schema.js';

export const RETENTION_SETTING_KEY = 'logs.retentionDays';
export const DEFAULT_LOG_RETENTION_DAYS = 30;
export const MAX_LOG_RETENTION_DAYS = 3650;
export const PRUNE_BATCH_SIZE = 1000;
export const PRUNE_BATCH_PAUSE_MS = 20;
export const INITIAL_PRUNE_DELAY_MS = 60_000;
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

export type RetentionConfigSource = 'db' | 'env' | 'yaml' | 'default';

export interface LogRetentionStatus {
  retentionDays: number;
  source: RetentionConfigSource;
  lastPrunedAt: number | null;
  lastDeletedCount: number | null;
}

export interface PruneLogsOptions {
  retentionDays?: number;
  dryRun?: boolean;
}

export interface PruneLogsResult {
  deletedCount: number;
  cutoffIso: string | null;
  durationMs: number;
  dryRun: boolean;
}

export class PruneInProgressError extends Error {
  constructor() {
    super('Log prune is already in progress');
    this.name = 'PruneInProgressError';
  }
}

export interface LogRetentionServiceOptions {
  db: AppDatabase;
  sqlite: Database.Database;
  envRetentionDays?: number;
  yamlRetentionDays?: number;
  logger?: Logger;
  now?: () => number;
  batchSize?: number;
  batchPauseMs?: number;
  initialDelayMs?: number;
  intervalMs?: number;
  onPruned?: (cutoffMs: number, deletedCount: number) => void;
}

function isValidRetentionDays(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_LOG_RETENTION_DAYS
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export class LogRetentionService {
  private readonly db: AppDatabase;
  private readonly sqlite: Database.Database;
  private readonly envRetentionDays?: number;
  private readonly yamlRetentionDays?: number;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly batchPauseMs: number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly onPruned?: (cutoffMs: number, deletedCount: number) => void;

  private isPruning = false;
  private lastPrunedAt: number | null = null;
  private lastDeletedCount: number | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;

  constructor(options: LogRetentionServiceOptions) {
    this.db = options.db;
    this.sqlite = options.sqlite;
    this.envRetentionDays = options.envRetentionDays;
    this.yamlRetentionDays = options.yamlRetentionDays;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.batchSize = Math.max(1, options.batchSize ?? PRUNE_BATCH_SIZE);
    this.batchPauseMs = Math.max(0, options.batchPauseMs ?? PRUNE_BATCH_PAUSE_MS);
    this.initialDelayMs = Math.max(1, options.initialDelayMs ?? INITIAL_PRUNE_DELAY_MS);
    this.intervalMs = Math.max(1000, options.intervalMs ?? PRUNE_INTERVAL_MS);
    this.onPruned = options.onPruned;
  }

  getStatus(): LogRetentionStatus {
    const resolved = this.resolveRetentionDays();
    return {
      retentionDays: resolved.retentionDays,
      source: resolved.source,
      lastPrunedAt: this.lastPrunedAt,
      lastDeletedCount: this.lastDeletedCount,
    };
  }

  setRetentionDays(retentionDays: number): LogRetentionStatus {
    if (!isValidRetentionDays(retentionDays)) {
      throw new Error(`retentionDays must be an integer between 0 and ${MAX_LOG_RETENTION_DAYS}`);
    }
    const updatedAt = this.now();
    this.db
      .insert(gatewaySettings)
      .values({
        key: RETENTION_SETTING_KEY,
        valueJson: JSON.stringify(retentionDays),
        updatedAt,
      })
      .onConflictDoUpdate({
        target: gatewaySettings.key,
        set: {
          valueJson: JSON.stringify(retentionDays),
          updatedAt,
        },
      })
      .run();

    return this.getStatus();
  }

  async prune(options: PruneLogsOptions = {}): Promise<PruneLogsResult> {
    if (this.isPruning) {
      throw new PruneInProgressError();
    }

    const dryRun = options.dryRun === true;
    const effectiveDays =
      options.retentionDays !== undefined
        ? options.retentionDays
        : this.resolveRetentionDays().retentionDays;

    if (!isValidRetentionDays(effectiveDays)) {
      throw new Error(`retentionDays must be an integer between 0 and ${MAX_LOG_RETENTION_DAYS}`);
    }

    const startedAtMs = this.now();
    if (effectiveDays === 0) {
      return {
        deletedCount: 0,
        cutoffIso: null,
        durationMs: Math.max(0, this.now() - startedAtMs),
        dryRun,
      };
    }

    const cutoffMs = startedAtMs - effectiveDays * MS_PER_DAY;
    const cutoffIso = new Date(cutoffMs).toISOString();

    this.isPruning = true;
    try {
      if (dryRun) {
        const countRow = this.sqlite
          .prepare('SELECT COUNT(*) AS cnt FROM usage_logs WHERE created_at < ?')
          .get(cutoffMs) as { cnt?: unknown } | undefined;
        const deletedCount = Number(countRow?.cnt ?? 0);
        return {
          deletedCount,
          cutoffIso,
          durationMs: Math.max(0, this.now() - startedAtMs),
          dryRun: true,
        };
      }

      const deleteStmt = this.sqlite.prepare(
        `DELETE FROM usage_logs
         WHERE id IN (
           SELECT id FROM usage_logs WHERE created_at < ? ORDER BY created_at ASC LIMIT ?
         )`,
      );

      let totalDeleted = 0;
      while (true) {
        const result = deleteStmt.run(cutoffMs, this.batchSize);
        const batchDeleted = Number(result.changes ?? 0);
        totalDeleted += batchDeleted;
        if (batchDeleted < this.batchSize) {
          break;
        }
        await sleep(this.batchPauseMs);
      }

      if (totalDeleted > 0) {
        this.sqlite.pragma('wal_checkpoint(PASSIVE)');
      }

      const finishedAtMs = this.now();
      this.lastPrunedAt = finishedAtMs;
      this.lastDeletedCount = totalDeleted;

      if (totalDeleted > 0) {
        this.onPruned?.(cutoffMs, totalDeleted);
      }

      return {
        deletedCount: totalDeleted,
        cutoffIso,
        durationMs: Math.max(0, finishedAtMs - startedAtMs),
        dryRun: false,
      };
    } finally {
      this.isPruning = false;
    }
  }

  startScheduler(): void {
    this.stop();

    const runScheduled = (): void => {
      const { retentionDays } = this.resolveRetentionDays();
      if (retentionDays <= 0 || this.isPruning) {
        return;
      }
      void this.prune({ retentionDays, dryRun: false }).catch((error) => {
        if (error instanceof PruneInProgressError) {
          return;
        }
        this.logger?.warn('log_retention_scheduled_prune_failed', { error });
      });
    };

    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      runScheduled();
      this.intervalTimer = setInterval(runScheduled, this.intervalMs);
      this.intervalTimer.unref();
    }, this.initialDelayMs);
    this.initialTimer.unref();
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private resolveRetentionDays(): { retentionDays: number; source: RetentionConfigSource } {
    const dbRow = this.db
      .select()
      .from(gatewaySettings)
      .where(eq(gatewaySettings.key, RETENTION_SETTING_KEY))
      .get();

    if (dbRow) {
      try {
        const parsed: unknown = JSON.parse(dbRow.valueJson);
        if (isValidRetentionDays(parsed)) {
          return { retentionDays: parsed, source: 'db' };
        }
      } catch {
        // Ignore corrupted setting row and fall through to next priority level.
      }
    }

    if (isValidRetentionDays(this.envRetentionDays)) {
      return { retentionDays: this.envRetentionDays, source: 'env' };
    }

    if (isValidRetentionDays(this.yamlRetentionDays)) {
      return { retentionDays: this.yamlRetentionDays, source: 'yaml' };
    }

    return { retentionDays: DEFAULT_LOG_RETENTION_DAYS, source: 'default' };
  }
}
