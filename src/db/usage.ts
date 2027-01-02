import { type SQL, and, desc, eq, gte, lt, lte, or, sql } from 'drizzle-orm';
import { type RequestTrace, parseSafeTrace } from '../core/trace.js';
import type { AppDatabase } from './client.js';
import { usageLogs, virtualKeys } from './schema.js';
import type { UsageSource } from './usage-queue.js';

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

export type UsageStatusFilter = 'ok' | 'error';

export interface UsageLogsQueryFilters {
  page?: number;
  pageSize?: number;
  fromMs?: number;
  toMs?: number;
  virtualKeyId?: string;
  provider?: string;
  model?: string;
  status?: UsageStatusFilter;
  source?: UsageSource;
}

export interface UsageLogListItem {
  id: string;
  requestId: string;
  virtualKeyId: string;
  virtualKeyName: string | null;
  requestedModel: string;
  resolvedProvider: string;
  resolvedModel: string;
  credentialLabel: string | null;
  isStream: boolean;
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
  createdAt: number;
}

export interface UsageLogsPage {
  items: UsageLogListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface UsageLogDetail extends UsageLogListItem {
  trace: RequestTrace | null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getVirtualKeySpendSince(
  db: AppDatabase,
  virtualKeyId: string,
  sinceMs: number,
): number {
  const row = db
    .select({
      costUsd: sql<number>`COALESCE(SUM(${usageLogs.costUsd}), 0)`,
    })
    .from(usageLogs)
    .where(and(eq(usageLogs.virtualKeyId, virtualKeyId), gte(usageLogs.createdAt, sinceMs)))
    .get();
  return roundUsd(Number(row?.costUsd ?? 0));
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

export function queryUsageLogs(
  db: AppDatabase,
  filters: UsageLogsQueryFilters = {},
): UsageLogsPage {
  const page = Math.max(1, Math.floor(filters.page ?? 1));
  const rawPageSize = Math.floor(filters.pageSize ?? 50);
  const pageSize = Math.min(100, Math.max(1, rawPageSize));
  const offset = (page - 1) * pageSize;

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
  if (filters.model) {
    const modelCond = or(
      eq(usageLogs.resolvedModel, filters.model),
      eq(usageLogs.requestedModel, filters.model),
    );
    if (modelCond) {
      conditions.push(modelCond);
    }
  }
  if (filters.status === 'ok') {
    conditions.push(gte(usageLogs.statusCode, 200));
    conditions.push(lt(usageLogs.statusCode, 400));
  } else if (filters.status === 'error') {
    const errCond = or(lt(usageLogs.statusCode, 200), gte(usageLogs.statusCode, 400));
    if (errCond) {
      conditions.push(errCond);
    }
  }
  if (filters.source) {
    conditions.push(eq(usageLogs.source, filters.source));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const countRow = db
    .select({
      total: sql<number>`COALESCE(COUNT(*), 0)`,
    })
    .from(usageLogs)
    .where(whereClause)
    .get();

  const rows = db
    .select({
      id: usageLogs.id,
      requestId: usageLogs.requestId,
      virtualKeyId: usageLogs.virtualKeyId,
      virtualKeyName: virtualKeys.name,
      requestedModel: usageLogs.requestedModel,
      resolvedProvider: usageLogs.resolvedProvider,
      resolvedModel: usageLogs.resolvedModel,
      credentialLabel: usageLogs.credentialLabel,
      isStream: usageLogs.isStream,
      statusCode: usageLogs.statusCode,
      errorCode: usageLogs.errorCode,
      fallbackCount: usageLogs.fallbackCount,
      latencyMs: usageLogs.latencyMs,
      ttftMs: usageLogs.ttftMs,
      inputTokens: usageLogs.inputTokens,
      outputTokens: usageLogs.outputTokens,
      cacheReadTokens: usageLogs.cacheReadTokens,
      cacheWriteTokens: usageLogs.cacheWriteTokens,
      costUsd: usageLogs.costUsd,
      source: usageLogs.source,
      createdAt: usageLogs.createdAt,
    })
    .from(usageLogs)
    .leftJoin(virtualKeys, eq(usageLogs.virtualKeyId, virtualKeys.id))
    .where(whereClause)
    .orderBy(desc(usageLogs.createdAt), desc(usageLogs.id))
    .limit(pageSize)
    .offset(offset)
    .all();

  return {
    items: rows.map((row) => ({
      id: row.id,
      requestId: row.requestId,
      virtualKeyId: row.virtualKeyId,
      virtualKeyName: row.virtualKeyName ?? null,
      requestedModel: row.requestedModel,
      resolvedProvider: row.resolvedProvider,
      resolvedModel: row.resolvedModel,
      credentialLabel: row.credentialLabel,
      isStream: row.isStream === 1,
      statusCode: row.statusCode,
      errorCode: row.errorCode,
      fallbackCount: row.fallbackCount,
      latencyMs: row.latencyMs,
      ttftMs: row.ttftMs,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      costUsd: roundUsd(row.costUsd),
      source: row.source === 'playground' ? 'playground' : 'api',
      createdAt: row.createdAt,
    })),
    total: Number(countRow?.total ?? 0),
    page,
    pageSize,
  };
}

export function getUsageLogById(db: AppDatabase, id: string): UsageLogDetail | null {
  const row = db
    .select({
      id: usageLogs.id,
      requestId: usageLogs.requestId,
      virtualKeyId: usageLogs.virtualKeyId,
      virtualKeyName: virtualKeys.name,
      requestedModel: usageLogs.requestedModel,
      resolvedProvider: usageLogs.resolvedProvider,
      resolvedModel: usageLogs.resolvedModel,
      credentialLabel: usageLogs.credentialLabel,
      isStream: usageLogs.isStream,
      statusCode: usageLogs.statusCode,
      errorCode: usageLogs.errorCode,
      fallbackCount: usageLogs.fallbackCount,
      latencyMs: usageLogs.latencyMs,
      ttftMs: usageLogs.ttftMs,
      inputTokens: usageLogs.inputTokens,
      outputTokens: usageLogs.outputTokens,
      cacheReadTokens: usageLogs.cacheReadTokens,
      cacheWriteTokens: usageLogs.cacheWriteTokens,
      costUsd: usageLogs.costUsd,
      source: usageLogs.source,
      traceJson: usageLogs.traceJson,
      createdAt: usageLogs.createdAt,
    })
    .from(usageLogs)
    .leftJoin(virtualKeys, eq(usageLogs.virtualKeyId, virtualKeys.id))
    .where(eq(usageLogs.id, id))
    .get();

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    requestId: row.requestId,
    virtualKeyId: row.virtualKeyId,
    virtualKeyName: row.virtualKeyName ?? null,
    requestedModel: row.requestedModel,
    resolvedProvider: row.resolvedProvider,
    resolvedModel: row.resolvedModel,
    credentialLabel: row.credentialLabel,
    isStream: row.isStream === 1,
    statusCode: row.statusCode,
    errorCode: row.errorCode,
    fallbackCount: row.fallbackCount,
    latencyMs: row.latencyMs,
    ttftMs: row.ttftMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    costUsd: roundUsd(row.costUsd),
    source: row.source === 'playground' ? 'playground' : 'api',
    trace: parseSafeTrace(row.traceJson),
    createdAt: row.createdAt,
  };
}
