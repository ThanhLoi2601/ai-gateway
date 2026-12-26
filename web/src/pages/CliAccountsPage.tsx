import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  KeyRound,
  Loader2,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Badge, type BadgeVariant } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import type { NavRoute } from '../components/Shell';
import { CliFleetSection } from '../components/cli-accounts/CliFleetSection';
import { CliOfflineBanner } from '../components/cli-accounts/CliOfflineBanner';
import { CopyButton } from '../components/cli-accounts/CopyButton';
import {
  type ActiveInstallDrawerTarget,
  InstallLogDrawer,
} from '../components/cli-accounts/InstallLogDrawer';
import {
  type ActiveLoginTarget,
  LoginAccountModal,
} from '../components/cli-accounts/LoginAccountModal';
import {
  ApiError,
  checkCliAccountStatus,
  createCliAccount,
  deleteCliAccount,
  listCliAccounts,
  listCliTools,
  patchCliAccount,
  refreshCliTools,
  startCliInstall,
} from '../lib/api';
import { ACCOUNT_LABEL_REGEX, generateNextAccountLabel } from '../lib/cli-accounts';
import { buildUseInAliasHref, buildUseInAliasSearch } from '../lib/cli-model-target';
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
  authenticated: { label: 'Signed in', variant: 'success' },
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
  onRename: (account: CliAccountItem, nextLabel: string) => Promise<string | null>;
  onOpenLogin: (account: CliAccountItem) => void;
  onCheckStatus: (account: CliAccountItem) => void;
  onRequestDelete: (account: CliAccountItem) => void;
  onUseInAlias?: (modelString: string) => void;
}

const AccountRow = memo(function AccountRow({
  account,
  nowMs,
  checking,
  toggling,
  onToggleActive,
  onRename,
  onOpenLogin,
  onCheckStatus,
  onRequestDelete,
  onUseInAlias,
}: AccountRowProps) {
  const [editing, setEditing] = useState(false);
  const [draftLabel, setDraftLabel] = useState(account.label);
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const pinnedModel = `${account.driver}@${account.label}`;
  const isReadyForAlias = account.status === 'authenticated' && account.isActive;
  const useInAliasHref = buildUseInAliasHref(pinnedModel);
  const authBadge = AUTH_BADGE[account.status];

  const handleUseInAliasClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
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
    onUseInAlias(pinnedModel);
  };
  const inCooldown = account.cooldownUntil !== null && account.cooldownUntil > nowMs;
  const loginLabel = account.activeLoginSessionId
    ? 'Resume'
    : account.status === 'authenticated'
      ? 'Re-login'
      : 'Sign in';

  const startEditing = () => {
    setDraftLabel(account.label);
    setRenameError(null);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    setDraftLabel(account.label);
    setRenameError(null);
  };

  const handleRenameSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRename) {
      return;
    }
    const trimmed = draftLabel.trim();
    if (trimmed === account.label) {
      cancelEditing();
      return;
    }
    if (!ACCOUNT_LABEL_REGEX.test(trimmed)) {
      setRenameError('Use letters, numbers, "-" or "_" (1-32 chars).');
      return;
    }
    setSavingRename(true);
    setRenameError(null);
    const error = await onRename(account, trimmed);
    setSavingRename(false);
    if (error) {
      setRenameError(error);
    } else {
      setEditing(false);
    }
  };

  return (
    <tr className="border-t border-[#e2e6ee] hover:bg-[#f7f8fa]/70">
      <td className="px-4 py-3.5">
        {editing ? (
          <form onSubmit={(e) => void handleRenameSubmit(e)} className="space-y-1">
            <div className="flex items-center gap-1.5">
              <input
                ref={inputRef}
                type="text"
                value={draftLabel}
                onChange={(e) => {
                  setDraftLabel(e.target.value);
                  if (renameError) {
                    setRenameError(null);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    cancelEditing();
                  }
                }}
                disabled={savingRename}
                aria-label={`Rename ${account.label}`}
                autoComplete="off"
                spellCheck={false}
                className="font-mono-code w-36 rounded-md border border-[#1d4ed8] bg-white px-2 py-1 text-xs text-[#111827] focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/20 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={savingRename}
                aria-label="Save account name"
                className="inline-flex items-center rounded-md bg-[#1d4ed8] p-1 text-white hover:bg-[#1e40af] disabled:opacity-50"
              >
                {savingRename ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={cancelEditing}
                disabled={savingRename}
                aria-label="Cancel rename"
                className="inline-flex items-center rounded-md border border-[#cbd2df] bg-white p-1 text-[#4b5563] hover:bg-[#eff1f5] disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {renameError ? <p className="text-[11px] text-[#b91c1c]">{renameError}</p> : null}
          </form>
        ) : (
          <div>
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-[#111827]">{account.label}</span>
              <button
                type="button"
                onClick={startEditing}
                aria-label={`Rename ${account.label}`}
                title="Rename"
                className="rounded p-1 text-[#6b7280] hover:bg-[#eff1f5] hover:text-[#111827]"
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>
            <div className="mt-0.5 text-xs text-[#6b7280]">
              Last used: {formatRelativeTime(account.lastUsedAt, nowMs)}
            </div>
          </div>
        )}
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
            ariaLabel={`Copy model ID ${pinnedModel}`}
            className="border-0 bg-transparent px-1 py-0 text-[#4b5563] hover:bg-[#eff1f5]"
          />
        </div>
      </td>

      <td className="px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={authBadge.variant}>{authBadge.label}</Badge>
          {!account.isActive ? (
            <Badge variant="neutral">Paused</Badge>
          ) : inCooldown ? (
            <Badge variant="warning" className="tabular-nums-strict">
              Cooldown {formatCooldownRemaining(account.cooldownUntil, nowMs)}
            </Badge>
          ) : null}
        </div>
      </td>

      <td className="px-4 py-3.5">
        <button
          type="button"
          role="switch"
          aria-checked={account.isActive}
          aria-label={`Toggle ${pinnedModel} enabled state`}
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
          {isReadyForAlias ? (
            <a
              href={useInAliasHref}
              onClick={handleUseInAliasClick}
              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] transition-colors hover:border-[#1d4ed8] hover:bg-[#eff6ff] hover:text-[#1d4ed8]"
            >
              <span>Use in alias</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          ) : null}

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
            aria-label={`Check sign-in status for ${account.label}`}
            className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-[#4b5563]" />
            <span>{checking ? 'Checking...' : 'Check'}</span>
          </button>

          <button
            type="button"
            onClick={() => onRequestDelete(account)}
            aria-label={`Remove ${pinnedModel}`}
            className="inline-flex items-center rounded-md border border-[#fecaca] bg-white p-1.5 text-[#b91c1c] hover:bg-[#fef2f2]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});

export interface CliAccountsPageProps {
  onNavigate?: (route: NavRoute, search?: string) => void;
}

export function CliAccountsPage({ onNavigate }: CliAccountsPageProps = {}) {
  const [clis, setClis] = useState<CliToolInfo[]>([]);
  const [accounts, setAccounts] = useState<CliAccountItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offline, setOffline] = useState<OfflineState | null>(null);
  const [notice, setNotice] = useState<NoticeBanner | null>(null);
  const [driverFilter, setDriverFilter] = useState<DriverFilter>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [startingDriver, setStartingDriver] = useState<CliDriverId | null>(null);
  const [signingInDriver, setSigningInDriver] = useState<CliDriverId | null>(null);
  const [installDrawerTarget, setInstallDrawerTarget] = useState<ActiveInstallDrawerTarget | null>(
    null,
  );
  const [loginTarget, setLoginTarget] = useState<ActiveLoginTarget | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement | null>(null);

  const [checkingAccountId, setCheckingAccountId] = useState<string | null>(null);
  const [togglingAccountId, setTogglingAccountId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CliAccountItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  const clisRef = useRef(clis);
  clisRef.current = clis;

  const loadData = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; signal?: AbortSignal }) => {
      const isForce = options?.forceRefresh === true;
      const isSilent = options?.silent === true;
      const signal = options?.signal;
      if (isForce) {
        setRefreshing(true);
        setNotice(null);
      } else if (!isSilent) {
        setLoading(true);
        setNotice(null);
      }

      try {
        const [cliRes, accountRes] = await Promise.all([
          isForce ? refreshCliTools(signal) : listCliTools(signal),
          listCliAccounts(undefined, signal),
        ]);
        if (signal?.aborted) {
          return;
        }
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

  // Close the quick-pick "Add account" popover on outside click or Escape.
  useEffect(() => {
    if (!addMenuOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(event.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAddMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [addMenuOpen]);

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

  const installedClis = useMemo(
    () => clis.filter((cli) => cli.status === 'detected' && !cli.disabled),
    [clis],
  );

  const filteredAccounts = useMemo(() => {
    if (driverFilter === 'all') {
      return accounts;
    }
    return accounts.filter((acc) => acc.driver === driverFilter);
  }, [accounts, driverFilter]);

  const selectedInstalledCli = useMemo(
    () =>
      driverFilter === 'all'
        ? null
        : (installedClis.find((cli) => cli.driver === driverFilter) ?? null),
    [driverFilter, installedClis],
  );

  const singleQuickAddCli =
    selectedInstalledCli ?? (installedClis.length === 1 ? (installedClis[0] ?? null) : null);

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
    void loadData({ silent: true });
  }, [loadData]);

  const handleUseInAlias = useCallback(
    (modelString: string) => {
      onNavigate?.('providers', buildUseInAliasSearch(modelString));
    },
    [onNavigate],
  );

  // 1-click sign-in: auto-generates a unique label, creates the profile silently,
  // and opens LoginAccountModal right away.
  const handleQuickSignIn = useCallback(
    async (cli: CliToolInfo) => {
      if (signingInDriver || cli.status !== 'detected' || cli.disabled) {
        return;
      }
      setAddMenuOpen(false);
      setSigningInDriver(cli.driver);
      setNotice(null);

      const attemptedLabels = new Set<string>();
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const label = generateNextAccountLabel(cli.driver, accountsRef.current, attemptedLabels);
          try {
            const created = await createCliAccount({ driver: cli.driver, label });
            setLoginTarget({
              account: created,
              displayName: cli.displayName,
              autoCreated: true,
            });
            return;
          } catch (error) {
            if (error instanceof ApiError && error.status === 409) {
              attemptedLabels.add(label);
              continue;
            }
            throw error;
          }
        }
        setNotice({
          variant: 'error',
          message: `Could not allocate an account name for ${cli.displayName}. Please try again.`,
        });
      } catch (error) {
        setNotice({
          variant: 'error',
          message: error instanceof ApiError ? error.message : 'Failed to start sign-in.',
        });
      } finally {
        setSigningInDriver(null);
      }
    },
    [signingInDriver],
  );

  const handleOpenExistingLogin = useCallback((account: CliAccountItem) => {
    const cli = clisRef.current.find((item) => item.driver === account.driver);
    setLoginTarget({
      account,
      displayName: cli?.displayName ?? account.driver,
      autoCreated: false,
    });
  }, []);

  const handleLoginAuthenticated = useCallback(
    (authenticatedAccount: CliAccountItem) => {
      const cli = clisRef.current.find((item) => item.driver === authenticatedAccount.driver);
      const displayName = cli?.displayName ?? authenticatedAccount.driver;
      setNotice({
        variant: 'success',
        message: `Signed in to ${displayName} (${authenticatedAccount.label}).`,
      });
      void loadData({ silent: true });
    },
    [loadData],
  );

  const handleCloseLoginModal = useCallback(
    (result: { authenticated: boolean }) => {
      const current = loginTarget;
      setLoginTarget(null);
      if (!current) {
        return;
      }

      if (current.autoCreated && !result.authenticated) {
        // Clean up unused pending auto-created account so no orphan Pending row clutters the list.
        setAccounts((prev) => prev.filter((item) => item.id !== current.account.id));
        void deleteCliAccount(current.account.id)
          .catch(() => {})
          .finally(() => {
            void loadData({ silent: true });
          });
      } else if (!current.autoCreated) {
        void loadData({ silent: true });
      }
    },
    [loginTarget, loadData],
  );

  const handleRenameAccount = useCallback(
    async (account: CliAccountItem, nextLabel: string): Promise<string | null> => {
      try {
        const updated = await patchCliAccount(account.id, { label: nextLabel });
        setAccounts((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
        return null;
      } catch (error) {
        return error instanceof ApiError ? error.message : 'Failed to rename account.';
      }
    },
    [],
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
        message: error instanceof ApiError ? error.message : 'Failed to update account.',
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
          ? `${account.label} is signed in and ready.`
          : `${account.label} is not signed in (${result.account.status}).`,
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
      const removedName = `${deleteTarget.driver}@${deleteTarget.label}`;
      setDeleteTarget(null);
      setNotice({
        variant: 'success',
        message: `Removed ${removedName}.`,
      });
      void loadData({ silent: true });
    } catch (error) {
      setNotice({
        variant: 'error',
        message: error instanceof ApiError ? error.message : 'Failed to remove account.',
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
            Install coding CLIs and sign in with one click. Multiple accounts rotate automatically
            when rate-limited.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadData({ forceRefresh: true })}
          disabled={refreshing || loading}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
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
            clis={clis}
            startingDriver={startingDriver}
            signingInDriver={signingInDriver}
            onSignIn={(cli) => void handleQuickSignIn(cli)}
            onInstall={(cli) => void handleInstallCli(cli)}
            onViewJob={handleViewInstallJob}
            onUseInAlias={onNavigate ? handleUseInAlias : undefined}
          />

          <section aria-label="Accounts" className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-2">
                <h2 className="text-sm font-semibold text-[#111827]">Accounts</h2>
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

              {singleQuickAddCli ? (
                <button
                  type="button"
                  onClick={() => void handleQuickSignIn(singleQuickAddCli)}
                  disabled={signingInDriver !== null}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
                >
                  {signingInDriver === singleQuickAddCli.driver ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  <span>Add {singleQuickAddCli.driver} account</span>
                </button>
              ) : installedClis.length > 1 ? (
                <div ref={addMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={addMenuOpen}
                    disabled={signingInDriver !== null}
                    onClick={() => setAddMenuOpen((open) => !open)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
                  >
                    {signingInDriver ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="h-4 w-4" />
                    )}
                    <span>Add account</span>
                    <ChevronDown className="h-3.5 w-3.5 opacity-80" />
                  </button>

                  {addMenuOpen ? (
                    <div
                      role="menu"
                      aria-label="Choose a CLI to sign in"
                      className="absolute right-0 z-20 mt-1.5 w-60 rounded-xl border border-[#e2e6ee] bg-white p-1.5 shadow-lg"
                    >
                      {installedClis.map((cli) => (
                        <button
                          key={cli.driver}
                          type="button"
                          role="menuitem"
                          onClick={() => void handleQuickSignIn(cli)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm text-[#111827] hover:bg-[#eff1f5]"
                        >
                          <span className="truncate font-medium">{cli.displayName}</span>
                          <span className="shrink-0 text-xs text-[#6b7280]">{cli.driver}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            {filteredAccounts.length === 0 ? (
              <EmptyState
                icon={Users}
                title={
                  driverFilter === 'all'
                    ? 'No accounts signed in yet'
                    : `No ${driverFilter} accounts yet`
                }
                description={
                  selectedInstalledCli
                    ? `Sign in to ${selectedInstalledCli.displayName} with one click to add an account.`
                    : installedClis.length > 0
                      ? 'Click Sign in on any installed CLI above, or choose one below to connect an account.'
                      : 'Install a CLI above first, then click Sign in to connect your account.'
                }
                action={
                  selectedInstalledCli ? (
                    <button
                      type="button"
                      onClick={() => void handleQuickSignIn(selectedInstalledCli)}
                      disabled={signingInDriver !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
                    >
                      <LogIn className="h-4 w-4" />
                      <span>Sign in to {selectedInstalledCli.displayName}</span>
                    </button>
                  ) : installedClis.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {installedClis.map((cli) => (
                        <button
                          key={cli.driver}
                          type="button"
                          onClick={() => void handleQuickSignIn(cli)}
                          disabled={signingInDriver !== null}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
                        >
                          <LogIn className="h-3.5 w-3.5" />
                          <span>Sign in to {cli.displayName}</span>
                        </button>
                      ))}
                    </div>
                  ) : undefined
                }
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-[#e2e6ee] bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[740px] border-collapse text-left text-sm">
                    <thead className="bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                      <tr>
                        <th className="px-4 py-2.5">Account</th>
                        <th className="px-4 py-2.5">CLI</th>
                        <th className="px-4 py-2.5">Model ID</th>
                        <th className="px-4 py-2.5">Status</th>
                        <th className="px-4 py-2.5">Enabled</th>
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
                          onRename={handleRenameAccount}
                          onOpenLogin={handleOpenExistingLogin}
                          onCheckStatus={(item) => void handleCheckStatus(item)}
                          onRequestDelete={setDeleteTarget}
                          onUseInAlias={onNavigate ? handleUseInAlias : undefined}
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

      <LoginAccountModal
        target={loginTarget}
        onClose={handleCloseLoginModal}
        onAuthenticated={handleLoginAuthenticated}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={deleteTarget ? `Remove ${deleteTarget.label}?` : 'Remove account?'}
        description={
          deleteTarget
            ? `This signs out ${deleteTarget.driver}@${deleteTarget.label} and removes its local profile.`
            : 'This removes the account and its local profile.'
        }
        confirmLabel="Remove account"
        destructive
        busy={deleting}
      />
    </div>
  );
}
