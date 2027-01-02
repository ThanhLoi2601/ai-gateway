import { AlertCircle, ChevronLeft, ChevronRight, RefreshCw, ScrollText, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '../components/Badge';
import { EmptyState } from '../components/EmptyState';
import { LogDetailDrawer } from '../components/logs/LogDetailDrawer';
import { LogRetentionBar } from '../components/logs/LogRetentionBar';
import { ApiError, getUsageLogs, listProviders, listVirtualKeys } from '../lib/api';
import {
  formatCompactNumber,
  formatDateTime,
  formatMs,
  formatNumber,
  formatUsd,
} from '../lib/format';
import type { ProviderItem, UsageLogItem, UsageSource, VirtualKeySummary } from '../lib/types';

type TimeRange = '24h' | '7d' | '30d' | 'all';

const RANGE_MS: Record<Exclude<TimeRange, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

export function LogsPage() {
  const [range, setRange] = useState<TimeRange>('7d');
  const [virtualKeyId, setVirtualKeyId] = useState('');
  const [provider, setProvider] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [modelQuery, setModelQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'ok' | 'error'>('');
  const [sourceFilter, setSourceFilter] = useState<'' | UsageSource>('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const [items, setItems] = useState<UsageLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [virtualKeys, setVirtualKeys] = useState<VirtualKeySummary[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null);

  const requestSeqRef = useRef(0);

  // Debounce model text input cleanly
  useEffect(() => {
    const id = window.setTimeout(() => {
      setModelQuery(modelInput.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(id);
  }, [modelInput]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([listVirtualKeys(controller.signal), listProviders(controller.signal)])
      .then(([keysRes, provsRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        setVirtualKeys(keysRes);
        setProviders(provsRes);
      })
      .catch(() => {
        // Filter metadata load failure is non-blocking for the logs table.
      });
    return () => controller.abort();
  }, []);

  const loadLogs = useCallback(
    async (signal?: AbortSignal) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMessage(null);
      const from = range === 'all' ? undefined : Date.now() - RANGE_MS[range];

      try {
        const res = await getUsageLogs(
          {
            page,
            pageSize,
            from,
            virtualKeyId: virtualKeyId || undefined,
            provider: provider || undefined,
            model: modelQuery || undefined,
            status: statusFilter || undefined,
            source: sourceFilter || undefined,
          },
          signal,
        );
        if (signal?.aborted || seq !== requestSeqRef.current) {
          return;
        }
        setItems(res.items);
        setTotal(res.total);
      } catch (error) {
        if (signal?.aborted || seq !== requestSeqRef.current) {
          return;
        }
        setErrorMessage(error instanceof ApiError ? error.message : 'Failed to load request logs.');
      } finally {
        if (!signal?.aborted && seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [range, virtualKeyId, provider, modelQuery, statusFilter, sourceFilter, page, pageSize],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadLogs(controller.signal);
    return () => controller.abort();
  }, [loadLogs]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const startRow = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endRow = Math.min(total, page * pageSize);

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">Request logs</h1>
          <p className="mt-1 text-sm text-[#4b5563]">
            Metadata-only audit log of gateway traffic. Prompts, completions, and API keys are never
            stored.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadLogs()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 self-start rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50 sm:self-auto"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Log Retention Bar */}
      <LogRetentionBar onPruned={() => void loadLogs()} />

      {/* Filters */}
      <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-[#e2e6ee] bg-white p-3">
        <select
          aria-label="Time range"
          value={range}
          onChange={(event) => {
            setRange(event.target.value as TimeRange);
            setPage(1);
          }}
          className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
        >
          <option value="24h">Last 24h</option>
          <option value="7d">Last 7d</option>
          <option value="30d">Last 30d</option>
          <option value="all">All time</option>
        </select>

        <select
          aria-label="Virtual key"
          value={virtualKeyId}
          onChange={(event) => {
            setVirtualKeyId(event.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
        >
          <option value="">All virtual keys</option>
          {virtualKeys.map((key) => (
            <option key={key.id} value={key.id}>
              {key.name}
            </option>
          ))}
          <option value="__admin_playground__">Admin Playground</option>
        </select>

        <select
          aria-label="Provider"
          value={provider}
          onChange={(event) => {
            setProvider(event.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
        >
          <option value="">All providers</option>
          {providers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.displayName} ({item.id})
            </option>
          ))}
        </select>

        <div className="relative min-w-[180px] flex-1 sm:max-w-[240px]">
          <input
            type="text"
            aria-label="Filter by model"
            value={modelInput}
            onChange={(event) => setModelInput(event.target.value)}
            placeholder="Exact model or alias"
            className="font-mono-code w-full rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 pr-7 text-xs text-[#111827] placeholder:font-sans placeholder:text-[#6b7280]"
          />
          {modelInput ? (
            <button
              type="button"
              onClick={() => {
                setModelInput('');
                setModelQuery('');
                setPage(1);
              }}
              aria-label="Clear model filter"
              className="absolute inset-y-0 right-1.5 flex items-center text-[#6b7280] hover:text-[#111827]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        <select
          aria-label="Status"
          value={statusFilter}
          onChange={(event) => {
            setStatusFilter(event.target.value as '' | 'ok' | 'error');
            setPage(1);
          }}
          className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
        >
          <option value="">All statuses</option>
          <option value="ok">OK (2xx/3xx)</option>
          <option value="error">Error (4xx/5xx)</option>
        </select>

        <select
          aria-label="Source"
          value={sourceFilter}
          onChange={(event) => {
            setSourceFilter(event.target.value as '' | UsageSource);
            setPage(1);
          }}
          className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
        >
          <option value="">All sources</option>
          <option value="api">API</option>
          <option value="playground">Playground</option>
        </select>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="mt-5 flex items-center gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#b91c1c]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      <div className="mt-5">
        {loading && items.length === 0 ? (
          <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
            Loading logs...
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title="No matching request logs"
            description="Adjust your filters or expand the time range to inspect earlier gateway requests."
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-[#e2e6ee] bg-white">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px] text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                    <th className="px-4 py-3">Time</th>
                    <th className="px-4 py-3">Virtual key</th>
                    <th className="px-4 py-3">Model route</th>
                    <th className="px-4 py-3 text-center">Fallback</th>
                    <th className="px-4 py-3 text-right">Tokens (in / out / cache)</th>
                    <th className="px-4 py-3 text-right">TTFT / Latency</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e2e6ee]">
                  {items.map((log) => {
                    const isOk = log.statusCode >= 200 && log.statusCode < 400;
                    const cacheTotal = log.cacheReadTokens + log.cacheWriteTokens;
                    const isSelected = selectedLogId === log.id;
                    return (
                      <tr
                        key={log.id}
                        tabIndex={0}
                        onClick={() => setSelectedLogId(log.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedLogId(log.id);
                          }
                        }}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-[#eff6ff]' : 'hover:bg-[#f7f8fa]'
                        }`}
                      >
                        <td className="tabular-nums-strict whitespace-nowrap px-4 py-3 text-xs text-[#4b5563]">
                          <div>{formatDateTime(log.createdAt)}</div>
                          <div className="font-mono-code text-[11px] text-[#6b7280]">
                            {log.requestId.slice(0, 8)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="font-medium text-[#111827]">
                            {log.virtualKeyName ?? log.virtualKeyId}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <Badge variant={log.source === 'playground' ? 'info' : 'neutral'}>
                              {log.source === 'playground' ? 'Playground' : 'API'}
                            </Badge>
                            {log.isStream ? (
                              <span className="text-[11px] text-[#6b7280]">SSE</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="font-mono-code text-[#4b5563]">
                            req: <span className="text-[#111827]">{log.requestedModel}</span>
                          </div>
                          <div className="font-mono-code mt-0.5 text-[11px] text-[#6b7280]">
                            res: {log.resolvedProvider}/{log.resolvedModel}
                          </div>
                        </td>
                        <td className="tabular-nums-strict px-4 py-3 text-center text-xs">
                          {log.fallbackCount > 0 ? (
                            <Badge variant="warning">{log.fallbackCount}</Badge>
                          ) : (
                            <span className="text-[#6b7280]">0</span>
                          )}
                        </td>
                        <td className="tabular-nums-strict whitespace-nowrap px-4 py-3 text-right text-xs text-[#111827]">
                          <div>
                            {formatCompactNumber(log.inputTokens)} /{' '}
                            {formatCompactNumber(log.outputTokens)}
                          </div>
                          {cacheTotal > 0 ? (
                            <div className="text-[11px] text-[#6b7280]">
                              cache r:{formatCompactNumber(log.cacheReadTokens)} w:
                              {formatCompactNumber(log.cacheWriteTokens)}
                            </div>
                          ) : null}
                        </td>
                        <td className="tabular-nums-strict whitespace-nowrap px-4 py-3 text-right text-xs text-[#4b5563]">
                          <div>{formatMs(log.latencyMs)}</div>
                          <div className="text-[11px] text-[#6b7280]">
                            TTFT {formatMs(log.ttftMs)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <Badge variant={isOk ? 'success' : 'danger'}>{log.statusCode}</Badge>
                          {log.errorCode ? (
                            <div className="font-mono-code mt-0.5 max-w-[140px] truncate text-[11px] text-[#b91c1c]">
                              {log.errorCode}
                            </div>
                          ) : null}
                        </td>
                        <td className="tabular-nums-strict whitespace-nowrap px-4 py-3 text-right text-xs font-medium text-[#111827]">
                          {formatUsd(log.costUsd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-col gap-3 border-t border-[#e2e6ee] bg-[#f7f8fa] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3 text-xs text-[#4b5563]">
                <span className="tabular-nums-strict">
                  Showing {formatNumber(startRow)}–{formatNumber(endRow)} of {formatNumber(total)}
                </span>
                <select
                  aria-label="Rows per page"
                  value={pageSize}
                  onChange={(event) => {
                    setPageSize(Number(event.target.value));
                    setPage(1);
                  }}
                  className="rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-xs text-[#111827]"
                >
                  <option value={25}>25 / page</option>
                  <option value={50}>50 / page</option>
                  <option value={100}>100 / page</option>
                </select>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((prev) => Math.max(1, prev - 1))}
                  className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Prev
                </button>
                <span className="tabular-nums-strict text-xs text-[#4b5563]">
                  Page {page} of {totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages || loading}
                  onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
                  className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-40"
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <LogDetailDrawer logId={selectedLogId} onClose={() => setSelectedLogId(null)} />
    </div>
  );
}
