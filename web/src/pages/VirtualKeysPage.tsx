import { AlertCircle, KeyRound, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopySecretBox } from '../components/CopySecretBox';
import { EmptyState } from '../components/EmptyState';
import { Modal } from '../components/Modal';
import {
  ApiError,
  createVirtualKey,
  listAliases,
  listProviders,
  listVirtualKeys,
  revokeVirtualKey,
} from '../lib/api';
import { formatDateTime, formatRelativeTime, formatUsd } from '../lib/format';
import type { AliasItem, CreatedVirtualKey, ProviderItem, VirtualKeySummary } from '../lib/types';

type SnippetTab = 'claude-code' | 'openai-sdk' | 'opencode';

const PLAYGROUND_ID = '__admin_playground__';

function buildClaudeCodeSnippet(origin: string, apiKey: string, model: string): string {
  return [
    `export ANTHROPIC_BASE_URL="${origin}"`,
    `export ANTHROPIC_API_KEY="${apiKey}"`,
    `export ANTHROPIC_MODEL="${model}"`,
    '',
    '# Windows PowerShell',
    `$env:ANTHROPIC_BASE_URL = "${origin}"`,
    `$env:ANTHROPIC_API_KEY = "${apiKey}"`,
    `$env:ANTHROPIC_MODEL = "${model}"`,
  ].join('\n');
}

function buildOpenAiSnippet(origin: string, apiKey: string, model: string): string {
  return [
    '# Cursor / OpenAI-compatible clients',
    `Base URL: ${origin}/v1`,
    `API Key:  ${apiKey}`,
    `Model:    ${model}`,
    '',
    '// Node.js (OpenAI SDK)',
    "import OpenAI from 'openai';",
    'const client = new OpenAI({',
    `  baseURL: '${origin}/v1',`,
    `  apiKey: '${apiKey}',`,
    '});',
    'const res = await client.chat.completions.create({',
    `  model: '${model}',`,
    "  messages: [{ role: 'user', content: 'Hello' }],",
    '});',
  ].join('\n');
}

function buildOpenCodeSnippet(origin: string, apiKey: string, model: string): string {
  return JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      provider: {
        'ai-gateway': {
          npm: '@ai-sdk/openai-compatible',
          name: 'Unified AI Gateway',
          options: {
            baseURL: `${origin}/v1`,
            apiKey,
          },
          models: {
            [model]: { name: `Gateway ${model}` },
          },
        },
      },
    },
    null,
    2,
  );
}

export function VirtualKeysPage() {
  const [keys, setKeys] = useState<VirtualKeySummary[]>([]);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [restrictModels, setRestrictModels] = useState(false);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [customModel, setCustomModel] = useState('');
  const [rateLimitRpm, setRateLimitRpm] = useState('');
  const [monthlyBudgetUsd, setMonthlyBudgetUsd] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // One-time secret reveal state
  const [revealedKey, setRevealedKey] = useState<CreatedVirtualKey | null>(null);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('claude-code');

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

  const sampleModel = useMemo(() => {
    if (revealedKey?.allowedModels && revealedKey.allowedModels.length > 0) {
      return revealedKey.allowedModels[0] ?? 'smart';
    }
    const firstAlias = aliases.find((item) => item.isActive);
    return firstAlias?.alias ?? 'smart';
  }, [revealedKey, aliases]);

  const resetCreateForm = () => {
    setName('');
    setRestrictModels(false);
    setSelectedModels([]);
    setCustomModel('');
    setRateLimitRpm('');
    setMonthlyBudgetUsd('');
    setCreateError(null);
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

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setCreateError('Key name is required.');
      return;
    }

    let rpmValue: number | null = null;
    if (rateLimitRpm.trim().length > 0) {
      const parsed = Number.parseInt(rateLimitRpm.trim(), 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setCreateError('Rate limit (RPM) must be a positive integer.');
        return;
      }
      rpmValue = parsed;
    }

    let budgetValue: number | null = null;
    if (monthlyBudgetUsd.trim().length > 0) {
      const parsed = Number(monthlyBudgetUsd.trim());
      if (!Number.isFinite(parsed) || parsed < 0) {
        setCreateError('Monthly budget (USD) must be zero or a positive number.');
        return;
      }
      budgetValue = parsed;
    }

    if (restrictModels && selectedModels.length === 0) {
      setCreateError('Select at least one allowed model, or switch to All models.');
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const created = await createVirtualKey({
        name: trimmedName,
        allowedModels: restrictModels ? selectedModels : null,
        rateLimitRpm: rpmValue,
        monthlyBudgetUsd: budgetValue,
      });
      setCreateOpen(false);
      resetCreateForm();
      setRevealedKey(created);
      setSnippetTab('claude-code');
      await loadData();
    } catch (error) {
      setCreateError(error instanceof ApiError ? error.message : 'Failed to create virtual key.');
    } finally {
      setCreating(false);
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

  const origin = window.location.origin;

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#111827]">Virtual keys</h1>
          <p className="mt-1 text-sm text-[#4b5563]">
            Issue scoped client keys (<code className="text-xs text-[#111827]">vkey_...</code>) for
            Claude Code, Cursor, OpenCode, and SDKs. Only SHA-256 hashes are stored.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            resetCreateForm();
            setCreateOpen(true);
          }}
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
            description="Create a virtual key to connect Claude Code, Cursor, OpenCode, or an SDK without exposing upstream API keys."
            action={
              <button
                type="button"
                onClick={() => {
                  resetCreateForm();
                  setCreateOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
              >
                <Plus className="h-4 w-4" />
                Create key
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                  <th className="px-4 py-3">Name</th>
                  <th className="px-4 py-3">Prefix</th>
                  <th className="px-4 py-3">Allowed models</th>
                  <th className="px-4 py-3">Limits</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Last used</th>
                  <th className="px-4 py-3">Created</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e2e6ee]">
                {keys.map((key) => (
                  <tr key={key.id} className="hover:bg-[#f7f8fa]">
                    <td className="px-4 py-3 font-medium text-[#111827]">{key.name}</td>
                    <td className="font-mono-code px-4 py-3 text-xs text-[#4b5563]">
                      {key.keyPrefix}…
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
                    <td className="tabular-nums-strict px-4 py-3 text-xs text-[#4b5563]">
                      <div>
                        {key.rateLimitRpm !== null ? `${key.rateLimitRpm} RPM` : 'No RPM cap'}
                      </div>
                      <div className="text-[#6b7280]">
                        {key.monthlyBudgetUsd !== null
                          ? `${formatUsd(key.monthlyBudgetUsd)} / mo`
                          : 'No budget cap'}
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
                      {formatRelativeTime(key.lastUsedAt)}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#6b7280]">
                      {formatDateTime(key.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {key.isActive ? (
                        <button
                          type="button"
                          onClick={() => setRevokeTarget(key)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Revoke
                        </button>
                      ) : (
                        <span className="text-xs text-[#6b7280]">Revoked</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create Key Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create virtual key"
        description="Configure access scope, rate limits, and monthly budget."
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-vkey-form"
              disabled={creating}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {creating ? 'Creating...' : 'Create key'}
            </button>
          </>
        }
      >
        <form id="create-vkey-form" onSubmit={handleCreate} className="space-y-4">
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="vkey-rpm" className="mb-1.5 block text-sm font-medium text-[#111827]">
                Rate limit (RPM)
              </label>
              <input
                id="vkey-rpm"
                type="number"
                min={1}
                step={1}
                value={rateLimitRpm}
                onChange={(event) => setRateLimitRpm(event.target.value)}
                placeholder="Unlimited"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>

            <div>
              <label
                htmlFor="vkey-budget"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Monthly budget (USD)
              </label>
              <input
                id="vkey-budget"
                type="number"
                min={0}
                step="0.01"
                value={monthlyBudgetUsd}
                onChange={(event) => setMonthlyBudgetUsd(event.target.value)}
                placeholder="Unlimited"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>
          </div>

          {createError ? (
            <div
              role="alert"
              className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              {createError}
            </div>
          ) : null}
        </form>
      </Modal>

      {/* One-time secret reveal modal */}
      <Modal
        open={revealedKey !== null}
        onClose={() => setRevealedKey(null)}
        title={`Virtual key created: ${revealedKey?.name ?? ''}`}
        description="Copy this key now. For security, it will never be displayed again."
        size="lg"
        footer={
          <button
            type="button"
            onClick={() => setRevealedKey(null)}
            className="rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
          >
            Done
          </button>
        }
      >
        {revealedKey ? (
          <div className="space-y-5">
            <div className="flex items-start gap-2.5 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2.5 text-xs text-[#b45309]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This plaintext key is shown once only. The server stores only its SHA-256 hash.
              </span>
            </div>

            <CopySecretBox label="Virtual API key" value={revealedKey.apiKey} />

            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[#4b5563]">Quick client setup</span>
                <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
                  <button
                    type="button"
                    onClick={() => setSnippetTab('claude-code')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      snippetTab === 'claude-code'
                        ? 'bg-white text-[#111827] shadow-xs'
                        : 'text-[#4b5563]'
                    }`}
                  >
                    Claude Code
                  </button>
                  <button
                    type="button"
                    onClick={() => setSnippetTab('openai-sdk')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      snippetTab === 'openai-sdk'
                        ? 'bg-white text-[#111827] shadow-xs'
                        : 'text-[#4b5563]'
                    }`}
                  >
                    OpenAI SDK / Cursor
                  </button>
                  <button
                    type="button"
                    onClick={() => setSnippetTab('opencode')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      snippetTab === 'opencode'
                        ? 'bg-white text-[#111827] shadow-xs'
                        : 'text-[#4b5563]'
                    }`}
                  >
                    OpenCode
                  </button>
                </div>
              </div>

              {snippetTab === 'claude-code' ? (
                <CopySecretBox
                  label="ANTHROPIC_BASE_URL (no /v1 suffix)"
                  multiline
                  value={buildClaudeCodeSnippet(origin, revealedKey.apiKey, sampleModel)}
                />
              ) : snippetTab === 'openai-sdk' ? (
                <CopySecretBox
                  label="OpenAI-compatible endpoint (/v1)"
                  multiline
                  value={buildOpenAiSnippet(origin, revealedKey.apiKey, sampleModel)}
                />
              ) : (
                <CopySecretBox
                  label="opencode.json"
                  multiline
                  value={buildOpenCodeSnippet(origin, revealedKey.apiKey, sampleModel)}
                />
              )}
            </div>
          </div>
        ) : null}
      </Modal>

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
