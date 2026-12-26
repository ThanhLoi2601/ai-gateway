import { AlertCircle, CheckCircle2, Loader2, Square, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, cancelCliInstallJob } from '../../lib/api';
import { formatShortHour } from '../../lib/format';
import { streamCliInstallJob } from '../../lib/sse';
import type { CliDriverId, CliInstallJobStatus, CliLogEntry } from '../../lib/types';
import { Badge, type BadgeVariant } from '../Badge';

export interface ActiveInstallDrawerTarget {
  driver: CliDriverId;
  displayName: string;
  packageName: string | null;
  jobId: string;
}

export interface InstallLogDrawerProps {
  target: ActiveInstallDrawerTarget | null;
  onClose: () => void;
  onCompleted: () => void;
}

const STATUS_BADGE: Record<CliInstallJobStatus, { label: string; variant: BadgeVariant }> = {
  running: { label: 'Running', variant: 'info' },
  succeeded: { label: 'Succeeded', variant: 'success' },
  failed: { label: 'Failed', variant: 'danger' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
};

export function InstallLogDrawer({ target, onClose, onCompleted }: InstallLogDrawerProps) {
  const [logs, setLogs] = useState<CliLogEntry[]>([]);
  const [status, setStatus] = useState<CliInstallJobStatus>('running');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [detectedVersion, setDetectedVersion] = useState<string | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  useEffect(() => {
    if (!target) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [target, onClose]);

  useEffect(() => {
    if (!target) {
      return;
    }
    setLogs([]);
    setStatus('running');
    setErrorMessage(null);
    setCancelling(false);
    setDetectedVersion(null);

    const controller = new AbortController();
    let receivedDone = false;

    void streamCliInstallJob(target.jobId, controller.signal, (evt) => {
      if (evt.event === 'log') {
        setLogs((prev) => {
          const next = [...prev, evt.data];
          return next.length > 600 ? next.slice(next.length - 600) : next;
        });
      } else if (evt.event === 'status') {
        setStatus(evt.data.status);
      } else if (evt.event === 'done') {
        const alreadyDone = receivedDone;
        receivedDone = true;
        setStatus(evt.data.status);
        if (evt.data.error) {
          setErrorMessage(evt.data.error);
        }
        if (evt.data.cli.version) {
          setDetectedVersion(evt.data.cli.version);
        }
        if (!alreadyDone) {
          onCompletedRef.current();
        }
      }
    })
      .then(() => {
        if (controller.signal.aborted || receivedDone) {
          return;
        }
        setStatus('failed');
        setErrorMessage('Connection closed before the installation finished.');
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setStatus('failed');
        setErrorMessage(
          error instanceof ApiError ? error.message : 'Install log stream disconnected.',
        );
      });

    return () => {
      controller.abort();
    };
  }, [target]);

  useEffect(() => {
    if (logs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [logs.length]);

  if (!target) {
    return null;
  }

  const badge = STATUS_BADGE[status];

  const handleCancel = async () => {
    if (cancelling || status !== 'running') {
      return;
    }
    setCancelling(true);
    try {
      await cancelCliInstallJob(target.jobId);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to cancel install job.');
      setCancelling(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="Close install log drawer"
        onClick={onClose}
        className="fixed inset-0 bg-[#111827]/40"
      />

      <dialog
        open
        aria-label={`Install logs for ${target.displayName}`}
        className="relative z-10 m-0 flex h-full w-full max-w-2xl flex-col border-l border-[#e2e6ee] bg-white p-0 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#e2e6ee] px-6 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 className="truncate text-base font-semibold text-[#111827]">
                {target.displayName}
              </h2>
              <Badge variant={badge.variant}>
                {status === 'running' ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                <span>{badge.label}</span>
              </Badge>
            </div>
            <p className="font-mono-code mt-1 truncate text-xs text-[#6b7280]">
              {target.packageName ?? target.driver} · Job {target.jobId}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="rounded-md p-1.5 text-[#6b7280] hover:bg-[#eff1f5] hover:text-[#111827]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 p-6">
          {status === 'succeeded' ? (
            <div className="flex items-center gap-2 rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] px-3.5 py-2.5 text-sm text-[#047857]">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>
                Installation completed
                {detectedVersion ? ` — detected version ${detectedVersion}.` : '.'}
              </span>
            </div>
          ) : null}

          {errorMessage ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-sm text-[#b91c1c]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[#1e293b] bg-[#0f172a]">
            <div className="flex items-center justify-between border-b border-[#1e293b] px-4 py-2 text-xs text-[#94a3b8]">
              <span>Install output</span>
              <span className="tabular-nums-strict">{logs.length} lines</span>
            </div>

            <div className="font-mono-code min-h-0 flex-1 overflow-y-auto p-4 text-xs leading-relaxed">
              {logs.length === 0 ? (
                <div className="text-[#94a3b8]">
                  {status === 'running' ? 'Waiting for installer output...' : 'No output recorded.'}
                </div>
              ) : (
                logs.map((entry, idx) => (
                  <div
                    key={`${entry.ts}-${idx}`}
                    className={`flex gap-3 whitespace-pre-wrap break-all ${
                      entry.stream === 'stderr' ? 'text-[#fca5a5]' : 'text-[#e2e8f0]'
                    }`}
                  >
                    <span className="tabular-nums-strict shrink-0 select-none text-[#64748b]">
                      {formatShortHour(entry.ts)}
                    </span>
                    <span className="min-w-0 flex-1">{entry.line}</span>
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[#e2e6ee] bg-[#f7f8fa] px-6 py-3.5">
          <div className="text-xs text-[#6b7280]">
            {status === 'running'
              ? 'Closing this drawer keeps the install running in the background.'
              : 'Registry status refreshed automatically.'}
          </div>
          <div className="flex items-center gap-2">
            {status === 'running' ? (
              <button
                type="button"
                onClick={() => void handleCancel()}
                disabled={cancelling}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#fecaca] bg-white px-3.5 py-2 text-sm font-medium text-[#b91c1c] hover:bg-[#fef2f2] disabled:opacity-50"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>{cancelling ? 'Cancelling...' : 'Cancel install'}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Close
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
