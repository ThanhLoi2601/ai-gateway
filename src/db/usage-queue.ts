import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import type { Logger } from '../security/redaction.js';
import type { AppDatabase } from './client.js';
import { usageLogs, virtualKeys } from './schema.js';

export const DEFAULT_USAGE_BATCH_SIZE = 50;
export const DEFAULT_USAGE_FLUSH_INTERVAL_MS = 500;
export const DEFAULT_USAGE_MAX_QUEUE_SIZE = 10000;

export type UsageSource = 'api' | 'playground';

export interface UsageRecordInput {
  requestId: string;
  virtualKeyId: string;
  requestedModel: string;
  resolvedProvider: string;
  resolvedModel: string;
  credentialLabel?: string | null;
  isStream: boolean;
  statusCode: number;
  errorCode?: string | null;
  fallbackCount?: number;
  latencyMs: number;
  ttftMs?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  source?: UsageSource;
  traceJson?: string | null;
  createdAt?: number;
}

export interface UsageEnqueueEvent {
  virtualKeyId: string;
  costUsd: number;
  createdAt: number;
}

export interface UsageQueueOptions {
  db: AppDatabase;
  sqlite: Database.Database;
  logger?: Logger;
  batchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  onEnqueue?: (event: UsageEnqueueEvent) => void;
}

interface NormalizedUsageRecord {
  id: string;
  requestId: string;
  virtualKeyId: string;
  requestedModel: string;
  resolvedProvider: string;
  resolvedModel: string;
  credentialLabel: string | null;
  isStream: number;
  statusCode: number;
  errorCode: string | null;
  fallbackCount: number;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  source: UsageSource;
  traceJson: string | null;
  createdAt: number;
}

export class UsageQueue {
  private readonly db: AppDatabase;
  private readonly sqlite: Database.Database;
  private readonly logger?: Logger;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly enqueueListeners: Array<(event: UsageEnqueueEvent) => void> = [];
  private pending: NormalizedUsageRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private microtaskScheduled = false;

  constructor(options: UsageQueueOptions) {
    this.db = options.db;
    this.sqlite = options.sqlite;
    this.logger = options.logger;
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_USAGE_BATCH_SIZE);
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_USAGE_FLUSH_INTERVAL_MS);
    this.maxQueueSize = Math.max(
      this.batchSize,
      options.maxQueueSize ?? DEFAULT_USAGE_MAX_QUEUE_SIZE,
    );
    if (options.onEnqueue) {
      this.enqueueListeners.push(options.onEnqueue);
    }
  }

  addEnqueueListener(listener: (event: UsageEnqueueEvent) => void): void {
    this.enqueueListeners.push(listener);
  }

  enqueue(record: UsageRecordInput): void {
    try {
      const normalized: NormalizedUsageRecord = {
        id: randomUUID(),
        requestId: record.requestId,
        virtualKeyId: record.virtualKeyId,
        requestedModel: record.requestedModel,
        resolvedProvider: record.resolvedProvider,
        resolvedModel: record.resolvedModel,
        credentialLabel: record.credentialLabel ?? null,
        isStream: record.isStream ? 1 : 0,
        statusCode: record.statusCode,
        errorCode: record.errorCode ?? null,
        fallbackCount: record.fallbackCount ?? 0,
        latencyMs: Math.max(0, Math.round(record.latencyMs)),
        ttftMs:
          record.ttftMs !== undefined && record.ttftMs !== null
            ? Math.max(0, Math.round(record.ttftMs))
            : null,
        inputTokens: Math.max(0, Math.round(record.inputTokens ?? 0)),
        outputTokens: Math.max(0, Math.round(record.outputTokens ?? 0)),
        cacheReadTokens: Math.max(0, Math.round(record.cacheReadTokens ?? 0)),
        cacheWriteTokens: Math.max(0, Math.round(record.cacheWriteTokens ?? 0)),
        costUsd: Math.max(0, record.costUsd ?? 0),
        source: record.source ?? 'api',
        traceJson: record.traceJson ?? null,
        createdAt: record.createdAt ?? Date.now(),
      };

      if (normalized.costUsd > 0 && this.enqueueListeners.length > 0) {
        const event: UsageEnqueueEvent = {
          virtualKeyId: normalized.virtualKeyId,
          costUsd: normalized.costUsd,
          createdAt: normalized.createdAt,
        };
        for (const listener of this.enqueueListeners) {
          try {
            listener(event);
          } catch (listenerError) {
            this.logger?.warn('usage_queue_enqueue_listener_failed', { error: listenerError });
          }
        }
      }

      if (this.pending.length >= this.maxQueueSize) {
        this.pending.shift();
        this.logger?.warn('usage_queue_overflow_dropped_oldest', {
          maxQueueSize: this.maxQueueSize,
        });
      }

      this.pending.push(normalized);

      if (this.pending.length >= this.batchSize) {
        this.clearTimer();
        if (!this.microtaskScheduled) {
          this.microtaskScheduled = true;
          queueMicrotask(() => {
            this.microtaskScheduled = false;
            this.flushNow();
          });
        }
        return;
      }

      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.flushNow();
        }, this.flushIntervalMs);
        this.timer.unref();
      }
    } catch (error) {
      this.logger?.error('usage_queue_enqueue_failed', { error });
    }
  }

  flushNow(): void {
    this.clearTimer();

    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.batchSize);
      if (batch.length === 0) {
        continue;
      }
      this.flushBatch(batch);
    }
  }

  stop(): void {
    this.clearTimer();
    this.flushNow();
  }

  getPendingCount(): number {
    return this.pending.length;
  }

  getPendingCostForVirtualKey(virtualKeyId: string, sinceMs: number): number {
    let total = 0;
    for (const item of this.pending) {
      if (item.virtualKeyId === virtualKeyId && item.createdAt >= sinceMs) {
        total += item.costUsd;
      }
    }
    return total;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private flushBatch(batch: NormalizedUsageRecord[]): void {
    try {
      const lastUsedByKey = new Map<string, number>();
      for (const item of batch) {
        const current = lastUsedByKey.get(item.virtualKeyId);
        if (current === undefined || item.createdAt > current) {
          lastUsedByKey.set(item.virtualKeyId, item.createdAt);
        }
      }

      const writeTransaction = this.sqlite.transaction((items: NormalizedUsageRecord[]) => {
        this.db.insert(usageLogs).values(items).run();

        for (const [virtualKeyId, maxCreatedAt] of lastUsedByKey.entries()) {
          this.db
            .update(virtualKeys)
            .set({
              lastUsedAt: sql`MAX(COALESCE(${virtualKeys.lastUsedAt}, 0), ${maxCreatedAt})`,
            })
            .where(eq(virtualKeys.id, virtualKeyId))
            .run();
        }
      });

      writeTransaction(batch);
    } catch (error) {
      this.logger?.error('usage_queue_flush_failed', {
        batchSize: batch.length,
        error,
      });
    }
  }
}
