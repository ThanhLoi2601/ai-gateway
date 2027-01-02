import { Archive, Check, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiError, getLogRetention, patchLogRetention, pruneLogs } from '../../lib/api';
import { formatDateTime, formatNumber } from '../../lib/format';
import type { LogRetentionStatus, PruneLogsResult } from '../../lib/types';
import { Badge } from '../Badge';
import { ConfirmDialog } from '../ConfirmDialog';

export interface LogRetentionBarProps {
  onPruned: () => void;
}

export function LogRetentionBar({ onPruned }: LogRetentionBarProps) {
  const [status, setStatus] = useState<LogRetentionStatus | null>(null);
  const [daysInput, setDaysInput] = useState('30');
  const [saving, setSaving] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Prune dry-run preview & confirmation state
  const [previewing, setPreviewing] = useState(false);
  const [prunePreview, setPrunePreview] = useState<PruneLogsResult | null>(null);
  const [pruning, setPruning] = useState(false);
  const [pruneNotice, setPruneNotice] = useState<string | null>(null);

  const loadRetention = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await getLogRetention(signal);
      if (signal?.aborted) {
        return;
      }
      setStatus(res);
      setDaysInput(String(res.retentionDays));
    } catch {
      // Retention bar is non-blocking if service unavailable.
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadRetention(controller.signal);
    return () => controller.abort();
  }, [loadRetention]);

  const handleSaveRetention = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = Number.parseInt(daysInput.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3650) {
      setErrorMessage('Retention days must be an integer between 0 and 3650.');
      return;
    }

    setSaving(true);
    setErrorMessage(null);
    setPruneNotice(null);
    try {
      const updated = await patchLogRetention(parsed);
      setStatus(updated);
      setDaysInput(String(updated.retentionDays));
      setSavedFeedback(true);
      window.setTimeout(() => setSavedFeedback(false), 1800);
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to update retention setting.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRequestPrunePreview = async () => {
    setPreviewing(true);
    setErrorMessage(null);
    setPruneNotice(null);
    try {
      const result = await pruneLogs({ dryRun: true });
      setPrunePreview(result);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to preview log prune.');
    } finally {
      setPreviewing(false);
    }
  };

  const handleConfirmPrune = async () => {
    setPruning(true);
    setErrorMessage(null);
    try {
      const result = await pruneLogs({ dryRun: false });
      setPrunePreview(null);
      setPruneNotice(
        `Pruned ${formatNumber(result.deletedCount)} log ${result.deletedCount === 1 ? 'record' : 'records'} in ${result.durationMs}ms.`,
      );
      await loadRetention();
      onPruned();
    } catch (error) {
      setPrunePreview(null);
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to prune old logs.');
    } finally {
      setPruning(false);
    }
  };

  const isDirty = status !== null && daysInput.trim() !== String(status.retentionDays);

  return (
    <div className="mt-5 rounded-xl border border-[#e2e6ee] bg-white px-4 py-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <Archive className="h-4 w-4 shrink-0 text-[#4b5563]" />
          <span className="font-medium text-[#111827]">Log retention</span>
          {status ? (
            <>
              <Badge variant={status.retentionDays === 0 ? 'warning' : 'info'}>
                {status.retentionDays === 0
                  ? 'Auto-prune disabled'
                  : `${status.retentionDays} days`}
              </Badge>
              <span className="text-[#6b7280]">source: {status.source}</span>
              {status.lastPrunedAt ? (
                <span className="text-[#6b7280]">
                  Last pruned {formatDateTime(status.lastPrunedAt)} (
                  {formatNumber(status.lastDeletedCount ?? 0)} deleted)
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-[#6b7280]">Loading policy...</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <form onSubmit={handleSaveRetention} className="flex items-center gap-2">
            <label htmlFor="retention-days-input" className="text-xs text-[#4b5563]">
              Keep days
            </label>
            <input
              id="retention-days-input"
              type="number"
              min={0}
              max={3650}
              step={1}
              value={daysInput}
              onChange={(event) => setDaysInput(event.target.value)}
              title="0 disables automatic pruning"
              className="tabular-nums-strict w-20 rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-xs text-[#111827]"
            />
            <button
              type="submit"
              disabled={saving || !isDirty}
              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-45"
            >
              {savedFeedback ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[#047857]" />
                  <span className="text-[#047857]">Saved</span>
                </>
              ) : saving ? (
                'Saving...'
              ) : (
                'Save'
              )}
            </button>
          </form>

          <button
            type="button"
            disabled={previewing || status === null || status.retentionDays === 0}
            onClick={() => void handleRequestPrunePreview()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2] disabled:opacity-45"
            title={
              status?.retentionDays === 0
                ? 'Set retention days > 0 before pruning'
                : 'Preview and delete logs older than retention window'
            }
          >
            <Trash2 className="h-3.5 w-3.5" />
            {previewing ? 'Checking...' : 'Prune old logs'}
          </button>
        </div>
      </div>

      {errorMessage ? (
        <div role="alert" className="mt-2 text-xs text-[#b91c1c]">
          {errorMessage}
        </div>
      ) : null}

      {pruneNotice ? <div className="mt-2 text-xs text-[#047857]">{pruneNotice}</div> : null}

      <ConfirmDialog
        open={prunePreview !== null}
        onClose={() => setPrunePreview(null)}
        onConfirm={() => void handleConfirmPrune()}
        title="Prune old request logs?"
        description={
          prunePreview
            ? prunePreview.deletedCount > 0
              ? `This will permanently delete ${formatNumber(prunePreview.deletedCount)} log ${
                  prunePreview.deletedCount === 1 ? 'record' : 'records'
                } created before ${prunePreview.cutoffIso ?? 'the retention cutoff'}.`
              : `No logs are older than the current retention cutoff (${prunePreview.cutoffIso ?? 'N/A'}).`
            : undefined
        }
        confirmLabel={
          prunePreview && prunePreview.deletedCount > 0
            ? `Delete ${formatNumber(prunePreview.deletedCount)} logs`
            : 'Run prune anyway'
        }
        destructive={Boolean(prunePreview && prunePreview.deletedCount > 0)}
        busy={pruning}
      />
    </div>
  );
}
