import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  DollarSign,
  GitBranch,
  KeyRound,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, type BadgeVariant } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import type { NavRoute } from '../components/Shell';
import {
  type CliBridgeCatalogState,
  CliTargetPicker,
} from '../components/providers/CliTargetPicker';
import { PricingTab } from '../components/providers/PricingTab';
import {
  ApiError,
  createAlias,
  createCredential,
  createProvider,
  deleteAlias,
  deleteCredential,
  deleteProvider,
  getPricingOverview,
  listAliases,
  listCliAccounts,
  listCliBridgeModels,
  listCliTools,
  listCredentials,
  listPresets,
  listProviders,
  patchAlias,
  patchCredential,
  patchProvider,
  testCredential,
} from '../lib/api';
import {
  type ProvidersDeepLink,
  isCliBridgeProvider,
  parseCliModelTarget,
  parseProvidersDeepLink,
  suggestAliasNameFromCliModel,
} from '../lib/cli-model-target';
import { formatCooldownRemaining, formatMs } from '../lib/format';
import type {
  AliasItem,
  AliasTarget,
  ConfigSource,
  CredentialItem,
  CredentialTestResult,
  PricingOverview,
  ProviderItem,
  ProviderPreset,
  ProviderType,
} from '../lib/types';

type SubTab = 'providers' | 'credentials' | 'aliases' | 'pricing';

interface HeaderRow {
  rowId: string;
  key: string;
  value: string;
}

interface AliasTargetRow extends AliasTarget {
  rowId: string;
}

let rowSeq = 0;
function nextRowId(prefix: string): string {
  rowSeq += 1;
  return `${prefix}-${rowSeq}`;
}

const SOURCE_BADGE: Record<ConfigSource, { label: string; variant: BadgeVariant }> = {
  yaml: { label: 'YAML', variant: 'neutral' },
  db: { label: 'DB', variant: 'info' },
  override: { label: 'Override', variant: 'warning' },
};

function headersObjectToRows(headers: Record<string, string> | null | undefined): HeaderRow[] {
  if (!headers) {
    return [];
  }
  return Object.entries(headers).map(([key, value]) => ({
    rowId: nextRowId('hdr'),
    key,
    value,
  }));
}

function headerRowsToObject(rows: HeaderRow[]): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key.length > 0) {
      result[key] = row.value.trim();
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

const INITIAL_CLI_CATALOG: CliBridgeCatalogState = {
  loading: false,
  loaded: false,
  offline: false,
  errorMessage: null,
  clis: [],
  accounts: [],
  models: [],
};

export interface ProvidersPageProps {
  onNavigate?: (route: NavRoute, search?: string) => void;
}

export function ProvidersPage({ onNavigate }: ProvidersPageProps = {}) {
  const initialDeepLinkRef = useRef<ProvidersDeepLink | null>(null);
  const deepLinkInitializedRef = useRef(false);
  if (!deepLinkInitializedRef.current) {
    deepLinkInitializedRef.current = true;
    const parsed = parseProvidersDeepLink(window.location.search);
    if (parsed) {
      initialDeepLinkRef.current = parsed;
      window.history.replaceState(null, '', window.location.pathname);
    }
  }

  const [activeTab, setActiveTab] = useState<SubTab>(() => {
    const link = initialDeepLinkRef.current;
    if (link?.tab) {
      return link.tab;
    }
    if (link?.newAliasProvider || link?.newAliasModel) {
      return 'aliases';
    }
    return 'providers';
  });
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [credentials, setCredentials] = useState<CredentialItem[]>([]);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [pricingOverview, setPricingOverview] = useState<PricingOverview | null>(null);
  const [pricingAddTrigger, setPricingAddTrigger] = useState(0);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Provider modals
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  const [providerModalOpen, setProviderModalOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderItem | null>(null);
  const [providerNote, setProviderNote] = useState<string | null>(null);
  const [provId, setProvId] = useState('');
  const [provDisplayName, setProvDisplayName] = useState('');
  const [provType, setProvType] = useState<ProviderType>('openai_compat');
  const [provBaseUrl, setProvBaseUrl] = useState('');
  const [provPresetId, setProvPresetId] = useState<string | null>(null);
  const [provTimeoutMs, setProvTimeoutMs] = useState('');
  const [provSupportsUsage, setProvSupportsUsage] = useState(true);
  const [provIsActive, setProvIsActive] = useState(true);
  const [provHeaders, setProvHeaders] = useState<HeaderRow[]>([]);
  const [provError, setProvError] = useState<string | null>(null);
  const [provSaving, setProvSaving] = useState(false);

  // Provider delete & 409 conflict
  const [deleteProvTarget, setDeleteProvTarget] = useState<ProviderItem | null>(null);
  const [deleteProvConflictAliases, setDeleteProvConflictAliases] = useState<string[] | null>(null);
  const [deleteProvBusy, setDeleteProvBusy] = useState(false);

  // Credential state
  const [credFilterProvider, setCredFilterProvider] = useState('');
  const [addCredOpen, setAddCredOpen] = useState(false);
  const [credProviderId, setCredProviderId] = useState('');
  const [credLabel, setCredLabel] = useState('');
  const [credApiKey, setCredApiKey] = useState('');
  const [credIsActive, setCredIsActive] = useState(true);
  const [credError, setCredError] = useState<string | null>(null);
  const [credSaving, setCredSaving] = useState(false);

  const [rotateTarget, setRotateTarget] = useState<CredentialItem | null>(null);
  const [rotateApiKey, setRotateApiKey] = useState('');
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);

  const [deleteCredTarget, setDeleteCredTarget] = useState<CredentialItem | null>(null);
  const [deleteCredBusy, setDeleteCredBusy] = useState(false);

  const [testingCredId, setTestingCredId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, CredentialTestResult>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});

  // Alias modals
  const [aliasModalOpen, setAliasModalOpen] = useState(false);
  const [editingAlias, setEditingAlias] = useState<AliasItem | null>(null);
  const [aliasName, setAliasName] = useState('');
  const [aliasDescription, setAliasDescription] = useState('');
  const [aliasIsActive, setAliasIsActive] = useState(true);
  const [aliasTargets, setAliasTargets] = useState<AliasTargetRow[]>([]);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [aliasSaving, setAliasSaving] = useState(false);
  const [deleteAliasTarget, setDeleteAliasTarget] = useState<AliasItem | null>(null);
  const [deleteAliasBusy, setDeleteAliasBusy] = useState(false);

  // Live CLI Bridge catalog for visual alias target picker
  const [cliCatalog, setCliCatalog] = useState<CliBridgeCatalogState>(INITIAL_CLI_CATALOG);
  const [cliCatalogReloadSeq, setCliCatalogReloadSeq] = useState(0);
  const cliCatalogSessionLoadedRef = useRef(false);
  const lastFetchedReloadSeqRef = useRef(-1);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const [provRes, credRes, aliasRes, presetRes, pricingRes] = await Promise.all([
        listProviders(signal),
        listCredentials(undefined, signal),
        listAliases(signal),
        listPresets(signal),
        getPricingOverview(signal).catch(() => null),
      ]);
      if (signal?.aborted) {
        return;
      }
      setProviders(provRes);
      setCredentials(credRes);
      setAliases(aliasRes);
      setPresets(presetRes);
      setPricingOverview(pricingRes);
      setNowMs(Date.now());

      const pendingLink = initialDeepLinkRef.current;
      if (pendingLink && (pendingLink.newAliasProvider || pendingLink.newAliasModel)) {
        initialDeepLinkRef.current = null;
        const requestedProvider = pendingLink.newAliasProvider ?? 'host-cli-bridge';
        const requestedModel = pendingLink.newAliasModel ?? '';
        const matchedProvider =
          provRes.find((item) => item.id === requestedProvider)?.id ??
          (requestedProvider === 'host-cli-bridge'
            ? provRes.find((item) => isCliBridgeProvider(item.id, item))?.id
            : undefined) ??
          requestedProvider;
        const suggestedAlias = requestedModel
          ? suggestAliasNameFromCliModel(
              requestedModel,
              aliasRes.map((item) => item.alias),
            )
          : '';
        setActiveTab('aliases');
        setEditingAlias(null);
        setAliasName(suggestedAlias);
        setAliasDescription('');
        setAliasIsActive(true);
        setAliasTargets([
          {
            rowId: nextRowId('tgt'),
            provider: matchedProvider,
            model: requestedModel,
          },
        ]);
        setAliasError(null);
        setAliasModalOpen(true);
      }
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to load provider configuration.',
      );
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  // Live 1s countdown ticker only while a credential is actively cooling down or circuit-open
  const hasActiveCooldown = useMemo(
    () =>
      credentials.some(
        (cred) =>
          (cred.cooldownUntil !== null && cred.cooldownUntil > nowMs) ||
          (cred.circuitOpenUntil !== null && cred.circuitOpenUntil > nowMs),
      ),
    [credentials, nowMs],
  );

  useEffect(() => {
    if (!hasActiveCooldown) {
      return;
    }
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveCooldown]);

  const activeProviders = useMemo(() => providers.filter((item) => item.isActive), [providers]);

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderItem>();
    for (const item of providers) {
      map.set(item.id, item);
    }
    return map;
  }, [providers]);

  const hasCliBridgeTarget = useMemo(
    () =>
      aliasTargets.some((target) =>
        isCliBridgeProvider(target.provider, providerMap.get(target.provider)),
      ),
    [aliasTargets, providerMap],
  );

  // Reset live CLI catalog session flag when the Alias modal closes so next open fetches fresh data.
  useEffect(() => {
    if (!aliasModalOpen) {
      cliCatalogSessionLoadedRef.current = false;
      lastFetchedReloadSeqRef.current = -1;
    }
  }, [aliasModalOpen]);

  // Fetch /clis, /accounts, /models in parallel once per Alias modal open when a CLI Bridge target is present.
  useEffect(() => {
    if (!aliasModalOpen || !hasCliBridgeTarget) {
      return;
    }
    if (
      cliCatalogSessionLoadedRef.current &&
      lastFetchedReloadSeqRef.current === cliCatalogReloadSeq
    ) {
      return;
    }
    cliCatalogSessionLoadedRef.current = true;
    lastFetchedReloadSeqRef.current = cliCatalogReloadSeq;
    const controller = new AbortController();
    let completed = false;

    setCliCatalog((prev) => ({
      ...prev,
      loading: true,
      errorMessage: null,
    }));

    void (async () => {
      const [clisResult, accountsResult, modelsResult] = await Promise.allSettled([
        listCliTools(controller.signal),
        listCliAccounts(undefined, controller.signal),
        listCliBridgeModels(controller.signal),
      ]);

      if (controller.signal.aborted) {
        return;
      }

      completed = true;
      const rejectedErrors = [clisResult, accountsResult, modelsResult]
        .filter((res): res is PromiseRejectedResult => res.status === 'rejected')
        .map((res) => res.reason);

      const offlineError = rejectedErrors.find(
        (err) => err instanceof ApiError && err.status === 503 && err.code === 'cli_bridge_offline',
      );
      const coreOffline =
        Boolean(offlineError) ||
        (clisResult.status === 'rejected' && accountsResult.status === 'rejected');

      setCliCatalog({
        loading: false,
        loaded: true,
        offline: coreOffline,
        errorMessage: coreOffline
          ? offlineError instanceof ApiError
            ? offlineError.message
            : 'Host CLI Bridge is offline — enter target string manually.'
          : null,
        clis: clisResult.status === 'fulfilled' ? clisResult.value.clis : [],
        accounts: accountsResult.status === 'fulfilled' ? accountsResult.value : [],
        models: modelsResult.status === 'fulfilled' ? modelsResult.value.models : [],
      });
    })();

    return () => {
      controller.abort();
      if (!completed) {
        cliCatalogSessionLoadedRef.current = false;
        lastFetchedReloadSeqRef.current = -1;
      }
    };
  }, [aliasModalOpen, hasCliBridgeTarget, cliCatalogReloadSeq]);

  const handleRetryCliCatalog = useCallback(() => {
    cliCatalogSessionLoadedRef.current = false;
    setCliCatalogReloadSeq((seq) => seq + 1);
  }, []);

  const handleNavigateCliAccounts = useCallback(() => {
    setAliasModalOpen(false);
    onNavigate?.('cli-accounts');
  }, [onNavigate]);

  const filteredCredentials = useMemo(() => {
    if (!credFilterProvider) {
      return credentials;
    }
    return credentials.filter((item) => item.providerId === credFilterProvider);
  }, [credentials, credFilterProvider]);

  // Provider handlers
  const openCustomProviderModal = () => {
    setEditingProvider(null);
    setProviderNote(null);
    setProvId('');
    setProvDisplayName('');
    setProvType('openai_compat');
    setProvBaseUrl('https://');
    setProvPresetId(null);
    setProvTimeoutMs('');
    setProvSupportsUsage(true);
    setProvIsActive(true);
    setProvHeaders([]);
    setProvError(null);
    setProviderModalOpen(true);
  };

  const selectPreset = (preset: ProviderPreset) => {
    setPresetPickerOpen(false);
    setEditingProvider(null);
    setProviderNote(preset.note ?? null);
    setProvId(preset.id);
    setProvDisplayName(preset.displayName);
    setProvType(preset.type);
    setProvBaseUrl(preset.baseUrl);
    setProvPresetId(preset.id);
    setProvTimeoutMs(preset.timeoutMs !== undefined ? String(preset.timeoutMs) : '');
    setProvSupportsUsage(preset.supportsStreamIncludeUsage);
    setProvIsActive(true);
    setProvHeaders(headersObjectToRows(preset.defaultHeaders));
    setProvError(null);
    setProviderModalOpen(true);
  };

  const openEditProviderModal = (provider: ProviderItem) => {
    setEditingProvider(provider);
    setProviderNote(null);
    setProvId(provider.id);
    setProvDisplayName(provider.displayName);
    setProvType(provider.type);
    setProvBaseUrl(provider.baseUrl);
    setProvPresetId(provider.presetId);
    setProvTimeoutMs(provider.timeoutMs !== null ? String(provider.timeoutMs) : '');
    setProvSupportsUsage(provider.supportsStreamIncludeUsage);
    setProvIsActive(provider.isActive);
    setProvHeaders(headersObjectToRows(provider.defaultHeaders));
    setProvError(null);
    setProviderModalOpen(true);
  };

  const handleSaveProvider = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const id = provId.trim();
    const displayName = provDisplayName.trim();
    const baseUrl = provBaseUrl.trim();
    if (!id || !displayName || !baseUrl) {
      setProvError('Provider ID, display name, and base URL are required.');
      return;
    }

    let parsedTimeoutMs: number | null = null;
    const trimmedTimeout = provTimeoutMs.trim();
    if (trimmedTimeout.length > 0) {
      if (!/^\d+$/.test(trimmedTimeout)) {
        setProvError('First-byte timeout must be a whole number in milliseconds (1000–600000).');
        return;
      }
      const num = Number.parseInt(trimmedTimeout, 10);
      if (!Number.isSafeInteger(num) || num < 1000 || num > 600000) {
        setProvError('First-byte timeout must be between 1000 and 600000 ms.');
        return;
      }
      parsedTimeoutMs = num;
    }

    setProvSaving(true);
    setProvError(null);
    try {
      const headersObj = headerRowsToObject(provHeaders);
      if (editingProvider) {
        await patchProvider(editingProvider.id, {
          displayName,
          type: provType,
          baseUrl,
          defaultHeaders: headersObj,
          supportsStreamIncludeUsage: provSupportsUsage,
          timeoutMs: parsedTimeoutMs,
          isActive: provIsActive,
        });
      } else {
        await createProvider({
          id,
          displayName,
          type: provType,
          baseUrl,
          defaultHeaders: headersObj,
          supportsStreamIncludeUsage: provSupportsUsage,
          timeoutMs: parsedTimeoutMs,
          presetId: provPresetId,
          isActive: provIsActive,
        });
      }
      setProviderModalOpen(false);
      await loadAll();
    } catch (error) {
      setProvError(error instanceof ApiError ? error.message : 'Failed to save provider.');
    } finally {
      setProvSaving(false);
    }
  };

  const handleToggleProviderActive = async (provider: ProviderItem) => {
    try {
      await patchProvider(provider.id, { isActive: !provider.isActive });
      await loadAll();
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to toggle provider state.',
      );
    }
  };

  const handleConfirmDeleteProvider = async (force: boolean) => {
    if (!deleteProvTarget) {
      return;
    }
    setDeleteProvBusy(true);
    try {
      await deleteProvider(deleteProvTarget.id, { force });
      setDeleteProvTarget(null);
      setDeleteProvConflictAliases(null);
      await loadAll();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setDeleteProvConflictAliases(error.dependentAliases ?? []);
      } else {
        setErrorMessage(error instanceof ApiError ? error.message : 'Failed to delete provider.');
        setDeleteProvTarget(null);
        setDeleteProvConflictAliases(null);
      }
    } finally {
      setDeleteProvBusy(false);
    }
  };

  // Credential handlers
  const openAddCredentialModal = () => {
    setCredProviderId(credFilterProvider || providers[0]?.id || '');
    setCredLabel('');
    setCredApiKey('');
    setCredIsActive(true);
    setCredError(null);
    setAddCredOpen(true);
  };

  const handleCreateCredential = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!credProviderId || !credLabel.trim() || !credApiKey.trim()) {
      setCredError('Provider, label, and API key are required.');
      return;
    }
    setCredSaving(true);
    setCredError(null);
    try {
      await createCredential({
        providerId: credProviderId,
        label: credLabel.trim(),
        apiKey: credApiKey.trim(),
        isActive: credIsActive,
      });
      setAddCredOpen(false);
      await loadAll();
    } catch (error) {
      setCredError(error instanceof ApiError ? error.message : 'Failed to save credential.');
    } finally {
      setCredSaving(false);
    }
  };

  const handleRotateCredential = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rotateTarget || !rotateApiKey.trim()) {
      setRotateError('Enter the new upstream API key.');
      return;
    }
    setRotating(true);
    setRotateError(null);
    try {
      if (rotateTarget.source === 'yaml') {
        await createCredential({
          providerId: rotateTarget.providerId,
          label: rotateTarget.label,
          apiKey: rotateApiKey.trim(),
          isActive: true,
        });
      } else {
        await patchCredential(rotateTarget.id, { apiKey: rotateApiKey.trim() });
      }
      setRotateTarget(null);
      setRotateApiKey('');
      await loadAll();
    } catch (error) {
      setRotateError(error instanceof ApiError ? error.message : 'Failed to rotate key.');
    } finally {
      setRotating(false);
    }
  };

  const handleToggleCredentialActive = async (cred: CredentialItem) => {
    try {
      if (cred.source === 'yaml') {
        setErrorMessage(
          'YAML credentials are read-only. Use Rotate to create an editable DB override.',
        );
        return;
      }
      await patchCredential(cred.id, { isActive: !cred.isActive });
      await loadAll();
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to update credential status.',
      );
    }
  };

  const handleDeleteCredential = async () => {
    if (!deleteCredTarget) {
      return;
    }
    setDeleteCredBusy(true);
    try {
      await deleteCredential(deleteCredTarget.id);
      setDeleteCredTarget(null);
      await loadAll();
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to delete credential.');
      setDeleteCredTarget(null);
    } finally {
      setDeleteCredBusy(false);
    }
  };

  const handleTestCredential = async (cred: CredentialItem) => {
    setTestingCredId(cred.id);
    setTestErrors((prev) => {
      const next = { ...prev };
      delete next[cred.id];
      return next;
    });
    try {
      const result = await testCredential(cred.id);
      setTestResults((prev) => ({ ...prev, [cred.id]: result }));
    } catch (error) {
      setTestErrors((prev) => ({
        ...prev,
        [cred.id]: error instanceof ApiError ? error.message : 'Credential test failed.',
      }));
    } finally {
      setTestingCredId(null);
    }
  };

  // Alias handlers
  const openCreateAliasModal = () => {
    const defaultProvider = activeProviders[0]?.id ?? '';
    setEditingAlias(null);
    setAliasName('');
    setAliasDescription('');
    setAliasIsActive(true);
    setAliasTargets(
      defaultProvider ? [{ rowId: nextRowId('tgt'), provider: defaultProvider, model: '' }] : [],
    );
    setAliasError(null);
    setAliasModalOpen(true);
  };

  const openEditAliasModal = (alias: AliasItem) => {
    setEditingAlias(alias);
    setAliasName(alias.alias);
    setAliasDescription(alias.description ?? '');
    setAliasIsActive(alias.isActive);
    setAliasTargets(alias.targets.map((target) => ({ rowId: nextRowId('tgt'), ...target })));
    setAliasError(null);
    setAliasModalOpen(true);
  };

  const moveAliasTarget = (index: number, direction: -1 | 1) => {
    setAliasTargets((prev) => {
      const nextIdx = index + direction;
      if (nextIdx < 0 || nextIdx >= prev.length) {
        return prev;
      }
      const copy = [...prev];
      const current = copy[index];
      const neighbor = copy[nextIdx];
      if (!current || !neighbor) {
        return prev;
      }
      copy[index] = neighbor;
      copy[nextIdx] = current;
      return copy;
    });
  };

  const handleSaveAlias = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanedName = aliasName.trim();
    const cleanedTargets = aliasTargets
      .map((target) => ({ provider: target.provider.trim(), model: target.model.trim() }))
      .filter((target) => target.provider.length > 0 && target.model.length > 0);

    if (!cleanedName) {
      setAliasError('Alias name is required.');
      return;
    }
    if (cleanedTargets.length === 0) {
      setAliasError('Add at least one valid fallback target with provider and model.');
      return;
    }

    setAliasSaving(true);
    setAliasError(null);
    try {
      if (editingAlias) {
        await patchAlias(editingAlias.alias, {
          targets: cleanedTargets,
          description: aliasDescription.trim() || null,
          isActive: aliasIsActive,
        });
      } else {
        await createAlias({
          alias: cleanedName,
          targets: cleanedTargets,
          description: aliasDescription.trim() || null,
          isActive: aliasIsActive,
        });
      }
      setAliasModalOpen(false);
      await loadAll();
    } catch (error) {
      setAliasError(error instanceof ApiError ? error.message : 'Failed to save model alias.');
    } finally {
      setAliasSaving(false);
    }
  };

  const handleToggleAliasActive = async (alias: AliasItem) => {
    try {
      await patchAlias(alias.alias, { isActive: !alias.isActive });
      await loadAll();
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to toggle alias state.');
    }
  };

  const handleDeleteAlias = async () => {
    if (!deleteAliasTarget) {
      return;
    }
    setDeleteAliasBusy(true);
    try {
      await deleteAlias(deleteAliasTarget.alias);
      setDeleteAliasTarget(null);
      await loadAll();
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to delete alias.');
      setDeleteAliasTarget(null);
    } finally {
      setDeleteAliasBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">
            Providers and routing
          </h1>
          <p className="mt-1 text-sm text-[#4b5563]">
            Manage dynamic providers, encrypted upstream API keys, and ordered fallback aliases with
            zero-restart hot reload.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 self-start rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50 sm:self-auto"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Sub-tabs */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-b border-[#e2e6ee]">
        <div className="flex gap-1" role="tablist" aria-label="Configuration sections">
          {(
            [
              { id: 'providers', label: 'Providers', count: providers.length, icon: Server },
              {
                id: 'credentials',
                label: 'Upstream keys',
                count: credentials.length,
                icon: KeyRound,
              },
              { id: 'aliases', label: 'Model aliases', count: aliases.length, icon: GitBranch },
              {
                id: 'pricing',
                label: 'Pricing',
                count: pricingOverview?.effective.length ?? 0,
                icon: DollarSign,
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`relative inline-flex items-center gap-2 px-3.5 py-2.5 text-sm font-medium transition-colors ${
                  active ? 'text-[#1d4ed8]' : 'text-[#4b5563] hover:text-[#111827]'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{tab.label}</span>
                <span className="tabular-nums-strict rounded bg-[#eff1f5] px-1.5 py-0.5 text-[11px] text-[#4b5563]">
                  {tab.count}
                </span>
                {active ? (
                  <span className="absolute inset-x-0 bottom-0 h-[2px] bg-[#1d4ed8]" />
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="pb-2 flex flex-wrap items-center gap-2">
          {activeTab === 'providers' ? (
            <>
              <button
                type="button"
                onClick={() => setPresetPickerOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e40af]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Add from preset
              </button>
              <button
                type="button"
                onClick={openCustomProviderModal}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
              >
                <Plus className="h-3.5 w-3.5" />
                Custom provider
              </button>
            </>
          ) : activeTab === 'credentials' ? (
            <>
              <select
                aria-label="Filter keys by provider"
                value={credFilterProvider}
                onChange={(event) => setCredFilterProvider(event.target.value)}
                className="rounded-lg border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs font-medium text-[#111827]"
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
                onClick={openAddCredentialModal}
                disabled={providers.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Add key
              </button>
            </>
          ) : activeTab === 'aliases' ? (
            <button
              type="button"
              onClick={openCreateAliasModal}
              disabled={activeProviders.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              Create alias
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setPricingAddTrigger((prev) => prev + 1)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1e40af]"
            >
              <Plus className="h-3.5 w-3.5" />
              Add pricing rule
            </button>
          )}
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

      {/* TAB 1: Providers */}
      {activeTab === 'providers' ? (
        <div className="mt-5">
          {loading && providers.length === 0 ? (
            <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
              Loading providers...
            </div>
          ) : providers.length === 0 ? (
            <EmptyState
              icon={Server}
              title="No providers configured"
              description="Start from a preset like OpenCode Zen, OpenRouter, Anthropic, Gemini, or Ollama — or add a custom OpenAI-compatible bridge."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPresetPickerOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
                  >
                    <Sparkles className="h-4 w-4" />
                    Add from preset
                  </button>
                  <button
                    type="button"
                    onClick={openCustomProviderModal}
                    className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
                  >
                    Custom provider
                  </button>
                </div>
              }
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
              <table className="w-full min-w-[820px] text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                    <th className="px-4 py-3">Provider</th>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">Base URL</th>
                    <th className="px-4 py-3">Source</th>
                    <th className="px-4 py-3">Keys</th>
                    <th className="px-4 py-3">Aliases</th>
                    <th className="px-4 py-3">Active</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e2e6ee]">
                  {providers.map((provider) => {
                    const src = SOURCE_BADGE[provider.source];
                    return (
                      <tr key={provider.id} className="hover:bg-[#f7f8fa]">
                        <td className="px-4 py-3">
                          <div className="font-medium text-[#111827]">{provider.displayName}</div>
                          <div className="font-mono-code text-xs text-[#6b7280]">{provider.id}</div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-mono-code rounded bg-[#eff1f5] px-1.5 py-0.5 text-[11px] text-[#111827]">
                            {provider.type}
                          </span>
                        </td>
                        <td className="font-mono-code max-w-[260px] truncate px-4 py-3 text-xs text-[#4b5563]">
                          {provider.baseUrl}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={src.variant}>{src.label}</Badge>
                        </td>
                        <td className="tabular-nums-strict px-4 py-3 text-xs">
                          <span
                            className={
                              provider.healthyKeyCount > 0
                                ? 'font-medium text-[#047857]'
                                : 'text-[#b45309]'
                            }
                          >
                            {provider.healthyKeyCount}
                          </span>
                          <span className="text-[#6b7280]">
                            {' '}
                            / {provider.activeKeyCount} healthy
                          </span>
                        </td>
                        <td className="px-4 py-3 text-xs text-[#4b5563]">
                          {provider.referencedByAliases.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {provider.referencedByAliases.slice(0, 3).map((alias) => (
                                <span
                                  key={alias}
                                  className="font-mono-code rounded bg-[#eff1f5] px-1.5 py-0.5 text-[11px]"
                                >
                                  {alias}
                                </span>
                              ))}
                              {provider.referencedByAliases.length > 3 ? (
                                <span className="text-[11px] text-[#6b7280]">
                                  +{provider.referencedByAliases.length - 3}
                                </span>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-[#6b7280]">None</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={provider.isActive}
                            aria-label={`Toggle ${provider.displayName}`}
                            onClick={() => void handleToggleProviderActive(provider)}
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                              provider.isActive ? 'bg-[#1d4ed8]' : 'bg-[#cbd2df]'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                                provider.isActive ? 'translate-x-4.5' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditProviderModal(provider)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </button>
                            {provider.source !== 'yaml' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setDeleteProvConflictAliases(null);
                                  setDeleteProvTarget(provider);
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {provider.source === 'override' ? 'Revert' : 'Delete'}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* TAB 2: Upstream Keys */}
      {activeTab === 'credentials' ? (
        <div className="mt-5">
          {loading && credentials.length === 0 ? (
            <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
              Loading upstream keys...
            </div>
          ) : filteredCredentials.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title="No upstream API keys yet"
              description={
                providers.length === 0
                  ? 'Add a provider first, then attach one or more AES-256-GCM encrypted API keys.'
                  : 'Add an upstream key so the KeyPool can route traffic and rotate keys automatically on 429 or 5xx.'
              }
              action={
                providers.length > 0 ? (
                  <button
                    type="button"
                    onClick={openAddCredentialModal}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
                  >
                    <Plus className="h-4 w-4" />
                    Add key
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setActiveTab('providers')}
                    className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
                  >
                    Go to providers
                  </button>
                )
              }
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
              <table className="w-full min-w-[880px] text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                    <th className="px-4 py-3">Provider</th>
                    <th className="px-4 py-3">Label</th>
                    <th className="px-4 py-3">Key hint</th>
                    <th className="px-4 py-3">Source</th>
                    <th className="px-4 py-3">Pool health</th>
                    <th className="px-4 py-3">Active</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e2e6ee]">
                  {filteredCredentials.map((cred) => {
                    const src = SOURCE_BADGE[cred.source];
                    const prov = providerMap.get(cred.providerId);
                    const testResult = testResults[cred.id];
                    const testError = testErrors[cred.id];
                    const isTesting = testingCredId === cred.id;

                    let healthNode = <Badge variant="success">Healthy</Badge>;
                    if (!cred.isActive || cred.status === 'disabled') {
                      healthNode = <Badge variant="neutral">Disabled</Badge>;
                    } else if (cred.status === 'circuit_open') {
                      const rem = formatCooldownRemaining(cred.circuitOpenUntil, nowMs);
                      healthNode = (
                        <Badge variant="danger">Circuit open{rem ? ` ${rem}` : ''}</Badge>
                      );
                    } else if (cred.status === 'cooldown') {
                      const rem = formatCooldownRemaining(cred.cooldownUntil, nowMs);
                      healthNode = <Badge variant="warning">Cooldown{rem ? ` ${rem}` : ''}</Badge>;
                    }

                    return (
                      <tr key={cred.id} className="align-top hover:bg-[#f7f8fa]">
                        <td className="px-4 py-3">
                          <div className="font-medium text-[#111827]">
                            {prov?.displayName ?? cred.providerId}
                          </div>
                          <div className="font-mono-code text-xs text-[#6b7280]">
                            {cred.providerId}
                          </div>
                        </td>
                        <td className="font-mono-code px-4 py-3 text-xs font-medium text-[#111827]">
                          {cred.label}
                        </td>
                        <td className="font-mono-code px-4 py-3 text-xs text-[#4b5563]">
                          {cred.keyHint || '****'}
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={src.variant}>{src.label}</Badge>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {healthNode}
                            {cred.consecutiveErrors > 0 ? (
                              <span className="tabular-nums-strict text-[11px] text-[#b91c1c]">
                                Errors: {cred.consecutiveErrors}
                              </span>
                            ) : null}
                          </div>
                          {cred.lastFailureReason ? (
                            <div className="mt-1 text-[11px] text-[#6b7280]">
                              Last: {cred.lastFailureReason}
                              {cred.lastErrorCode ? ` (${cred.lastErrorCode})` : ''}
                            </div>
                          ) : null}
                          {testResult ? (
                            <div
                              className={`mt-1.5 inline-flex flex-wrap items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                                testResult.ok
                                  ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#047857]'
                                  : 'border-[#fecaca] bg-[#fef2f2] text-[#b91c1c]'
                              }`}
                            >
                              {testResult.ok ? (
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                              ) : (
                                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                              )}
                              <span className="tabular-nums-strict font-medium">
                                HTTP {testResult.statusCode}
                              </span>
                              <span className="tabular-nums-strict">
                                {formatMs(testResult.latencyMs)}
                              </span>
                              {testResult.modelsCount !== undefined ? (
                                <span className="tabular-nums-strict">
                                  {testResult.modelsCount} models
                                </span>
                              ) : null}
                              {!testResult.ok ? <span>{testResult.message}</span> : null}
                            </div>
                          ) : null}
                          {testError ? (
                            <div className="mt-1.5 text-[11px] text-[#b91c1c]">{testError}</div>
                          ) : null}
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={cred.isActive}
                            disabled={cred.source === 'yaml'}
                            title={
                              cred.source === 'yaml'
                                ? 'YAML key is read-only; rotate to override in DB'
                                : undefined
                            }
                            aria-label={`Toggle key ${cred.label}`}
                            onClick={() => void handleToggleCredentialActive(cred)}
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${
                              cred.isActive ? 'bg-[#1d4ed8]' : 'bg-[#cbd2df]'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                                cred.isActive ? 'translate-x-4.5' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex flex-wrap justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isTesting}
                              onClick={() => void handleTestCredential(cred)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
                            >
                              <Play className="h-3 w-3" />
                              {isTesting ? 'Testing...' : 'Test key'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRotateTarget(cred);
                                setRotateApiKey('');
                                setRotateError(null);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Rotate
                            </button>
                            {cred.source !== 'yaml' ? (
                              <button
                                type="button"
                                onClick={() => setDeleteCredTarget(cred)}
                                className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                              >
                                <Trash2 className="h-3 w-3" />
                                {cred.source === 'override' ? 'Revert' : 'Delete'}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* TAB 3: Model Aliases */}
      {activeTab === 'aliases' ? (
        <div className="mt-5">
          {loading && aliases.length === 0 ? (
            <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
              Loading model aliases...
            </div>
          ) : aliases.length === 0 ? (
            <EmptyState
              icon={GitBranch}
              title="No model aliases configured"
              description="Map friendly names like smart, code, or claude-sonnet-4-5 to ordered fallback chains across providers."
              action={
                activeProviders.length > 0 ? (
                  <button
                    type="button"
                    onClick={openCreateAliasModal}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
                  >
                    <Plus className="h-4 w-4" />
                    Create alias
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setActiveTab('providers')}
                    className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
                  >
                    Add a provider first
                  </button>
                )
              }
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
              <table className="w-full min-w-[780px] text-left text-sm">
                <thead>
                  <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                    <th className="px-4 py-3">Alias</th>
                    <th className="px-4 py-3">Ordered fallback chain</th>
                    <th className="px-4 py-3">Source</th>
                    <th className="px-4 py-3">Active</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e2e6ee]">
                  {aliases.map((alias) => {
                    const src = SOURCE_BADGE[alias.source];
                    return (
                      <tr key={alias.alias} className="align-top hover:bg-[#f7f8fa]">
                        <td className="px-4 py-3">
                          <div className="font-mono-code text-xs font-semibold text-[#111827]">
                            {alias.alias}
                          </div>
                          {alias.description ? (
                            <div className="mt-0.5 max-w-[220px] text-xs text-[#6b7280]">
                              {alias.description}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-4 py-3">
                          <ol className="space-y-1">
                            {alias.targets.map((target, idx) => (
                              <li
                                key={`${target.provider}:${target.model}:${idx + 1}`}
                                className="flex items-center gap-2 text-xs"
                              >
                                <span className="tabular-nums-strict inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-[#eff1f5] text-[10px] font-semibold text-[#4b5563]">
                                  {idx + 1}
                                </span>
                                <span className="font-mono-code text-[#111827]">
                                  {target.provider}
                                  <span className="text-[#6b7280]"> / </span>
                                  {target.model}
                                </span>
                              </li>
                            ))}
                          </ol>
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={src.variant}>{src.label}</Badge>
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={alias.isActive}
                            aria-label={`Toggle alias ${alias.alias}`}
                            onClick={() => void handleToggleAliasActive(alias)}
                            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                              alias.isActive ? 'bg-[#1d4ed8]' : 'bg-[#cbd2df]'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                                alias.isActive ? 'translate-x-4.5' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditAliasModal(alias)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </button>
                            {alias.source !== 'yaml' ? (
                              <button
                                type="button"
                                onClick={() => setDeleteAliasTarget(alias)}
                                className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                {alias.source === 'override' ? 'Revert' : 'Delete'}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {activeTab === 'pricing' ? (
        <PricingTab
          overview={pricingOverview}
          loading={loading}
          providerIds={providers.map((item) => item.id)}
          onChanged={() => loadAll()}
          externalAddTrigger={pricingAddTrigger}
        />
      ) : null}

      {/* Preset Picker Modal */}
      <Modal
        open={presetPickerOpen}
        onClose={() => setPresetPickerOpen(false)}
        title="Add provider from preset"
        description="Choose a preconfigured official API or host bridge template. You can customize every field before saving."
        size="xl"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => selectPreset(preset)}
              className="flex flex-col items-start rounded-lg border border-[#e2e6ee] bg-white p-3.5 text-left transition-colors hover:border-[#1d4ed8] hover:bg-[#eff6ff]"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#111827]">{preset.displayName}</span>
                <span className="font-mono-code rounded bg-[#eff1f5] px-1.5 py-0.5 text-[11px] text-[#4b5563]">
                  {preset.type}
                </span>
              </div>
              <div className="font-mono-code mt-1.5 w-full truncate text-xs text-[#4b5563]">
                {preset.baseUrl}
              </div>
              {preset.note ? (
                <p className="mt-1.5 text-xs leading-relaxed text-[#6b7280]">{preset.note}</p>
              ) : null}
            </button>
          ))}
        </div>
      </Modal>

      {/* Create / Edit Provider Modal */}
      <Modal
        open={providerModalOpen}
        onClose={() => setProviderModalOpen(false)}
        title={editingProvider ? `Edit provider: ${editingProvider.id}` : 'Configure provider'}
        description={
          editingProvider?.source === 'yaml'
            ? 'Saving creates a live DB override on top of gateway.yaml.'
            : 'Changes reload the runtime snapshot atomically without restarting.'
        }
        size="lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setProviderModalOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="provider-form"
              disabled={provSaving}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {provSaving ? 'Saving...' : editingProvider ? 'Save changes' : 'Save provider'}
            </button>
          </>
        }
      >
        <form id="provider-form" onSubmit={handleSaveProvider} className="space-y-4">
          {providerNote ? (
            <div className="rounded-lg border border-[#bfdbfe] bg-[#eff6ff] px-3.5 py-2.5 text-xs text-[#1e40af]">
              {providerNote}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="prov-id" className="mb-1.5 block text-sm font-medium text-[#111827]">
                Provider ID
              </label>
              <input
                id="prov-id"
                type="text"
                required
                disabled={editingProvider !== null}
                value={provId}
                onChange={(event) => setProvId(event.target.value)}
                placeholder="e.g. opencode-zen"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827] disabled:bg-[#eff1f5]"
              />
            </div>

            <div>
              <label
                htmlFor="prov-display"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Display name
              </label>
              <input
                id="prov-display"
                type="text"
                required
                value={provDisplayName}
                onChange={(event) => setProvDisplayName(event.target.value)}
                placeholder="e.g. OpenCode Zen"
                className="w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label
                htmlFor="prov-type"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Adapter type
              </label>
              <select
                id="prov-type"
                value={provType}
                onChange={(event) => setProvType(event.target.value as ProviderType)}
                className="w-full rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-sm text-[#111827]"
              >
                <option value="openai_compat">openai_compat</option>
                <option value="openai">openai</option>
                <option value="anthropic">anthropic</option>
                <option value="gemini">gemini</option>
              </select>
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="prov-url" className="mb-1.5 block text-sm font-medium text-[#111827]">
                Base URL
              </label>
              <input
                id="prov-url"
                type="url"
                required
                value={provBaseUrl}
                onChange={(event) => setProvBaseUrl(event.target.value)}
                placeholder="https://api.example.com/v1"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="prov-timeout-ms"
              className="mb-1.5 block text-sm font-medium text-[#111827]"
            >
              First-byte timeout (ms)
              <span className="ml-1.5 text-xs font-normal text-[#6b7280]">(optional)</span>
            </label>
            <input
              id="prov-timeout-ms"
              type="number"
              inputMode="numeric"
              min={1000}
              max={600000}
              step={1000}
              value={provTimeoutMs}
              onChange={(event) => setProvTimeoutMs(event.target.value)}
              placeholder={
                provPresetId === 'host-cli-bridge' || provId.trim() === 'host-cli-bridge'
                  ? '120000 (CLI Bridge default)'
                  : '60000 (gateway default)'
              }
              className="font-mono-code tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
            />
            <p className="mt-1 text-xs text-[#6b7280]">
              Headers timeout before first response byte (1,000–600,000 ms). Leave empty to inherit
              the gateway default; active streams are not cut off after first byte.
            </p>
          </div>

          <div className="flex flex-wrap gap-6 pt-1">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-[#111827]">
              <input
                type="checkbox"
                checked={provSupportsUsage}
                onChange={(event) => setProvSupportsUsage(event.target.checked)}
                className="rounded border-[#cbd2df] text-[#1d4ed8]"
              />
              Supports stream_options.include_usage
            </label>

            <label className="flex cursor-pointer items-center gap-2 text-sm text-[#111827]">
              <input
                type="checkbox"
                checked={provIsActive}
                onChange={(event) => setProvIsActive(event.target.checked)}
                className="rounded border-[#cbd2df] text-[#1d4ed8]"
              />
              Active
            </label>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-sm font-medium text-[#111827]">
                Default headers (non-secret)
              </span>
              <button
                type="button"
                onClick={() =>
                  setProvHeaders((prev) => [
                    ...prev,
                    { rowId: nextRowId('hdr'), key: '', value: '' },
                  ])
                }
                className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
              >
                <Plus className="h-3 w-3" />
                Add header
              </button>
            </div>
            {provHeaders.length === 0 ? (
              <p className="text-xs text-[#6b7280]">No extra headers configured.</p>
            ) : (
              <div className="space-y-2">
                {provHeaders.map((row) => (
                  <div key={row.rowId} className="flex gap-2">
                    <input
                      type="text"
                      value={row.key}
                      onChange={(event) =>
                        setProvHeaders((prev) =>
                          prev.map((item) =>
                            item.rowId === row.rowId ? { ...item, key: event.target.value } : item,
                          ),
                        )
                      }
                      placeholder="Header name"
                      className="font-mono-code w-2/5 rounded-md border border-[#cbd2df] px-2.5 py-1.5 text-xs text-[#111827]"
                    />
                    <input
                      type="text"
                      value={row.value}
                      onChange={(event) =>
                        setProvHeaders((prev) =>
                          prev.map((item) =>
                            item.rowId === row.rowId
                              ? { ...item, value: event.target.value }
                              : item,
                          ),
                        )
                      }
                      placeholder="Header value"
                      className="font-mono-code flex-1 rounded-md border border-[#cbd2df] px-2.5 py-1.5 text-xs text-[#111827]"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setProvHeaders((prev) => prev.filter((item) => item.rowId !== row.rowId))
                      }
                      aria-label="Remove header"
                      className="rounded-md border border-[#e2e6ee] px-2 text-[#6b7280] hover:bg-[#fef2f2] hover:text-[#b91c1c]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {provError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {provError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* Delete Provider / 409 Conflict Dialog */}
      <ConfirmDialog
        open={deleteProvTarget !== null}
        onClose={() => {
          setDeleteProvTarget(null);
          setDeleteProvConflictAliases(null);
        }}
        onConfirm={() => void handleConfirmDeleteProvider(deleteProvConflictAliases !== null)}
        title={
          deleteProvConflictAliases !== null
            ? 'Provider is referenced by active aliases'
            : deleteProvTarget?.source === 'override'
              ? 'Revert provider override?'
              : 'Delete provider?'
        }
        description={
          deleteProvConflictAliases !== null
            ? `Deleting "${deleteProvTarget?.id ?? ''}" removes it from active routing even though aliases reference it.`
            : deleteProvTarget?.source === 'override'
              ? `Removes the DB override for "${deleteProvTarget.id}" and restores its gateway.yaml definition.`
              : `Deletes "${deleteProvTarget?.id ?? ''}" and any DB credentials attached to it.`
        }
        confirmLabel={
          deleteProvConflictAliases !== null
            ? 'Delete anyway'
            : deleteProvTarget?.source === 'override'
              ? 'Revert override'
              : 'Delete provider'
        }
        destructive
        busy={deleteProvBusy}
      >
        {deleteProvConflictAliases !== null ? (
          <div className="rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3 text-xs text-[#b45309]">
            <div className="font-medium">Dependent active aliases:</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {deleteProvConflictAliases.map((alias) => (
                <span
                  key={alias}
                  className="font-mono-code rounded bg-white px-2 py-0.5 font-medium text-[#111827] ring-1 ring-[#fde68a]"
                >
                  {alias}
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </ConfirmDialog>

      {/* Add Credential Modal */}
      <Modal
        open={addCredOpen}
        onClose={() => setAddCredOpen(false)}
        title="Add upstream API key"
        description="Encrypted at rest with AES-256-GCM before storage. Never returned in plaintext after saving."
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setAddCredOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-cred-form"
              disabled={credSaving}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {credSaving ? 'Saving...' : 'Save key'}
            </button>
          </>
        }
      >
        <form id="add-cred-form" onSubmit={handleCreateCredential} className="space-y-4">
          <div>
            <label
              htmlFor="cred-provider"
              className="mb-1.5 block text-sm font-medium text-[#111827]"
            >
              Provider
            </label>
            <select
              id="cred-provider"
              required
              value={credProviderId}
              onChange={(event) => setCredProviderId(event.target.value)}
              className="w-full rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-sm text-[#111827]"
            >
              {providers.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.displayName} ({item.id})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="cred-label" className="mb-1.5 block text-sm font-medium text-[#111827]">
              Label
            </label>
            <input
              id="cred-label"
              type="text"
              required
              value={credLabel}
              onChange={(event) => setCredLabel(event.target.value)}
              placeholder="e.g. primary"
              className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
            />
          </div>

          <div>
            <label
              htmlFor="cred-secret"
              className="mb-1.5 block text-sm font-medium text-[#111827]"
            >
              Upstream API key
            </label>
            <input
              id="cred-secret"
              type="password"
              required
              autoComplete="off"
              value={credApiKey}
              onChange={(event) => setCredApiKey(event.target.value)}
              placeholder="sk-..."
              className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-sm text-[#111827]">
            <input
              type="checkbox"
              checked={credIsActive}
              onChange={(event) => setCredIsActive(event.target.checked)}
              className="rounded border-[#cbd2df] text-[#1d4ed8]"
            />
            Active in KeyPool immediately
          </label>

          {credError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {credError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* Rotate Credential Modal */}
      <Modal
        open={rotateTarget !== null}
        onClose={() => setRotateTarget(null)}
        title={`Rotate key: ${rotateTarget?.label ?? ''}`}
        description={
          rotateTarget?.source === 'yaml'
            ? 'Creates a DB override for this YAML key and clears any active cooldown.'
            : 'Replacing the secret automatically resets cooldown and circuit-breaker state for this key.'
        }
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setRotateTarget(null)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="rotate-cred-form"
              disabled={rotating}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {rotating ? 'Rotating...' : 'Rotate key'}
            </button>
          </>
        }
      >
        <form id="rotate-cred-form" onSubmit={handleRotateCredential} className="space-y-4">
          <div>
            <label
              htmlFor="rotate-secret"
              className="mb-1.5 block text-sm font-medium text-[#111827]"
            >
              New API key
            </label>
            <input
              id="rotate-secret"
              type="password"
              required
              autoComplete="off"
              value={rotateApiKey}
              onChange={(event) => setRotateApiKey(event.target.value)}
              placeholder="Paste replacement key"
              className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
            />
          </div>
          {rotateError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {rotateError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* Delete Credential Confirm */}
      <ConfirmDialog
        open={deleteCredTarget !== null}
        onClose={() => setDeleteCredTarget(null)}
        onConfirm={() => void handleDeleteCredential()}
        title={
          deleteCredTarget?.source === 'override' ? 'Revert key override?' : 'Delete upstream key?'
        }
        description={
          deleteCredTarget?.source === 'override'
            ? `Removes the DB override for "${deleteCredTarget.label}" (${deleteCredTarget.keyHint}) and restores its gateway.yaml key for ${deleteCredTarget.providerId}.`
            : deleteCredTarget
              ? `Removes "${deleteCredTarget.label}" (${deleteCredTarget.keyHint}) from ${deleteCredTarget.providerId}.`
              : undefined
        }
        confirmLabel={deleteCredTarget?.source === 'override' ? 'Revert override' : 'Delete key'}
        destructive
        busy={deleteCredBusy}
      />

      {/* Create / Edit Alias Modal */}
      <Modal
        open={aliasModalOpen}
        onClose={() => setAliasModalOpen(false)}
        title={editingAlias ? `Edit alias: ${editingAlias.alias}` : 'Create model alias'}
        description="Targets are tried in top-to-bottom order before the first response byte."
        size="xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setAliasModalOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="alias-form"
              disabled={aliasSaving}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {aliasSaving ? 'Saving...' : editingAlias ? 'Save changes' : 'Create alias'}
            </button>
          </>
        }
      >
        <form id="alias-form" onSubmit={handleSaveAlias} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="alias-name"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Alias name
              </label>
              <input
                id="alias-name"
                type="text"
                required
                disabled={editingAlias !== null}
                value={aliasName}
                onChange={(event) => setAliasName(event.target.value)}
                placeholder="e.g. smart"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827] disabled:bg-[#eff1f5]"
              />
            </div>

            <div>
              <label
                htmlFor="alias-desc"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Description
              </label>
              <input
                id="alias-desc"
                type="text"
                value={aliasDescription}
                onChange={(event) => setAliasDescription(event.target.value)}
                placeholder="Optional note"
                className="w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium text-[#111827]">
                Fallback targets (in order)
              </span>
              <button
                type="button"
                onClick={() =>
                  setAliasTargets((prev) => [
                    ...prev,
                    { rowId: nextRowId('tgt'), provider: activeProviders[0]?.id ?? '', model: '' },
                  ])
                }
                className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
              >
                <Plus className="h-3 w-3" />
                Add target
              </button>
            </div>

            <div className="space-y-2.5">
              {aliasTargets.map((target, idx) => {
                const selectedProviderObj = providerMap.get(target.provider);
                const isBridgeTarget = isCliBridgeProvider(target.provider, selectedProviderObj);
                const providerIsActive = activeProviders.some((p) => p.id === target.provider);

                return (
                  <div
                    key={target.rowId}
                    className="rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                      <span className="tabular-nums-strict inline-flex h-6 w-6 shrink-0 items-center justify-center rounded bg-white text-xs font-semibold text-[#4b5563] ring-1 ring-[#e2e6ee]">
                        {idx + 1}
                      </span>
                      <select
                        aria-label={`Target ${idx + 1} provider`}
                        value={target.provider}
                        onChange={(event) => {
                          const nextProviderId = event.target.value;
                          const nextProviderObj = providerMap.get(nextProviderId);
                          const nextIsBridge = isCliBridgeProvider(nextProviderId, nextProviderObj);
                          setAliasTargets((prev) =>
                            prev.map((item) => {
                              if (item.rowId !== target.rowId) {
                                return item;
                              }
                              const nextModel =
                                nextIsBridge &&
                                item.model.trim().length > 0 &&
                                parseCliModelTarget(item.model) === null
                                  ? ''
                                  : item.model;
                              return { ...item, provider: nextProviderId, model: nextModel };
                            }),
                          );
                        }}
                        className="w-44 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
                      >
                        <option value="">Select provider</option>
                        {activeProviders.map((prov) => (
                          <option key={prov.id} value={prov.id}>
                            {prov.id}
                          </option>
                        ))}
                        {target.provider && !providerIsActive ? (
                          <option value={target.provider}>
                            {target.provider} (not configured/inactive)
                          </option>
                        ) : null}
                      </select>

                      {!isBridgeTarget ? (
                        <input
                          type="text"
                          aria-label={`Target ${idx + 1} model`}
                          value={target.model}
                          onChange={(event) =>
                            setAliasTargets((prev) =>
                              prev.map((item) =>
                                item.rowId === target.rowId
                                  ? { ...item, model: event.target.value }
                                  : item,
                              ),
                            )
                          }
                          placeholder="Upstream model ID"
                          className="font-mono-code min-w-[160px] flex-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
                        />
                      ) : (
                        <div className="min-w-0 flex-1 text-xs text-[#6b7280]">
                          {!providerIsActive ? (
                            <span className="text-[#b45309]">
                              Add or enable the{' '}
                              <code className="font-mono-code">{target.provider}</code> provider in
                              the Providers tab to route traffic.
                            </span>
                          ) : (
                            <span>Select CLI, account, and model below</span>
                          )}
                        </div>
                      )}

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveAliasTarget(idx, -1)}
                          aria-label={`Move target ${idx + 1} up`}
                          className="rounded-md border border-[#cbd2df] bg-white p-1.5 text-[#4b5563] hover:bg-[#eff1f5] disabled:opacity-30"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === aliasTargets.length - 1}
                          onClick={() => moveAliasTarget(idx, 1)}
                          aria-label={`Move target ${idx + 1} down`}
                          className="rounded-md border border-[#cbd2df] bg-white p-1.5 text-[#4b5563] hover:bg-[#eff1f5] disabled:opacity-30"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={aliasTargets.length <= 1}
                          onClick={() =>
                            setAliasTargets((prev) =>
                              prev.filter((item) => item.rowId !== target.rowId),
                            )
                          }
                          aria-label={`Remove target ${idx + 1}`}
                          className="rounded-md border border-[#e2e6ee] bg-white p-1.5 text-[#6b7280] hover:bg-[#fef2f2] hover:text-[#b91c1c] disabled:opacity-30"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {isBridgeTarget ? (
                      <CliTargetPicker
                        rowIndex={idx}
                        value={target.model}
                        catalog={cliCatalog}
                        onChange={(nextModel) =>
                          setAliasTargets((prev) =>
                            prev.map((item) =>
                              item.rowId === target.rowId ? { ...item, model: nextModel } : item,
                            ),
                          )
                        }
                        onRetryCatalog={handleRetryCliCatalog}
                        onNavigateCliAccounts={onNavigate ? handleNavigateCliAccounts : undefined}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-sm text-[#111827]">
            <input
              type="checkbox"
              checked={aliasIsActive}
              onChange={(event) => setAliasIsActive(event.target.checked)}
              className="rounded border-[#cbd2df] text-[#1d4ed8]"
            />
            Active
          </label>

          {aliasError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {aliasError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* Delete Alias Confirm */}
      <ConfirmDialog
        open={deleteAliasTarget !== null}
        onClose={() => setDeleteAliasTarget(null)}
        onConfirm={() => void handleDeleteAlias()}
        title={
          deleteAliasTarget?.source === 'override' ? 'Revert alias override?' : 'Delete alias?'
        }
        description={
          deleteAliasTarget?.source === 'override'
            ? `Removes the DB override for "${deleteAliasTarget.alias}" and restores its gateway.yaml targets.`
            : `Clients calling "${deleteAliasTarget?.alias ?? ''}" will fail to resolve a route.`
        }
        confirmLabel={deleteAliasTarget?.source === 'override' ? 'Revert override' : 'Delete alias'}
        destructive
        busy={deleteAliasBusy}
      />
    </div>
  );
}
