import { AlertCircle, KeyRound, Pencil, Plug, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import { ClientConfigModal } from '../components/virtual-keys/ClientConfigModal';
import {
  ApiError,
  createVirtualKey,
  listAliases,
  listProviders,
  listVirtualKeys,
  patchVirtualKey,
  revokeVirtualKey,
} from '../lib/api';
import { formatDateTime, formatRelativeTime, formatUsd } from '../lib/format';
import type { AliasItem, CreatedVirtualKey, ProviderItem, VirtualKeySummary } from '../lib/types';

const PLAYGROUND_ID = '__admin_playground__';

interface BudgetMeterProps {
  label: string;
  spentUsd: number;
  limitUsd: number | null;
}

function BudgetMeter({ label, spentUsd, limitUsd }: BudgetMeterProps) {
  if (limitUsd === null) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-[#6b7280]">{label}</span>
        <span className="tabular-nums-strict flex items-center gap-1.5 text-[#4b5563]">
          <span>{formatUsd(spentUsd)}</span>
          <span className="rounded bg-[#eff1f5] px-1.5 py-0.5 text-[10px] font-medium text-[#4b5563]">
            Unlimited
          </span>
        </span>
      </div>
    );
  }

  const ratio = limitUsd > 0 ? spentUsd / limitUsd : 1;
  const pct = Math.min(100, Math.max(0, ratio * 100));
  const barColor = pct >= 95 ? 'bg-[#ef4444]' : pct >= 75 ? 'bg-[#f59e0b]' : 'bg-[#10b981]';
  const textColor = pct >= 95 ? 'text-[#b91c1c]' : pct >= 75 ? 'text-[#b45309]' : 'text-[#047857]';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-[#6b7280]">{label}</span>
        <span className={`tabular-nums-strict font-medium ${textColor}`}>
          {formatUsd(spentUsd)} / {formatUsd(limitUsd)}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#eff1f5]">
        <div
          className={`h-full rounded-full transition-all ${barColor}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

interface LimitToggleFieldProps {
  id: string;
  label: string;
  hint: string;
  unlimited: boolean;
  value: string;
  min: number;
  step: string;
  unit: string;
  placeholder: string;
  onToggleUnlimited: (unlimited: boolean) => void;
  onChangeValue: (value: string) => void;
}

function LimitToggleField({
  id,
  label,
  hint,
  unlimited,
  value,
  min,
  step,
  unit,
  placeholder,
  onToggleUnlimited,
  onChangeValue,
}: LimitToggleFieldProps) {
  return (
    <div className="rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <label htmlFor={id} className="block text-sm font-medium text-[#111827]">
            {label}
          </label>
          <p className="text-xs text-[#6b7280]">{hint}</p>
        </div>

        <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
          <button
            type="button"
            onClick={() => onToggleUnlimited(true)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium ${
              unlimited ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
            }`}
          >
            Unlimited
          </button>
          <button
            type="button"
            onClick={() => onToggleUnlimited(false)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium ${
              !unlimited ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
            }`}
          >
            Custom limit
          </button>
        </div>
      </div>

      {!unlimited ? (
        <div className="mt-2.5 flex items-center gap-2">
          <input
            id={id}
            type="number"
            min={min}
            step={step}
            required
            value={value}
            onChange={(event) => onChangeValue(event.target.value)}
            placeholder={placeholder}
            className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-sm text-[#111827]"
          />
          <span className="shrink-0 text-xs font-medium text-[#4b5563]">{unit}</span>
        </div>
      ) : null}
    </div>
  );
}

interface ConnectModalState {
  keyName: string;
  initialApiKey: string | null;
  oneTimeReveal: boolean;
  allowedModels: string[] | null;
}

export function VirtualKeysPage() {
  const [keys, setKeys] = useState<VirtualKeySummary[]>([]);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Create / Edit modal state
  const [formOpen, setFormOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<VirtualKeySummary | null>(null);
  const [name, setName] = useState('');
  const [restrictModels, setRestrictModels] = useState(false);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [customModel, setCustomModel] = useState('');

  // Unlimited vs custom limit toggles
  const [rpmUnlimited, setRpmUnlimited] = useState(true);
  const [rpmValueInput, setRpmValueInput] = useState('');
  const [dailyUnlimited, setDailyUnlimited] = useState(true);
  const [dailyValueInput, setDailyValueInput] = useState('');
  const [monthlyUnlimited, setMonthlyUnlimited] = useState(true);
  const [monthlyValueInput, setMonthlyValueInput] = useState('');

  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 1-Click Connect / One-time reveal modal state
  const [connectState, setConnectState] = useState<ConnectModalState | null>(null);

  // Revoke confirm state
  const [revokeTarget, setRevokeTarget] = useState<VirtualKeySummary | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const [keysRes, aliasesRes, providersRes] = await Promise.all([
        listVirtualKeys(signal),
        listAliases(signal),
        listProviders(signal),
      ]);
      if (signal?.aborted) {
        return;
      }
      setKeys(keysRes.filter((item) => item.id !== PLAYGROUND_ID));
      setAliases(aliasesRes);
      setProviders(providersRes);
    } catch (error) {
      if (signal?.aborted) {
        return;
      }
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to load virtual keys.');
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const modelOptions = useMemo(() => {
    const activeProviderIds = new Set(
      providers.filter((prov) => prov.isActive).map((prov) => prov.id),
    );
    const options = new Set<string>();
    for (const alias of aliases) {
      if (!alias.isActive) {
        continue;
      }
      options.add(alias.alias);
      for (const target of alias.targets) {
        if (activeProviderIds.has(target.provider)) {
          options.add(`${target.provider}/${target.model}`);
        }
      }
    }
    return Array.from(options).sort();
  }, [aliases, providers]);

  const openCreateModal = () => {
    setEditingKey(null);
    setName('');
    setRestrictModels(false);
    setSelectedModels([]);
    setCustomModel('');
    setRpmUnlimited(true);
    setRpmValueInput('');
    setDailyUnlimited(true);
    setDailyValueInput('');
    setMonthlyUnlimited(true);
    setMonthlyValueInput('');
    setFormError(null);
    setFormOpen(true);
  };

  const openEditModal = (key: VirtualKeySummary) => {
    const effectiveRpm = key.rpmLimit ?? key.rateLimitRpm;
    const effectiveDaily = key.maxUsdPerDay;
    const effectiveMonthly = key.maxUsdPerMonth ?? key.monthlyBudgetUsd;

    setEditingKey(key);
    setName(key.name);
    setRestrictModels(key.allowedModels !== null);
    setSelectedModels(key.allowedModels ?? []);
    setCustomModel('');
    setRpmUnlimited(effectiveRpm === null);
    setRpmValueInput(effectiveRpm !== null ? String(effectiveRpm) : '');
    setDailyUnlimited(effectiveDaily === null);
    setDailyValueInput(effectiveDaily !== null ? String(effectiveDaily) : '');
    setMonthlyUnlimited(effectiveMonthly === null);
    setMonthlyValueInput(effectiveMonthly !== null ? String(effectiveMonthly) : '');
    setFormError(null);
    setFormOpen(true);
  };

  const toggleModel = (model: string) => {
    setSelectedModels((prev) =>
      prev.includes(model) ? prev.filter((item) => item !== model) : [...prev, model],
    );
  };

  const handleAddCustomModel = () => {
    const trimmed = customModel.trim();
    if (!trimmed) {
      return;
    }
    setSelectedModels((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setCustomModel('');
  };

  const handleSubmitForm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError('Key name is required.');
      return;
    }

    let rpmLimit: number | null = null;
    if (!rpmUnlimited) {
      const trimmed = rpmValueInput.trim();
      if (trimmed.length > 0) {
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== trimmed) {
          setFormError('RPM limit must be a positive integer.');
          return;
        }
        rpmLimit = parsed;
      } else {
        setFormError('Enter an RPM limit or switch back to Unlimited.');
        return;
      }
    }

    let maxUsdPerDay: number | null = null;
    if (!dailyUnlimited) {
      const trimmed = dailyValueInput.trim();
      if (trimmed.length > 0) {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          setFormError('Daily budget (USD) must be greater than 0.');
          return;
        }
        maxUsdPerDay = parsed;
      } else {
        setFormError('Enter a daily budget or switch back to Unlimited.');
        return;
      }
    }

    let maxUsdPerMonth: number | null = null;
    if (!monthlyUnlimited) {
      const trimmed = monthlyValueInput.trim();
      if (trimmed.length > 0) {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          setFormError('Monthly budget (USD) must be greater than 0.');
          return;
        }
        maxUsdPerMonth = parsed;
      } else {
        setFormError('Enter a monthly budget or switch back to Unlimited.');
        return;
      }
    }

    if (restrictModels && selectedModels.length === 0) {
      setFormError('Select at least one allowed model, or switch to All models.');
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (editingKey) {
        await patchVirtualKey(editingKey.id, {
          name: trimmedName,
          allowedModels: restrictModels ? selectedModels : null,
          rpmLimit,
          maxUsdPerDay,
          maxUsdPerMonth,
        });
        setFormOpen(false);
        await loadData();
      } else {
        const created: CreatedVirtualKey = await createVirtualKey({
          name: trimmedName,
          allowedModels: restrictModels ? selectedModels : null,
          rpmLimit,
          maxUsdPerDay,
          maxUsdPerMonth,
        });
        setFormOpen(false);
        setConnectState({
          keyName: created.name,
          initialApiKey: created.apiKey,
          oneTimeReveal: true,
          allowedModels: created.allowedModels,
        });
        await loadData();
      }
    } catch (error) {
      setFormError(
        error instanceof ApiError
          ? error.message
          : editingKey
            ? 'Failed to update virtual key.'
            : 'Failed to create virtual key.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    setRevoking(true);
    try {
      await revokeVirtualKey(revokeTarget.id);
      setRevokeTarget(null);
      await loadData();
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to revoke virtual key.');
      setRevokeTarget(null);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">Virtual keys</h1>
          <p className="mt-1 text-sm text-[#4b5563]">
            Issue scoped client keys (<code className="text-xs text-[#111827]">vkey_...</code>) with
            RPM caps, UTC budgets, and 1-click client configs. Only SHA-256 hashes are stored.
          </p>
        </div>

        <button
          type="button"
          onClick={openCreateModal}
          className="inline-flex shrink-0 items-center gap-1.5 self-start whitespace-nowrap rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] sm:self-auto"
        >
          <Plus className="h-4 w-4" />
          Create key
        </button>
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

      <div className="mt-6">
        {loading && keys.length === 0 ? (
          <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
            Loading virtual keys...
          </div>
        ) : keys.length === 0 ? (
          <EmptyState
            icon={KeyRound}
            title="No virtual keys yet"
            description="Create a virtual key to connect OpenCode, Codex CLI, Claude Code, Cursor, or an SDK without exposing upstream API keys."
            action={
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
              >
                <Plus className="h-4 w-4" />
                Create key
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
            <table className="w-full min-w-[940px] text-left text-sm">
              <thead>
                <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                  <th className="px-4 py-3">Key</th>
                  <th className="px-4 py-3">Allowed models</th>
                  <th className="px-4 py-3">RPM</th>
                  <th className="px-4 py-3 min-w-[230px]">Spend &amp; budget (UTC)</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Last used</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e2e6ee]">
                {keys.map((key) => {
                  const effectiveRpm = key.rpmLimit ?? key.rateLimitRpm;
                  const effectiveDaily = key.maxUsdPerDay;
                  const effectiveMonthly = key.maxUsdPerMonth ?? key.monthlyBudgetUsd;
                  const usage = key.usage ?? {
                    spentTodayUsd: 0,
                    spentMonthUsd: 0,
                    currentRpm: 0,
                  };

                  return (
                    <tr key={key.id} className="hover:bg-[#f7f8fa]">
                      <td className="px-4 py-3">
                        <div className="font-medium text-[#111827]">{key.name}</div>
                        <div className="font-mono-code mt-0.5 text-xs text-[#6b7280]">
                          {key.keyPrefix}…
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-[#4b5563]">
                        {key.allowedModels === null ? (
                          <span>All models</span>
                        ) : key.allowedModels.length === 0 ? (
                          <span className="text-[#b91c1c]">None</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {key.allowedModels.slice(0, 3).map((model) => (
                              <span
                                key={model}
                                className="font-mono-code rounded bg-[#eff1f5] px-1.5 py-0.5 text-[11px] text-[#111827]"
                              >
                                {model}
                              </span>
                            ))}
                            {key.allowedModels.length > 3 ? (
                              <span className="text-[11px] text-[#6b7280]">
                                +{key.allowedModels.length - 3} more
                              </span>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="tabular-nums-strict px-4 py-3 text-xs">
                        {effectiveRpm !== null ? (
                          <div className="space-y-1">
                            <Badge variant="info">{effectiveRpm}/min</Badge>
                            {usage.currentRpm > 0 ? (
                              <div className="text-[11px] text-[#6b7280]">
                                Now: {usage.currentRpm}/min
                              </div>
                            ) : null}
                          </div>
                        ) : (
                          <Badge variant="neutral">Unlimited</Badge>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="space-y-2">
                          <BudgetMeter
                            label="Today"
                            spentUsd={usage.spentTodayUsd}
                            limitUsd={effectiveDaily}
                          />
                          <BudgetMeter
                            label="Month"
                            spentUsd={usage.spentMonthUsd}
                            limitUsd={effectiveMonthly}
                          />
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {key.isActive ? (
                          <Badge variant="success">Active</Badge>
                        ) : (
                          <Badge variant="neutral">Revoked</Badge>
                        )}
                      </td>
                      <td
                        className="px-4 py-3 text-xs text-[#4b5563]"
                        title={formatDateTime(key.lastUsedAt)}
                      >
                        <div>{formatRelativeTime(key.lastUsedAt)}</div>
                        <div className="mt-0.5 text-[11px] text-[#6b7280]">
                          Created {formatDateTime(key.createdAt)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {key.isActive ? (
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setConnectState({
                                  keyName: key.name,
                                  initialApiKey: null,
                                  oneTimeReveal: false,
                                  allowedModels: key.allowedModels,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-[#bfdbfe] bg-[#eff6ff] px-2.5 py-1 text-xs font-medium text-[#1d4ed8] hover:bg-[#dbeafe]"
                            >
                              <Plug className="h-3.5 w-3.5" />
                              Connect
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditModal(key)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => setRevokeTarget(key)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Revoke
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-[#6b7280]">Revoked</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create / Edit Key Modal */}
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingKey ? `Edit virtual key: ${editingKey.name}` : 'Create virtual key'}
        description="Configure access scope, RPM rate limit, and UTC daily/monthly budgets."
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="vkey-form"
              disabled={saving}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {saving
                ? editingKey
                  ? 'Saving...'
                  : 'Creating...'
                : editingKey
                  ? 'Save changes'
                  : 'Create key'}
            </button>
          </>
        }
      >
        <form id="vkey-form" onSubmit={handleSubmitForm} className="space-y-4">
          <div>
            <label htmlFor="vkey-name" className="mb-1.5 block text-sm font-medium text-[#111827]">
              Key name
            </label>
            <input
              id="vkey-name"
              type="text"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. claude-code-laptop"
              className="w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827] placeholder:text-[#6b7280]"
            />
          </div>

          <div>
            <span className="mb-1.5 block text-sm font-medium text-[#111827]">Allowed models</span>
            <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
              <button
                type="button"
                onClick={() => setRestrictModels(false)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                  !restrictModels ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
                }`}
              >
                All models
              </button>
              <button
                type="button"
                onClick={() => setRestrictModels(true)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                  restrictModels ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
                }`}
              >
                Restrict list
              </button>
            </div>

            {restrictModels ? (
              <div className="mt-3 space-y-3 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3">
                {modelOptions.length > 0 ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {modelOptions.map((model) => {
                      const checked = selectedModels.includes(model);
                      return (
                        <label
                          key={model}
                          className="flex cursor-pointer items-center gap-2 rounded-md border border-[#e2e6ee] bg-white px-2.5 py-1.5 text-xs text-[#111827] hover:bg-[#eff6ff]"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleModel(model)}
                            className="rounded border-[#cbd2df] text-[#1d4ed8]"
                          />
                          <span className="font-mono-code truncate">{model}</span>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-[#6b7280]">
                    No active aliases or providers found yet. Add custom model names below.
                  </p>
                )}

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={customModel}
                    onChange={(event) => setCustomModel(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        handleAddCustomModel();
                      }
                    }}
                    placeholder="e.g. smart or openai/gpt-4o-mini"
                    className="font-mono-code min-w-0 flex-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomModel}
                    className="rounded-md border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                  >
                    Add
                  </button>
                </div>

                {selectedModels.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedModels.map((model) => (
                      <button
                        key={model}
                        type="button"
                        onClick={() => toggleModel(model)}
                        className="font-mono-code inline-flex items-center gap-1 rounded bg-[#eff6ff] px-2 py-0.5 text-[11px] font-medium text-[#1e40af] hover:bg-[#dbeafe]"
                        title="Click to remove"
                      >
                        {model} ×
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="space-y-3">
            <LimitToggleField
              id="vkey-rpm-limit"
              label="Rate limit (RPM)"
              hint="Requests per 60-second sliding window"
              unlimited={rpmUnlimited}
              value={rpmValueInput}
              min={1}
              step="1"
              unit="req / min"
              placeholder="e.g. 60"
              onToggleUnlimited={(next) => {
                setRpmUnlimited(next);
                if (next) {
                  setRpmValueInput('');
                }
              }}
              onChangeValue={setRpmValueInput}
            />

            <LimitToggleField
              id="vkey-daily-budget"
              label="Daily budget (UTC)"
              hint="Resets at 00:00 UTC each day"
              unlimited={dailyUnlimited}
              value={dailyValueInput}
              min={0.01}
              step="0.01"
              unit="USD / day"
              placeholder="e.g. 5.00"
              onToggleUnlimited={(next) => {
                setDailyUnlimited(next);
                if (next) {
                  setDailyValueInput('');
                }
              }}
              onChangeValue={setDailyValueInput}
            />

            <LimitToggleField
              id="vkey-monthly-budget"
              label="Monthly budget (UTC)"
              hint="Resets on the 1st of each UTC month"
              unlimited={monthlyUnlimited}
              value={monthlyValueInput}
              min={0.01}
              step="0.01"
              unit="USD / month"
              placeholder="e.g. 50.00"
              onToggleUnlimited={(next) => {
                setMonthlyUnlimited(next);
                if (next) {
                  setMonthlyValueInput('');
                }
              }}
              onChangeValue={setMonthlyValueInput}
            />
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {formError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* 1-Click Client Config Generator & One-time Key Reveal Modal */}
      <ClientConfigModal
        open={connectState !== null}
        onClose={() => setConnectState(null)}
        keyName={connectState?.keyName ?? ''}
        initialApiKey={connectState?.initialApiKey ?? null}
        oneTimeReveal={connectState?.oneTimeReveal ?? false}
        allowedModels={connectState?.allowedModels ?? null}
        aliases={aliases}
        providers={providers}
      />

      {/* Revoke confirm dialog */}
      <ConfirmDialog
        open={revokeTarget !== null}
        onClose={() => setRevokeTarget(null)}
        onConfirm={() => void handleRevoke()}
        title="Revoke virtual key?"
        description={
          revokeTarget
            ? `Clients using "${revokeTarget.name}" (${revokeTarget.keyPrefix}…) will immediately receive HTTP 401 errors.`
            : undefined
        }
        confirmLabel="Revoke key"
        destructive
        busy={revoking}
      />
    </div>
  );
}
