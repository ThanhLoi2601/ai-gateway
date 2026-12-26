import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, type BadgeVariant } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { AddAccountModal } from '../components/cli-accounts/AddAccountModal';
import { CliFleetSection } from '../components/cli-accounts/CliFleetSection';
import { CliOfflineBanner } from '../components/cli-accounts/CliOfflineBanner';
import { CopyButton } from '../components/cli-accounts/CopyButton';
import {
  type ActiveInstallDrawerTarget,
  InstallLogDrawer,
} from '../components/cli-accounts/InstallLogDrawer';
import { LoginAccountModal } from '../components/cli-accounts/LoginAccountModal';
import {
  ApiError,
  checkCliAccountStatus,
  deleteCliAccount,
  listCliAccounts,
  listCliTools,
  patchCliAccount,
  refreshCliTools,
  startCliInstall,
} from '../lib/api';
import { formatCooldownRemaining, formatRelativeTime } from '../lib/format';
import type { CliAccountItem, CliAccountStatus, CliDriverId, CliToolInfo } from '../lib/types';

type DriverFilter = 'all' | CliDriverId;

const DRIVER_FILTERS: ReadonlyArray<{ id: DriverFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'agy', label: 'agy' },
  { id: 'claude', label: 'claude' },
  { id: 'gemini', label: 'gemini' },
  { id: 'codex', label: 'codex' },
  { id: 'opencode', label: 'opencode' },
];

const AUTH_BADGE: Record<CliAccountStatus, { label: string; variant: BadgeVariant }> = {
  authenticated: { label: 'Authenticated', variant: 'success' },
  pending: { label: 'Pending', variant: 'neutral' },
  expired: { label: 'Expired', variant: 'danger' },
  error: { label: 'Error', variant: 'danger' },
};

interface OfflineState {
  targetUrl?: string;
  message?: string;
}

interface NoticeBanner {
  variant: 'success' | 'error';
  message: string;
}

interface AccountRowProps {
  account: CliAccountItem;
  nowMs: number;
  checking: boolean;
  toggling: boolean;
  onToggleActive: (account: CliAccountItem) => void;
  onOpenLogin: (account: CliAccountItem) => void;
  onCheckStatus: (account: CliAccountItem) => void;
  onRequestDelete: (account: CliAccountItem) => void;
}

const AccountRow = memo(function AccountRow({
  account,
  nowMs,
  checking,
  toggling,
  onToggleActive,
  onOpenLogin,
  onCheckStatus,
  onRequestDelete,
}: AccountRowProps) {
  const pinnedModel = `${account.driver}@${account.label}`;
  const authBadge = AUTH_BADGE[account.status];
  const inCooldown = account.cooldownUntil !== null && account.cooldownUntil > nowMs;
  const loginLabel = account.activeLoginSessionId
    ? 'Resume login'
    : account.status === 'authenticated'
      ? 'Re-login'
      : 'Login';

  return (
    <tr className="border-t border-[#e2e6ee] hover:bg-[#f7f8fa]/70">
      <td className="px-4 py-3.5">
        <div className="font-medium text-[#111827]">{account.label}</div>
        <div className="mt-0.5 text-xs text-[#6b7280]">
          Last used: {formatRelativeTime(account.lastUsedAt, nowMs)}
        </div>
      </td>

      <td className="px-4 py-3.5">
        <Badge variant="neutral">{account.driver}</Badge>
      </td>

      <td className="px-4 py-3.5">
        <div className="inline-flex items-center gap-1.5 rounded-md border border-[#e2e6ee] bg-[#f7f8fa] px-2 py-1">
          <code className="text-xs font-medium text-[#111827]">{pinnedModel}</code>
          <CopyButton
            value={pinnedModel}
            label="Copy"
            ariaLabel={`Copy pinned syntax ${pinnedModel}`}
            className="border-0 bg-transparent px-1 py-0 text-[#4b5563] hover:bg-[#eff1f5]"
          />
        </div>
      </td>

      <td className="px-4 py-3.5">
        <Badge variant={authBadge.variant}>{authBadge.label}</Badge>
      </td>

      <td className="px-4 py-3.5">
        {!account.isActive ? (
          <Badge variant="neutral">Paused</Badge>
        ) : inCooldown ? (
          <Badge variant="warning" className="tabular-nums-strict">
            Cooldown {formatCooldownRemaining(account.cooldownUntil, nowMs)}
          </Badge>
        ) : (
          <Badge variant="success">Healthy</Badge>
        )}
      </td>

      <td className="px-4 py-3.5">
        <button
          type="button"
          role="switch"
          aria-checked={account.isActive}
          aria-label={`Toggle ${pinnedModel} active state`}
          disabled={toggling}
          onClick={() => onToggleActive(account)}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-50 ${
            account.isActive ? 'border-[#1d4ed8] bg-[#1d4ed8]' : 'border-[#cbd2df] bg-[#e2e6ee]'
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
              account.isActive ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </td>

      <td className="px-4 py-3.5">
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={() => onOpenLogin(account)}
            className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
          >
            <KeyRound className="h-3.5 w-3.5 text-[#1d4ed8]" />
            <span>{loginLabel}</span>
          </button>

          <button
            type="button"
            onClick={() => onCheckStatus(account)}
            disabled={checking}
            className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-[#4b5563]" />
            <span>{checking ? 'Checking...' : 'Check status'}</span>
          </button>

          <button
            type="button"
            onClick={() => onRequestDelete(account)}
            aria-label={`Delete ${pinnedModel}`}
            className="inline-flex items-center rounded-md border border-[#fecaca] bg-white p-1.5 text-[#b91c1c] hover:bg-[#fef2f2]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});

export function CliAccountsPage() {
  const [toolsDir, setToolsDir] = useState('');
  const [clis, setClis] = useState<CliToolInfo[]>([]);
  const [accounts, setAccounts] = useState<CliAccountItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState<OfflineState | null>(null);
  const [notice, setNotice] = useState<NoticeBanner | null>(null);
  const [driverFilter, setDriverFilter] = useState<DriverFilter>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [startingDriver, setStartingDriver] = useState<CliDriverId | null>(null);
  const [installDrawerTarget, setInstallDrawerTarget] = useState<ActiveInstallDrawerTarget | null>(
    null,
  );

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [loginTarget, setLoginTarget] = useState<CliAccountItem | null>(null);
  const [checkingAccountId, setCheckingAccountId] = useState<string | null>(null);
  const [togglingAccountId, setTogglingAccountId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CliAccountItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadData = useCallback(
    async (options?: { forceRefresh?: boolean; signal?: AbortSignal }) => {
      const isForce = options?.forceRefresh === true;
      const signal = options?.signal;
      if (isForce) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setNotice(null);

      try {
        const [cliRes, accountRes] = await Promise.all([
          isForce ? refreshCliTools(signal) : listCliTools(signal),
          listCliAccounts(undefined, signal),
        ]);
        if (signal?.aborted) {
          return;
        }
        setToolsDir(cliRes.toolsDir);
        setClis(cliRes.clis);
        setAccounts(accountRes);
        setOffline(null);
        setNowMs(Date.now());
      } catch (error) {
        if (signal?.aborted) {
          return;
        }
        if (
          error instanceof ApiError &&
          error.status === 503 &&
          error.code === 'cli_bridge_offline'
        ) {
          setOffline({ targetUrl: error.targetUrl, message: error.message });
        } else {
          setOffline(null);
          setNotice({
            variant: 'error',
            message:
              error instanceof ApiError ? error.message : 'Failed to load CLI Bridge status.',
          });
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData({ signal: controller.signal });
    return () => controller.abort();
  }, [loadData]);

  // Run 1s countdown ticker only while at least one account is cooling down.
  const hasCooldown = useMemo(
    () => accounts.some((acc) => acc.cooldownUntil !== null && acc.cooldownUntil > nowMs),
    [accounts, nowMs],
  );

  useEffect(() => {
    if (!hasCooldown) {
      return;
    }
    const timerId = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timerId);
  }, [hasCooldown]);

  const filteredAccounts = useMemo(() => {
    if (driverFilter === 'all') {
      return accounts;
    }
    return accounts.filter((acc) => acc.driver === driverFilter);
  }, [accounts, driverFilter]);

  const handleInstallCli = useCallback(
    async (cli: CliToolInfo) => {
      if (startingDriver) {
        return;
      }
      setStartingDriver(cli.driver);
      setNotice(null);
      try {
        const started = await startCliInstall(cli.driver);
        setInstallDrawerTarget({
          driver: cli.driver,
          displayName: cli.displayName,
          packageName: started.packageName,
          jobId: started.jobId,
        });
        setClis((prev) =>
          prev.map((item) =>
            item.driver === cli.driver ? { ...item, activeJobId: started.jobId } : item,
          ),
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const existingJobId = error.activeJobId ?? error.jobId;
          if (existingJobId) {
            setInstallDrawerTarget({
              driver: cli.driver,
              displayName: cli.displayName,
              packageName: cli.packageName,
              jobId: existingJobId,
            });
            return;
          }
        }
        setNotice({
          variant: 'error',
          message: error instanceof ApiError ? error.message : 'Failed to start CLI install.',
        });
      } finally {
        setStartingDriver(null);
      }
    },
    [startingDriver],
  );

  const handleViewInstallJob = useCallback((cli: CliToolInfo) => {
    if (!cli.activeJobId) {
      return;
    }
    setInstallDrawerTarget({
      driver: cli.driver,
      displayName: cli.displayName,
      packageName: cli.packageName,
      jobId: cli.activeJobId,
    });
  }, []);

  const handleSilentRefresh = useCallback(() => {
    void loadData({ forceRefresh: false });
  }, [loadData]);

  const handleAccountCreated = useCallback(
    (created: CliAccountItem) => {
      setAddModalOpen(false);
      setNotice({
        variant: 'success',
        message: `Created profile ${created.driver}@${created.label}. Click Login to authenticate.`,
      });
      void loadData({ forceRefresh: false });
    },
    [loadData],
  );

  const handleToggleActive = useCallback(async (account: CliAccountItem) => {
    setTogglingAccountId(account.id);
    setNotice(null);
    try {
      const updated = await patchCliAccount(account.id, { isActive: !account.isActive });
      setAccounts((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      void listCliTools()
        .then((res) => setClis(res.clis))
        .catch(() => {});
    } catch (error) {
      setNotice({
        variant: 'error',
        message: error instanceof ApiError ? error.message : 'Failed to update account status.',
      });
    } finally {
      setTogglingAccountId(null);
    }
  }, []);

  const handleCheckStatus = useCallback(async (account: CliAccountItem) => {
    setCheckingAccountId(account.id);
    setNotice(null);
    try {
      const result = await checkCliAccountStatus(account.id);
      setAccounts((prev) =>
        prev.map((item) => (item.id === result.account.id ? result.account : item)),
      );
      setNowMs(Date.now());
      setNotice({
        variant: result.authenticated ? 'success' : 'error',
        message: result.authenticated
          ? `${account.driver}@${account.label} is authenticated.`
          : `${account.driver}@${account.label} is not authenticated (${result.account.status}).`,
      });
      void listCliTools()
        .then((res) => setClis(res.clis))
        .catch(() => {});
    } catch (error) {
      setNotice({
        variant: 'error',
        message: error instanceof ApiError ? error.message : 'Failed to check account status.',
      });
    } finally {
      setCheckingAccountId(null);
    }
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deleting) {
      return;
    }
    setDeleting(true);
    setNotice(null);
    try {
      await deleteCliAccount(deleteTarget.id);
      const removedLabel = `${deleteTarget.driver}@${deleteTarget.label}`;
      setDeleteTarget(null);
      setNotice({
        variant: 'success',
        message: `Deleted ${removedLabel} and cleaned up its profile directory.`,
      });
      void loadData({ forceRefresh: false });
    } catch (error) {
      setNotice({
        variant: 'error',
        message: error instanceof ApiError ? error.message : 'Failed to delete account.',
      });
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, deleting, loadData]);

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">CLI Accounts</h1>
          <p className="mt-1 text-sm text-[#4b5563]">
            Install official host CLIs and manage isolated multi-account pools with automatic{' '}
            <code className="rounded bg-[#eff1f5] px-1 py-0.5 text-xs text-[#111827]">429</code>/
            <code className="rounded bg-[#eff1f5] px-1 py-0.5 text-xs text-[#111827]">401</code>{' '}
            quota rotation.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadData({ forceRefresh: true })}
          disabled={refreshing || loading}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Refreshing...' : 'Refresh all'}</span>
        </button>
      </header>

      {notice ? (
        <div
          role={notice.variant === 'error' ? 'alert' : 'status'}
          className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
            notice.variant === 'error'
              ? 'border-[#fecaca] bg-[#fef2f2] text-[#b91c1c]'
              : 'border-[#a7f3d0] bg-[#ecfdf5] text-[#047857]'
          }`}
        >
          <div className="flex items-start gap-2">
            {notice.variant === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <span>{notice.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="shrink-0 text-xs font-medium underline hover:opacity-80"
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="rounded-xl border border-[#e2e6ee] bg-white px-6 py-12 text-center text-sm text-[#6b7280]">
          Connecting to Host CLI Bridge...
        </div>
      ) : offline ? (
        <CliOfflineBanner
          targetUrl={offline.targetUrl}
          message={offline.message}
          retrying={refreshing}
          onRetry={() => void loadData({ forceRefresh: true })}
        />
      ) : (
        <>
          <CliFleetSection
            toolsDir={toolsDir}
            clis={clis}
            startingDriver={startingDriver}
            onInstall={(cli) => void handleInstallCli(cli)}
            onViewJob={handleViewInstallJob}
          />

          <section aria-label="Multi-account pool" className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-2">
                <h2 className="text-sm font-semibold text-[#111827]">Multi-account pool</h2>
                <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter by CLI">
                  {DRIVER_FILTERS.map((filter) => {
                    const active = driverFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setDriverFilter(filter.id)}
                        className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'border-[#1d4ed8] bg-[#eff6ff] text-[#1e40af]'
                            : 'border-[#e2e6ee] bg-white text-[#4b5563] hover:bg-[#eff1f5] hover:text-[#111827]'
                        }`}
                      >
                        {filter.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setAddModalOpen(true)}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
              >
                <Plus className="h-4 w-4" />
                <span>Add account</span>
              </button>
            </div>

            {filteredAccounts.length === 0 ? (
              <EmptyState
                icon={Users}
                title={
                  driverFilter === 'all'
                    ? 'No isolated accounts configured'
                    : `No accounts configured for ${driverFilter}`
                }
                description="When a driver has zero configured accounts, requests fall back to your host's system default CLI profile. Add an account to enable isolation and round-robin quota rotation."
                action={
                  <button
                    type="button"
                    onClick={() => setAddModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
                  >
                    <Plus className="h-4 w-4" />
                    <span>Add account</span>
                  </button>
                }
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-[#e2e6ee] bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[780px] border-collapse text-left text-sm">
                    <thead className="bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                      <tr>
                        <th className="px-4 py-2.5">Label</th>
                        <th className="px-4 py-2.5">Driver</th>
                        <th className="px-4 py-2.5">Pinned syntax</th>
                        <th className="px-4 py-2.5">Auth</th>
                        <th className="px-4 py-2.5">Pool health</th>
                        <th className="px-4 py-2.5">Active</th>
                        <th className="px-4 py-2.5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredAccounts.map((acc) => (
                        <AccountRow
                          key={acc.id}
                          account={acc}
                          nowMs={nowMs}
                          checking={checkingAccountId === acc.id}
                          toggling={togglingAccountId === acc.id}
                          onToggleActive={(item) => void handleToggleActive(item)}
                          onOpenLogin={setLoginTarget}
                          onCheckStatus={(item) => void handleCheckStatus(item)}
                          onRequestDelete={setDeleteTarget}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </>
      )}

      <InstallLogDrawer
        target={installDrawerTarget}
        onClose={() => setInstallDrawerTarget(null)}
        onCompleted={handleSilentRefresh}
      />

      <AddAccountModal
        open={addModalOpen}
        clis={clis}
        defaultDriver={driverFilter === 'all' ? 'agy' : driverFilter}
        onClose={() => setAddModalOpen(false)}
        onCreated={handleAccountCreated}
      />

      <LoginAccountModal
        account={loginTarget}
        onClose={() => setLoginTarget(null)}
        onCompleted={handleSilentRefresh}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={
          deleteTarget ? `Delete ${deleteTarget.driver}@${deleteTarget.label}?` : 'Delete account?'
        }
        description="This removes the account from accounts.json, cancels any active login session, and deletes its isolated profile directory from the host machine."
        confirmLabel="Delete account"
        destructive
        busy={deleting}
      />
    </div>
  );
}
