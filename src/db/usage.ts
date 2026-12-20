import { type SQL, and, eq, gte, lte, sql } from 'drizzle-orm';
import type { AppDatabase } from './client.js';
import { usageLogs, virtualKeys } from './schema.js';

export interface UsageQueryFilters {
  fromMs?: number;
  toMs?: number;
  virtualKeyId?: string;
  provider?: string;
}

export interface UsageTotalsSummary {
  requests: number;
  successRequests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgLatencyMs: number;
  avgTtftMs: number | null;
}

export interface UsageByModelSummary {
  provider: string;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  avgLatencyMs: number;
}

export interface UsageByVirtualKeySummary {
  virtualKeyId: string;
  virtualKeyName: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  avgLatencyMs: number;
}

export interface UsageSummaryReport {
  totals: UsageTotalsSummary;
  byModel: UsageByModelSummary[];
  byVirtualKey: UsageByVirtualKeySummary[];
}

function roundUsd(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function queryUsageSummary(
  db: AppDatabase,
  filters: UsageQueryFilters = {},
): UsageSummaryReport {
  const conditions: SQL[] = [];

  if (filters.fromMs !== undefined) {
    conditions.push(gte(usageLogs.createdAt, filters.fromMs));
  }
  if (filters.toMs !== undefined) {
    conditions.push(lte(usageLogs.createdAt, filters.toMs));
  }
  if (filters.virtualKeyId) {
    conditions.push(eq(usageLogs.virtualKeyId, filters.virtualKeyId));
  }
  if (filters.provider) {
    conditions.push(eq(usageLogs.resolvedProvider, filters.provider));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const totalsRow = db
    .select({
      requests: sql<number>`COALESCE(COUNT(*), 0)`,
      successRequests: sql<number>`COALESCE(SUM(CASE WHEN ${usageLogs.statusCode} >= 200 AND ${usageLogs.statusCode} < 400 THEN 1 ELSE 0 END), 0)`,
      errorRequests: sql<number>`COALESCE(SUM(CASE WHEN ${usageLogs.statusCode} < 200 OR ${usageLogs.statusCode} >= 400 THEN 1 ELSE 0 END), 0)`,
      inputTokens: sql<number>`COALESCE(SUM(${usageLogs.inputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${usageLogs.outputTokens}), 0)`,
      cacheReadTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheReadTokens}), 0)`,
      cacheWriteTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheWriteTokens}), 0)`,
      costUsd: sql<number>`COALESCE(SUM(${usageLogs.costUsd}), 0)`,
      avgLatencyMs: sql<number>`COALESCE(AVG(${usageLogs.latencyMs}), 0)`,
      avgTtftMs: sql<number | null>`AVG(${usageLogs.ttftMs})`,
    })
    .from(usageLogs)
    .where(whereClause)
    .get();

  const inputTokens = Number(totalsRow?.inputTokens ?? 0);
  const outputTokens = Number(totalsRow?.outputTokens ?? 0);
  const cacheReadTokens = Number(totalsRow?.cacheReadTokens ?? 0);
  const cacheWriteTokens = Number(totalsRow?.cacheWriteTokens ?? 0);

  const totals: UsageTotalsSummary = {
    requests: Number(totalsRow?.requests ?? 0),
    successRequests: Number(totalsRow?.successRequests ?? 0),
    errorRequests: Number(totalsRow?.errorRequests ?? 0),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: roundUsd(Number(totalsRow?.costUsd ?? 0)),
    avgLatencyMs: roundMs(Number(totalsRow?.avgLatencyMs ?? 0)),
    avgTtftMs:
      totalsRow?.avgTtftMs !== null && totalsRow?.avgTtftMs !== undefined
        ? roundMs(Number(totalsRow.avgTtftMs))
        : null,
  };

  const modelRows = db
    .select({
      provider: usageLogs.resolvedProvider,
      model: usageLogs.resolvedModel,
      requests: sql<number>`COUNT(*)`,
      inputTokens: sql<number>`COALESCE(SUM(${usageLogs.inputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${usageLogs.outputTokens}), 0)`,
      cacheReadTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheReadTokens}), 0)`,
      cacheWriteTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheWriteTokens}), 0)`,
      costUsd: sql<number>`COALESCE(SUM(${usageLogs.costUsd}), 0)`,
      avgLatencyMs: sql<number>`COALESCE(AVG(${usageLogs.latencyMs}), 0)`,
    })
    .from(usageLogs)
    .where(whereClause)
    .groupBy(usageLogs.resolvedProvider, usageLogs.resolvedModel)
    .orderBy(sql`COALESCE(SUM(${usageLogs.costUsd}), 0) DESC`, sql`COUNT(*) DESC`)
    .all();

  const byModel: UsageByModelSummary[] = modelRows.map((row) => ({
    provider: row.provider,
    model: row.model,
    requests: Number(row.requests),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    cacheReadTokens: Number(row.cacheReadTokens),
    cacheWriteTokens: Number(row.cacheWriteTokens),
    costUsd: roundUsd(Number(row.costUsd)),
    avgLatencyMs: roundMs(Number(row.avgLatencyMs)),
  }));

  const vkeyRows = db
    .select({
      virtualKeyId: usageLogs.virtualKeyId,
      virtualKeyName: virtualKeys.name,
      requests: sql<number>`COUNT(*)`,
      inputTokens: sql<number>`COALESCE(SUM(${usageLogs.inputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${usageLogs.outputTokens}), 0)`,
      cacheReadTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheReadTokens}), 0)`,
      cacheWriteTokens: sql<number>`COALESCE(SUM(${usageLogs.cacheWriteTokens}), 0)`,
      costUsd: sql<number>`COALESCE(SUM(${usageLogs.costUsd}), 0)`,
      avgLatencyMs: sql<number>`COALESCE(AVG(${usageLogs.latencyMs}), 0)`,
    })
    .from(usageLogs)
    .leftJoin(virtualKeys, eq(usageLogs.virtualKeyId, virtualKeys.id))
    .where(whereClause)
    .groupBy(usageLogs.virtualKeyId, virtualKeys.name)
    .orderBy(sql`COALESCE(SUM(${usageLogs.costUsd}), 0) DESC`, sql`COUNT(*) DESC`)
    .all();

  const byVirtualKey: UsageByVirtualKeySummary[] = vkeyRows.map((row) => ({
    virtualKeyId: row.virtualKeyId,
    virtualKeyName: row.virtualKeyName ?? null,
    requests: Number(row.requests),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    cacheReadTokens: Number(row.cacheReadTokens),
    cacheWriteTokens: Number(row.cacheWriteTokens),
    costUsd: roundUsd(Number(row.costUsd)),
    avgLatencyMs: roundMs(Number(row.avgLatencyMs)),
  }));

  return {
    totals,
    byModel,
    byVirtualKey,
  };
}
