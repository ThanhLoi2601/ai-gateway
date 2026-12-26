import {
  ArrowUpRight,
  Download,
  ExternalLink,
  Info,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { type MouseEvent, memo } from 'react';
import { buildUseInAliasHref } from '../../lib/cli-model-target';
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

function formatAccountSummary(accounts: CliToolInfo['accounts']): string {
  if (accounts.authenticated === 0) {
    return 'Not signed in';
  }
  if (accounts.authenticated === 1) {
    return accounts.healthy === 1 ? '1 account signed in' : '1 account (cooling down)';
  }
  if (accounts.healthy < accounts.authenticated) {
    return `${accounts.healthy} of ${accounts.authenticated} accounts ready`;
  }
  return `${accounts.authenticated} accounts signed in`;
}

interface CliToolCardProps {
  cli: CliToolInfo;
  startingInstall: boolean;
  signingIn: boolean;
  onSignIn: (cli: CliToolInfo) => void;
  onInstall: (cli: CliToolInfo) => void;
  onViewJob: (cli: CliToolInfo) => void;
  onUseInAlias?: (modelString: string) => void;
}

const CliToolCard = memo(function CliToolCard({
  cli,
  startingInstall,
  signingIn,
  onSignIn,
  onInstall,
  onViewJob,
  onUseInAlias,
}: CliToolCardProps) {
  const isDetected = cli.status === 'detected';
  const isManual = cli.installMethod === 'manual';
  const isInstalling = Boolean(cli.activeJobId);
  const hasSignedInAccount = cli.accounts.authenticated >= 1;
  const suggestedModel = SUGGESTED_MODEL_BY_DRIVER[cli.driver];
  const useInAliasHref = buildUseInAliasHref(suggestedModel);

  const handleUseInAliasClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      !onUseInAlias ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    onUseInAlias(suggestedModel);
  };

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
          <p
            title={cli.version ?? undefined}
            className="font-mono-code mt-0.5 truncate text-xs text-[#6b7280]"
          >
            {isDetected ? (cli.version ?? 'Installed') : 'Not installed'}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isInstalling ? (
            <Badge variant="info">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Installing</span>
            </Badge>
          ) : isDetected ? (
            <Badge variant="success">Installed</Badge>
          ) : (
            <Badge variant="neutral">Not installed</Badge>
          )}
        </div>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-y border-[#eff1f5] py-2.5 text-xs">
        <span className="tabular-nums-strict font-medium text-[#4b5563]">
          {formatAccountSummary(cli.accounts)}
        </span>
        <div className="flex items-center gap-1 rounded-md border border-[#e2e6ee] bg-[#f7f8fa] px-2 py-0.5">
          <code className="max-w-[140px] truncate text-[11px] font-medium text-[#111827]">
            {suggestedModel}
          </code>
          <CopyButton
            value={suggestedModel}
            label="Copy"
            ariaLabel={`Copy model ${suggestedModel}`}
            className="border-0 bg-transparent px-1 py-0 text-[11px] text-[#4b5563] hover:bg-[#eff1f5]"
          />
        </div>
      </div>

      {cli.multiAccountSupport === 'single-or-isolated' ? (
        <p className="mt-3 flex items-start gap-1.5 text-xs leading-snug text-[#6b7280]">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#6b7280]" />
          <span>On Windows, keep one active account at a time.</span>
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
        ) : isDetected ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onSignIn(cli)}
                disabled={signingIn || Boolean(cli.disabled)}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-2 text-xs font-medium text-white hover:bg-[#1e40af] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {signingIn ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Starting...</span>
                  </>
                ) : hasSignedInAccount ? (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add account</span>
                  </>
                ) : (
                  <>
                    <LogIn className="h-3.5 w-3.5" />
                    <span>Sign in</span>
                  </>
                )}
              </button>

              {!isManual ? (
                <button
                  type="button"
                  onClick={() => onInstall(cli)}
                  disabled={startingInstall}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
                >
                  {startingInstall ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>Update</span>
                </button>
              ) : null}
            </div>

            {!cli.disabled ? (
              <a
                href={useInAliasHref}
                onClick={handleUseInAliasClick}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-3 py-1.5 text-xs font-medium text-[#111827] transition-colors hover:border-[#1d4ed8] hover:bg-[#eff6ff] hover:text-[#1d4ed8]"
              >
                <span>Use in alias</span>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            ) : null}
          </div>
        ) : isManual ? (
          cli.manualInstallUrl ? (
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
              Manual install required
            </div>
          )
        ) : (
          <button
            type="button"
            onClick={() => onInstall(cli)}
            disabled={startingInstall}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-2 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
          >
            {startingInstall ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Starting...</span>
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
  clis: CliToolInfo[];
  startingDriver: CliDriverId | null;
  signingInDriver: CliDriverId | null;
  onSignIn: (cli: CliToolInfo) => void;
  onInstall: (cli: CliToolInfo) => void;
  onViewJob: (cli: CliToolInfo) => void;
  onUseInAlias?: (modelString: string) => void;
}

export function CliFleetSection({
  clis,
  startingDriver,
  signingInDriver,
  onSignIn,
  onInstall,
  onViewJob,
  onUseInAlias,
}: CliFleetSectionProps) {
  return (
    <section aria-label="Coding CLIs" className="space-y-3">
      <h2 className="text-sm font-semibold text-[#111827]">Coding CLIs</h2>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {clis.map((cli) => (
          <CliToolCard
            key={cli.driver}
            cli={cli}
            startingInstall={startingDriver === cli.driver}
            signingIn={signingInDriver === cli.driver}
            onSignIn={onSignIn}
            onInstall={onInstall}
            onViewJob={onViewJob}
            onUseInAlias={onUseInAlias}
          />
        ))}
      </div>
    </section>
  );
}
