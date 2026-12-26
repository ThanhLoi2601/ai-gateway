import { RefreshCw, Terminal, WifiOff } from 'lucide-react';
import { CopyButton } from './CopyButton';

const BRIDGE_COMMAND_WIN = 'corepack.cmd pnpm dev:bridge';

export interface CliOfflineBannerProps {
  targetUrl?: string;
  message?: string;
  retrying: boolean;
  onRetry: () => void;
}

export function CliOfflineBanner({
  targetUrl = 'http://127.0.0.1:8790',
  message,
  retrying,
  onRetry,
}: CliOfflineBannerProps) {
  return (
    <section
      aria-label="Host CLI Bridge offline"
      className="rounded-xl border border-[#fde68a] bg-white p-6 shadow-xs"
    >
      <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#fde68a] bg-[#fffbeb] text-[#b45309]">
            <WifiOff className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[#111827]">Host CLI Bridge is offline</h2>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-[#4b5563]">
              {message ?? 'AI Gateway could not reach the local CLI Bridge sidecar.'} Requests are
              proxied through{' '}
              <code className="rounded bg-[#eff1f5] px-1.5 py-0.5 text-xs text-[#111827]">
                /admin/cli-bridge/*
              </code>{' '}
              to{' '}
              <code className="rounded bg-[#eff1f5] px-1.5 py-0.5 text-xs text-[#111827]">
                {targetUrl}
              </code>
              .
            </p>

            <div className="mt-4 max-w-xl rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Terminal className="h-4 w-4 shrink-0 text-[#4b5563]" />
                  <code className="overflow-x-auto whitespace-nowrap text-xs font-medium text-[#111827]">
                    {BRIDGE_COMMAND_WIN}
                  </code>
                </div>
                <CopyButton
                  value={BRIDGE_COMMAND_WIN}
                  label="Copy"
                  ariaLabel="Copy bridge start command"
                />
              </div>
              <p className="mt-2 text-xs text-[#6b7280]">
                Run this command on your host machine in a separate terminal (use{' '}
                <code className="text-[#4b5563]">pnpm dev:bridge</code> on macOS/Linux).
              </p>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${retrying ? 'animate-spin' : ''}`} />
          <span>{retrying ? 'Checking...' : 'Retry connection'}</span>
        </button>
      </div>
    </section>
  );
}
