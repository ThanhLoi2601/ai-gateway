const NUMBER_FMT = new Intl.NumberFormat('en-US');
const COMPACT_FMT = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const DATETIME_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const SHORT_DATE_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
});
const SHORT_HOUR_FMT = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatNumber(value: number): string {
  return NUMBER_FMT.format(value);
}

export function formatCompactNumber(value: number): string {
  if (Math.abs(value) < 1000) {
    return NUMBER_FMT.format(value);
  }
  return COMPACT_FMT.format(value);
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return '$0.00';
  }
  if (Math.abs(value) < 0.0001) {
    return `$${value.toFixed(6)}`;
  }
  if (Math.abs(value) < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  if (Math.abs(value) < 10) {
    return `$${value.toFixed(4)}`;
  }
  return `$${value.toFixed(2)}`;
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(2)}s`;
  }
  return `${Math.round(value)}ms`;
}

export function formatDateTime(epochMs: number | null | undefined): string {
  if (!epochMs) {
    return '—';
  }
  return DATETIME_FMT.format(new Date(epochMs));
}

export function formatShortDate(epochMs: number): string {
  return SHORT_DATE_FMT.format(new Date(epochMs));
}

export function formatShortHour(epochMs: number): string {
  return SHORT_HOUR_FMT.format(new Date(epochMs));
}

export function formatRelativeTime(epochMs: number | null | undefined, nowMs = Date.now()): string {
  if (!epochMs) {
    return 'Never';
  }
  const diffSec = Math.floor((nowMs - epochMs) / 1000);
  if (diffSec < 5) {
    return 'Just now';
  }
  if (diffSec < 60) {
    return `${diffSec}s ago`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour}h ago`;
  }
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) {
    return `${diffDay}d ago`;
  }
  return SHORT_DATE_FMT.format(new Date(epochMs));
}

export function formatCooldownRemaining(untilMs: number | null | undefined, nowMs: number): string {
  if (!untilMs) {
    return '';
  }
  const remainingSec = Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
  if (remainingSec >= 60) {
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    return `${mins}m ${secs}s`;
  }
  return `${remainingSec}s`;
}

export function formatPercent(part: number, total: number): string {
  if (total <= 0) {
    return '0.0%';
  }
  return `${((part / total) * 100).toFixed(1)}%`;
}
