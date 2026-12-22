import { Activity, AlertCircle, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { EmptyState } from '../components/EmptyState';
import type { NavRoute } from '../components/Shell';
import {
  ApiError,
  getUsageLogs,
  getUsageSummary,
  listProviders,
  listVirtualKeys,
} from '../lib/api';
import {
  formatCompactNumber,
  formatMs,
  formatNumber,
  formatPercent,
  formatShortDate,
  formatShortHour,
  formatUsd,
} from '../lib/format';
import type {
  ProviderItem,
  UsageLogItem,
  UsageSummaryReport,
  VirtualKeySummary,
} from '../lib/types';

type Timeframe = '24h' | '7d' | '30d';
type TimelineMetric = 'cost' | 'tokens';
type BreakdownTab = 'model' | 'key';

const TIMEFRAME_MS: Record<Timeframe, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

const TIMEFRAME_OPTIONS: ReadonlyArray<{ id: Timeframe; label: string }> = [
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
];

interface TimelinePoint {
  label: string;
  costUsd: number;
  tokens: number;
  requests: number;
}

interface BreakdownBarPoint {
  name: string;
  fullName: string;
  costUsd: number;
  tokens: number;
  requests: number;
}

function buildTimelineSeries(logs: UsageLogItem[], timeframe: Timeframe): TimelinePoint[] {
  if (logs.length === 0) {
    return [];
  }
  const bucketMap = new Map<number, TimelinePoint>();
  const isHourly = timeframe === '24h';

  for (const log of logs) {
    const dt = new Date(log.createdAt);
    if (isHourly) {
      dt.setMinutes(0, 0, 0);
    } else {
      dt.setHours(0, 0, 0, 0);
    }
    const bucketKey = dt.getTime();
    const existing = bucketMap.get(bucketKey);
    const totalTokens = log.inputTokens + log.outputTokens + log.cacheReadTokens;
    if (existing) {
      existing.costUsd += log.costUsd;
      existing.tokens += totalTokens;
      existing.requests += 1;
    } else {
      bucketMap.set(bucketKey, {
        label: isHourly ? formatShortHour(bucketKey) : formatShortDate(bucketKey),
        costUsd: log.costUsd,
        tokens: totalTokens,
        requests: 1,
      });
    }
  }

  return Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, point]) => ({
      ...point,
      costUsd: Math.round(point.costUsd * 1e6) / 1e6,
    }));
}

function truncateAxisLabel(label: string, max = 18): string {
  if (label.length <= max) {
    return label;
  }
  return `${label.slice(0, max - 1)}…`;
}

function coerceNumeric(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
  }
  return 0;
}

export interface OverviewPageProps {
  onNavigate: (route: NavRoute) => void;
}

export function OverviewPage({ onNavigate }: OverviewPageProps) {
  const [timeframe, setTimeframe] = useState<Timeframe>('7d');
  const [virtualKeyId, setVirtualKeyId] = useState('');
  const [provider, setProvider] = useState('');
  const [timelineMetric, setTimelineMetric] = useState<TimelineMetric>('cost');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('model');

  const [report, setReport] = useState<UsageSummaryReport | null>(null);
  const [recentLogs, setRecentLogs] = useState<UsageLogItem[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [virtualKeys, setVirtualKeys] = useState<VirtualKeySummary[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fetchIdRef = useRef(0);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      const requestId = ++fetchIdRef.current;
      setLoading(true);
      setErrorMessage(null);
      const from = Date.now() - TIMEFRAME_MS[timeframe];
      const vkFilter = virtualKeyId || undefined;
      const provFilter = provider || undefined;

      try {
        const [summaryRes, logsRes, keysRes, providersRes] = await Promise.all([
          getUsageSummary({ from, virtualKeyId: vkFilter, provider: provFilter }, signal),
          getUsageLogs(
            { page: 1, pageSize: 100, from, virtualKeyId: vkFilter, provider: provFilter },
            signal,
          ),
          listVirtualKeys(signal),
          listProviders(signal),
        ]);

        if (signal?.aborted || requestId !== fetchIdRef.current) {
          return;
        }
        setReport(summaryRes);
        setRecentLogs(logsRes.items);
        setLogsTotal(logsRes.total);
        setVirtualKeys(keysRes);
        setProviders(providersRes);
      } catch (error) {
        if (signal?.aborted || requestId !== fetchIdRef.current) {
          return;
        }
        setErrorMessage(
          error instanceof ApiError ? error.message : 'Failed to load usage metrics.',
        );
      } finally {
        if (!signal?.aborted && requestId === fetchIdRef.current) {
          setLoading(false);
        }
      }
    },
    [timeframe, virtualKeyId, provider],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const timelineData = useMemo(
    () => buildTimelineSeries(recentLogs, timeframe),
    [recentLogs, timeframe],
  );

  const fallbackStats = useMemo(() => {
    if (recentLogs.length === 0) {
      return { fallbackRequests: 0, sampled: 0 };
    }
    let fallbackRequests = 0;
    for (const log of recentLogs) {
      if (log.fallbackCount > 0) {
        fallbackRequests += 1;
      }
    }
    return { fallbackRequests, sampled: recentLogs.length };
  }, [recentLogs]);

  const breakdownBars = useMemo<BreakdownBarPoint[]>(() => {
    if (!report) {
      return [];
    }
    if (breakdownTab === 'model') {
      return report.byModel.slice(0, 8).map((row) => ({
        name: truncateAxisLabel(row.model),
        fullName: `${row.provider}/${row.model}`,
        costUsd: Math.round(row.costUsd * 1e6) / 1e6,
        tokens: row.inputTokens + row.outputTokens,
        requests: row.requests,
      }));
    }
    return report.byVirtualKey.slice(0, 8).map((row) => {
      const displayName = row.virtualKeyName ?? row.virtualKeyId;
      return {
        name: truncateAxisLabel(displayName),
        fullName: displayName,
        costUsd: Math.round(row.costUsd * 1e6) / 1e6,
        tokens: row.inputTokens + row.outputTokens,
        requests: row.requests,
      };
    });
  }, [report, breakdownTab]);

  const totals = report?.totals;
  const errorRate = totals ? formatPercent(totals.errorRequests, totals.requests) : '0.0%';
  const fallbackRate = formatPercent(fallbackStats.fallbackRequests, fallbackStats.sampled);

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">Overview</h1>
          <p className="mt-1 max-w-md text-sm text-[#4b5563]">
            Traffic, token consumption, latency, and estimated spend across active routes.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 lg:flex-nowrap">
          <div className="inline-flex shrink-0 rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
            {TIMEFRAME_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTimeframe(opt.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  timeframe === opt.id
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4b5563] hover:text-[#111827]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter by virtual key"
            value={virtualKeyId}
            onChange={(event) => setVirtualKeyId(event.target.value)}
            className="max-w-[170px] rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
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
            aria-label="Filter by provider"
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
            className="max-w-[170px] rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
          >
            <option value="">All providers</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.displayName} ({item.id})
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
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

      {/* Unified 4-column KPI instrument bar */}
      <section
        aria-label="Key metrics"
        className="mt-6 grid grid-cols-1 overflow-hidden rounded-xl border border-[#e2e6ee] bg-white sm:grid-cols-2 lg:grid-cols-4"
      >
        <div className="border-b border-[#e2e6ee] p-5 sm:[&:nth-child(odd)]:border-r lg:border-b-0 lg:border-r">
          <div className="text-xs font-medium text-[#4b5563]">Total requests</div>
          <div className="tabular-nums-strict mt-2 text-2xl font-semibold tracking-tight text-[#111827]">
            {totals ? formatNumber(totals.requests) : '—'}
          </div>
          <div className="tabular-nums-strict mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6b7280]">
            <span>
              <span className="font-medium text-[#047857]">
                {totals ? formatNumber(totals.successRequests) : 0}
              </span>{' '}
              ok
            </span>
            <span>
              <span className="font-medium text-[#b91c1c]">
                {totals ? formatNumber(totals.errorRequests) : 0}
              </span>{' '}
              err ({errorRate})
            </span>
          </div>
        </div>

        <div className="border-b border-[#e2e6ee] p-5 lg:border-b-0 lg:border-r">
          <div className="text-xs font-medium text-[#4b5563]">Total tokens</div>
          <div className="tabular-nums-strict mt-2 text-2xl font-semibold tracking-tight text-[#111827]">
            {totals ? formatCompactNumber(totals.totalTokens) : '—'}
          </div>
          <div className="tabular-nums-strict mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6b7280]">
            <span>In {totals ? formatCompactNumber(totals.inputTokens) : 0}</span>
            <span>Out {totals ? formatCompactNumber(totals.outputTokens) : 0}</span>
            <span>Cache {totals ? formatCompactNumber(totals.cacheReadTokens) : 0}</span>
          </div>
        </div>

        <div className="border-b border-[#e2e6ee] p-5 sm:border-b-0 sm:[&:nth-child(odd)]:border-r lg:border-b-0 lg:border-r">
          <div className="text-xs font-medium text-[#4b5563]">Estimated cost</div>
          <div className="tabular-nums-strict mt-2 text-2xl font-semibold tracking-tight text-[#111827]">
            {totals ? formatUsd(totals.costUsd) : '—'}
          </div>
          <div className="tabular-nums-strict mt-2 text-xs text-[#6b7280]">
            {totals && totals.requests > 0
              ? `${formatUsd(totals.costUsd / totals.requests)} avg / request`
              : 'Based on provider pricing table'}
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-[#4b5563]">Avg latency and TTFT</div>
          <div className="tabular-nums-strict mt-2 text-2xl font-semibold tracking-tight text-[#111827]">
            {totals ? formatMs(totals.avgLatencyMs) : '—'}
          </div>
          <div className="tabular-nums-strict mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6b7280]">
            <span>TTFT {totals ? formatMs(totals.avgTtftMs) : '—'}</span>
            <span>
              Fallback <span className="font-medium text-[#b45309]">{fallbackRate}</span>
            </span>
          </div>
        </div>
      </section>

      {!loading && totals && totals.requests === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon={Activity}
            title="No traffic in this time range"
            description="Send a request through a virtual key or open Playground to test your active providers and aliases."
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => onNavigate('providers')}
                  className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
                >
                  Configure providers
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('playground')}
                  className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
                >
                  Open playground
                </button>
              </div>
            }
          />
        </div>
      ) : (
        <div className="mt-6 space-y-6">
          {/* Timeline chart */}
          <section className="rounded-xl border border-[#e2e6ee] bg-white p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-sm font-semibold text-[#111827]">
                  Usage over time ({timeframe === '24h' ? 'hourly' : 'daily'})
                </h2>
                <p className="mt-0.5 text-xs text-[#6b7280]">
                  {logsTotal > recentLogs.length
                    ? `Plotted from the latest ${recentLogs.length} of ${formatNumber(logsTotal)} requests in window.`
                    : `Showing ${formatNumber(recentLogs.length)} requests in the selected window.`}
                </p>
              </div>

              <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
                <button
                  type="button"
                  onClick={() => setTimelineMetric('cost')}
                  className={`rounded-md px-3 py-1 text-xs font-medium ${
                    timelineMetric === 'cost'
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#4b5563] hover:text-[#111827]'
                  }`}
                >
                  Cost (USD)
                </button>
                <button
                  type="button"
                  onClick={() => setTimelineMetric('tokens')}
                  className={`rounded-md px-3 py-1 text-xs font-medium ${
                    timelineMetric === 'tokens'
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#4b5563] hover:text-[#111827]'
                  }`}
                >
                  Tokens
                </button>
              </div>
            </div>

            <div className="mt-4 h-[260px] w-full min-w-0">
              {timelineData.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <AreaChart data={timelineData} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
                    <defs>
                      <linearGradient id="gwAreaFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#1d4ed8" stopOpacity={0.18} />
                        <stop offset="95%" stopColor="#1d4ed8" stopOpacity={0.01} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e6ee" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      axisLine={{ stroke: '#e2e6ee' }}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      axisLine={false}
                      tickLine={false}
                      width={64}
                      tickFormatter={(val: number) =>
                        timelineMetric === 'cost' ? formatUsd(val) : formatCompactNumber(val)
                      }
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#ffffff',
                        border: '1px solid #e2e6ee',
                        borderRadius: '8px',
                        fontSize: '12px',
                        color: '#111827',
                      }}
                      formatter={(value) => {
                        const num = coerceNumeric(value);
                        return timelineMetric === 'cost'
                          ? [formatUsd(num), 'Cost']
                          : [formatNumber(num), 'Tokens'];
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey={timelineMetric === 'cost' ? 'costUsd' : 'tokens'}
                      stroke="#1d4ed8"
                      strokeWidth={2}
                      fill="url(#gwAreaFill)"
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-[#6b7280]">
                  {loading ? 'Loading chart...' : 'No time-series points available.'}
                </div>
              )}
            </div>
          </section>

          {/* Breakdown section */}
          <section className="rounded-xl border border-[#e2e6ee] bg-white p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-sm font-semibold text-[#111827]">Spend and token breakdown</h2>
              <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
                <button
                  type="button"
                  onClick={() => setBreakdownTab('model')}
                  className={`rounded-md px-3 py-1 text-xs font-medium ${
                    breakdownTab === 'model'
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#4b5563] hover:text-[#111827]'
                  }`}
                >
                  By model
                </button>
                <button
                  type="button"
                  onClick={() => setBreakdownTab('key')}
                  className={`rounded-md px-3 py-1 text-xs font-medium ${
                    breakdownTab === 'key'
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#4b5563] hover:text-[#111827]'
                  }`}
                >
                  By virtual key
                </button>
              </div>
            </div>

            <div className="mt-4 h-[260px] w-full min-w-0">
              {breakdownBars.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <BarChart data={breakdownBars} margin={{ top: 8, right: 12, left: 4, bottom: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e6ee" vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      axisLine={{ stroke: '#e2e6ee' }}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      axisLine={false}
                      tickLine={false}
                      width={64}
                      tickFormatter={(val: number) => formatUsd(val)}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#ffffff',
                        border: '1px solid #e2e6ee',
                        borderRadius: '8px',
                        fontSize: '12px',
                        color: '#111827',
                      }}
                      labelFormatter={(_label, payload) => {
                        const first = payload?.[0]?.payload as BreakdownBarPoint | undefined;
                        return first?.fullName ?? '';
                      }}
                      formatter={(value, name) => {
                        const num = coerceNumeric(value);
                        if (name === 'costUsd') {
                          return [formatUsd(num), 'Cost'];
                        }
                        return [formatNumber(num), String(name)];
                      }}
                    />
                    <Bar
                      dataKey="costUsd"
                      fill="#1d4ed8"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={44}
                      isAnimationActive={false}
                    />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-[#6b7280]">
                  {loading ? 'Loading breakdown...' : 'No breakdown rows yet.'}
                </div>
              )}
            </div>

            <div className="mt-5 overflow-x-auto border-t border-[#e2e6ee] pt-4">
              {breakdownTab === 'model' ? (
                <table className="w-full min-w-[640px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#e2e6ee] text-xs font-medium text-[#6b7280]">
                      <th className="pb-2.5 pr-4">Model</th>
                      <th className="pb-2.5 pr-4">Provider</th>
                      <th className="pb-2.5 pr-4 text-right">Requests</th>
                      <th className="pb-2.5 pr-4 text-right">Tokens (in / out / cache)</th>
                      <th className="pb-2.5 pr-4 text-right">Avg latency</th>
                      <th className="pb-2.5 text-right">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e2e6ee]">
                    {(report?.byModel ?? []).map((row) => (
                      <tr key={`${row.provider}:${row.model}`} className="hover:bg-[#f7f8fa]">
                        <td className="font-mono-code py-2.5 pr-4 text-xs font-medium text-[#111827]">
                          {row.model}
                        </td>
                        <td className="py-2.5 pr-4 text-xs text-[#4b5563]">{row.provider}</td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#111827]">
                          {formatNumber(row.requests)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#4b5563]">
                          {formatCompactNumber(row.inputTokens)} /{' '}
                          {formatCompactNumber(row.outputTokens)} /{' '}
                          {formatCompactNumber(row.cacheReadTokens)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#4b5563]">
                          {formatMs(row.avgLatencyMs)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 text-right text-xs font-medium text-[#111827]">
                          {formatUsd(row.costUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <table className="w-full min-w-[600px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#e2e6ee] text-xs font-medium text-[#6b7280]">
                      <th className="pb-2.5 pr-4">Virtual key</th>
                      <th className="pb-2.5 pr-4 text-right">Requests</th>
                      <th className="pb-2.5 pr-4 text-right">Tokens (in / out / cache)</th>
                      <th className="pb-2.5 pr-4 text-right">Avg latency</th>
                      <th className="pb-2.5 text-right">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e2e6ee]">
                    {(report?.byVirtualKey ?? []).map((row) => (
                      <tr key={row.virtualKeyId} className="hover:bg-[#f7f8fa]">
                        <td className="py-2.5 pr-4 text-xs font-medium text-[#111827]">
                          {row.virtualKeyName ?? row.virtualKeyId}
                        </td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#111827]">
                          {formatNumber(row.requests)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#4b5563]">
                          {formatCompactNumber(row.inputTokens)} /{' '}
                          {formatCompactNumber(row.outputTokens)} /{' '}
                          {formatCompactNumber(row.cacheReadTokens)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 pr-4 text-right text-xs text-[#4b5563]">
                          {formatMs(row.avgLatencyMs)}
                        </td>
                        <td className="tabular-nums-strict py-2.5 text-right text-xs font-medium text-[#111827]">
                          {formatUsd(row.costUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
