import {
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { memo } from 'react';
import type { CliDriverId, CliToolInfo } from '../../lib/types';
import { Badge } from '../Badge';
import { CopyButton } from './CopyButton';

const SUGGESTED_MODEL_BY_DRIVER: Record<CliDriverId, string> = {
  agy: 'agy',
  claude: 'claude/sonnet',
  gemini: 'gemini/gemini-2.5-pro',
  codex: 'codex',
  opencode: 'opencode',
};

interface CliToolCardProps {
  cli: CliToolInfo;
  startingInstall: boolean;
  onInstall: (cli: CliToolInfo) => void;
  onViewJob: (cli: CliToolInfo) => void;
}

const CliToolCard = memo(function CliToolCard({
  cli,
  startingInstall,
  onInstall,
  onViewJob,
}: CliToolCardProps) {
  const isDetected = cli.status === 'detected';
  const isManual = cli.installMethod === 'manual';
  const isInstalling = Boolean(cli.activeJobId);
  const suggestedModel = SUGGESTED_MODEL_BY_DRIVER[cli.driver];

  const accentBorder = isInstalling
    ? 'border-t-[#1d4ed8]'
    : isDetected
      ? 'border-t-[#047857]'
      : 'border-t-[#cbd2df]';

  return (
    <article
      className={`flex flex-col rounded-xl border border-t-[3px] border-[#e2e6ee] bg-white p-5 ${accentBorder}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-[#111827]">{cli.displayName}</h3>
            {cli.disabled ? <Badge variant="warning">Disabled</Badge> : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-[#6b7280]">
            {cli.packageName ?? 'Manual host installer'}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isInstalling ? (
            <Badge variant="info">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Installing</span>
            </Badge>
          ) : isDetected ? (
            <Badge variant="success">
              <span>Installed</span>
            </Badge>
          ) : (
            <Badge variant="neutral">Missing</Badge>
          )}
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-3 border-y border-[#eff1f5] py-3 text-xs">
        <div>
          <dt className="text-[#6b7280]">Version</dt>
          <dd
            title={cli.version ?? undefined}
            className="font-mono-code mt-0.5 truncate font-medium text-[#111827]"
          >
            {isDetected ? (cli.version ?? 'Detected') : '—'}
          </dd>
        </div>
        <div>
          <dt className="text-[#6b7280]">Account pool</dt>
          <dd className="tabular-nums-strict mt-0.5 font-medium text-[#111827]">
            {cli.accounts.total > 0
              ? `${cli.accounts.healthy} / ${cli.accounts.total} healthy`
              : 'System default'}
          </dd>
        </div>
      </dl>

      <div className="mt-3">
        <div className="text-xs text-[#6b7280]">Model string</div>
        <div className="mt-1 flex items-center justify-between gap-2 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-2.5 py-1.5">
          <code className="truncate text-xs font-medium text-[#111827]">{suggestedModel}</code>
          <CopyButton
            value={suggestedModel}
            label="Copy"
            ariaLabel={`Copy suggested model ${suggestedModel}`}
            className="px-2 py-0.5"
          />
        </div>
      </div>

      {cli.multiAccountSupport === 'single-or-isolated' ? (
        <p className="mt-3 flex items-start gap-1.5 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-2.5 py-2 text-[11px] leading-snug text-[#4b5563]">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#6b7280]" />
          <span>
            Windows note: if <code className="text-[#111827]">agy</code> stores tokens in global
            Windows Credential Manager, keep 1 active account (
            <code className="text-[#111827]">single-or-isolated</code>).
          </span>
        </p>
      ) : null}

      <div className="mt-auto pt-4">
        {isInstalling ? (
          <button
            type="button"
            onClick={() => onViewJob(cli)}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-[#bfdbfe] bg-[#eff6ff] px-3 py-2 text-xs font-medium text-[#1e40af] hover:bg-[#dbeafe]"
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>View install logs</span>
          </button>
        ) : isManual ? (
          isDetected ? (
            <div className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] px-3 py-2 text-xs font-medium text-[#047857]">
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>Ready on host</span>
            </div>
          ) : cli.manualInstallUrl ? (
            <a
              href={cli.manualInstallUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              <span>Install guide</span>
              <ExternalLink className="h-3.5 w-3.5 text-[#6b7280]" />
            </a>
          ) : (
            <div className="rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-3 py-2 text-center text-xs text-[#6b7280]">
              Manual installation required
            </div>
          )
        ) : (
          <button
            type="button"
            onClick={() => onInstall(cli)}
            disabled={startingInstall}
            className={`inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium disabled:opacity-50 ${
              isDetected
                ? 'border border-[#cbd2df] bg-white text-[#111827] hover:bg-[#eff1f5]'
                : 'bg-[#1d4ed8] text-white hover:bg-[#1e40af]'
            }`}
          >
            {startingInstall ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Starting...</span>
              </>
            ) : isDetected ? (
              <>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Update</span>
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5" />
                <span>Install</span>
              </>
            )}
          </button>
        )}
      </div>
    </article>
  );
});

export interface CliFleetSectionProps {
  toolsDir: string;
  clis: CliToolInfo[];
  startingDriver: CliDriverId | null;
  onInstall: (cli: CliToolInfo) => void;
  onViewJob: (cli: CliToolInfo) => void;
}

export function CliFleetSection({
  toolsDir,
  clis,
  startingDriver,
  onInstall,
  onViewJob,
}: CliFleetSectionProps) {
  return (
    <section aria-label="Installed CLIs" className="space-y-3">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
        <h2 className="text-sm font-semibold text-[#111827]">CLI runtimes</h2>
        {toolsDir ? (
          <p className="truncate text-xs text-[#6b7280]">
            Managed prefix:{' '}
            <code title={toolsDir} className="rounded bg-[#eff1f5] px-1.5 py-0.5 text-[#4b5563]">
              {toolsDir}
            </code>
          </p>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {clis.map((cli) => (
          <CliToolCard
            key={cli.driver}
            cli={cli}
            startingInstall={startingDriver === cli.driver}
            onInstall={onInstall}
            onViewJob={onViewJob}
          />
        ))}
      </div>
    </section>
  );
}
