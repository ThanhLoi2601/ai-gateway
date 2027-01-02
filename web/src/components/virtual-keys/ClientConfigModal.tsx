import { Check, Copy, Eye, EyeOff, ShieldAlert, Terminal } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_PLACEHOLDER_KEY,
  FALLBACK_MODEL_NAME,
  QUICK_ORIGIN_PRESETS,
  buildClaudeCodeConfig,
  buildCodexConfig,
  buildCurlSdkConfig,
  buildCursorCopilotConfig,
  buildOpenCodeConfig,
  filterActiveAliasesForKey,
} from '../../lib/client-config';
import type { AliasItem, ProviderItem } from '../../lib/types';
import { Badge } from '../Badge';
import { CopySecretBox } from '../CopySecretBox';
import { Modal } from '../Modal';

type ClientTabId = 'opencode' | 'codex' | 'claude-code' | 'cursor' | 'curl-sdk';
type ShellKind = 'powershell' | 'bash';

const CLIENT_TABS: readonly { id: ClientTabId; label: string }[] = [
  { id: 'opencode', label: 'OpenCode / Orca' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'cursor', label: 'Cursor / Copilot' },
  { id: 'curl-sdk', label: 'cURL / SDK' },
];

export interface ClientConfigModalProps {
  open: boolean;
  onClose: () => void;
  keyName: string;
  initialApiKey: string | null;
  oneTimeReveal?: boolean;
  allowedModels: string[] | null;
  aliases: AliasItem[];
  providers: ProviderItem[];
}

function CopyableChip({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="font-mono-code inline-flex items-center gap-1.5 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:border-[#1d4ed8] hover:bg-[#eff6ff] hover:text-[#1d4ed8]"
      title="Click to copy model ID"
    >
      <span>{value}</span>
      {copied ? (
        <span className="inline-flex items-center gap-0.5 font-sans text-[11px] text-[#047857]">
          <Check className="h-3 w-3" />
          Copied!
        </span>
      ) : (
        <Copy className="h-3 w-3 text-[#6b7280]" />
      )}
    </button>
  );
}

export function ClientConfigModal({
  open,
  onClose,
  keyName,
  initialApiKey,
  oneTimeReveal = false,
  allowedModels,
  aliases,
  providers,
}: ClientConfigModalProps) {
  const browserOrigin = window.location.origin;
  const [activeTab, setActiveTab] = useState<ClientTabId>('opencode');
  const [origin, setOrigin] = useState(browserOrigin);
  const [tempKey, setTempKey] = useState(initialApiKey ?? '');
  const [showTempKey, setShowTempKey] = useState(false);
  const [mergeAllToChat, setMergeAllToChat] = useState(false);
  const [shellKind, setShellKind] = useState<ShellKind>('powershell');
  const [selectedModel, setSelectedModel] = useState('');

  // Reset modal-local state whenever opened for a different key or reveal mode.
  useEffect(() => {
    if (!open) {
      return;
    }
    setActiveTab('opencode');
    setOrigin(window.location.origin);
    setTempKey(initialApiKey ?? '');
    setShowTempKey(false);
    setMergeAllToChat(false);
    setSelectedModel('');
  }, [open, initialApiKey]);

  const activeAliases = useMemo(
    () => filterActiveAliasesForKey(aliases, allowedModels),
    [aliases, allowedModels],
  );

  const modelChoices = useMemo(() => {
    if (activeAliases.length > 0) {
      return activeAliases.map((item) => item.alias);
    }
    if (allowedModels && allowedModels.length > 0) {
      return allowedModels;
    }
    return [FALLBACK_MODEL_NAME];
  }, [activeAliases, allowedModels]);

  const effectiveModel =
    selectedModel && modelChoices.includes(selectedModel)
      ? selectedModel
      : (modelChoices[0] ?? FALLBACK_MODEL_NAME);

  const effectiveApiKey = oneTimeReveal
    ? (initialApiKey ?? DEFAULT_PLACEHOLDER_KEY)
    : tempKey.trim() || DEFAULT_PLACEHOLDER_KEY;

  const openCodeConfig = useMemo(
    () =>
      buildOpenCodeConfig({
        origin,
        apiKey: effectiveApiKey,
        activeAliases,
        providers,
        mergeAllToChat,
      }),
    [origin, effectiveApiKey, activeAliases, providers, mergeAllToChat],
  );

  const codexConfig = useMemo(
    () =>
      buildCodexConfig({
        origin,
        apiKey: effectiveApiKey,
        defaultModel: effectiveModel,
      }),
    [origin, effectiveApiKey, effectiveModel],
  );

  const claudeCodeConfig = useMemo(
    () =>
      buildClaudeCodeConfig({
        origin,
        apiKey: effectiveApiKey,
        defaultModel: effectiveModel,
      }),
    [origin, effectiveApiKey, effectiveModel],
  );

  const cursorConfig = useMemo(
    () =>
      buildCursorCopilotConfig({
        origin,
        apiKey: effectiveApiKey,
        activeAliases,
        allowedModels,
      }),
    [origin, effectiveApiKey, activeAliases, allowedModels],
  );

  const curlSdkConfig = useMemo(
    () =>
      buildCurlSdkConfig({
        origin,
        apiKey: effectiveApiKey,
        defaultModel: effectiveModel,
      }),
    [origin, effectiveApiKey, effectiveModel],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={oneTimeReveal ? `Virtual key created: ${keyName}` : `Connect client: ${keyName}`}
      description={
        oneTimeReveal
          ? 'Copy this key now. For security, it will never be displayed again.'
          : 'Generate ready-to-paste client configs using your active model aliases.'
      }
      size="xl"
      footer={
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
        >
          Done
        </button>
      }
    >
      <div className="space-y-5">
        {oneTimeReveal && initialApiKey ? (
          <>
            <div className="flex items-start gap-2.5 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2.5 text-xs text-[#b45309]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This plaintext key is shown once only. The server stores only its SHA-256 hash.
              </span>
            </div>
            <CopySecretBox label="Virtual API key" value={initialApiKey} />
          </>
        ) : null}

        {/* Shared Gateway Origin + optional temporary key input */}
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3.5 md:grid-cols-2">
          <div>
            <label
              htmlFor="connect-origin-input"
              className="mb-1 block text-xs font-medium text-[#111827]"
            >
              Gateway origin
            </label>
            <input
              id="connect-origin-input"
              type="text"
              value={origin}
              onChange={(event) => setOrigin(event.target.value)}
              placeholder="http://127.0.0.1:8787"
              className="font-mono-code w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
            />
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setOrigin(browserOrigin)}
                className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
                  origin === browserOrigin
                    ? 'border-[#1d4ed8] bg-[#eff6ff] text-[#1d4ed8]'
                    : 'border-[#cbd2df] bg-white text-[#4b5563] hover:bg-[#eff1f5]'
                }`}
              >
                Current origin
              </button>
              {QUICK_ORIGIN_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setOrigin(preset.origin)}
                  className={`font-mono-code rounded border px-2 py-0.5 text-[11px] font-medium ${
                    origin === preset.origin
                      ? 'border-[#1d4ed8] bg-[#eff6ff] text-[#1d4ed8]'
                      : 'border-[#cbd2df] bg-white text-[#4b5563] hover:bg-[#eff1f5]'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {oneTimeReveal ? (
            <div>
              <label
                htmlFor="connect-default-model"
                className="mb-1 block text-xs font-medium text-[#111827]"
              >
                Default model alias
              </label>
              <select
                id="connect-default-model"
                value={effectiveModel}
                onChange={(event) => setSelectedModel(event.target.value)}
                className="font-mono-code w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
              >
                {modelChoices.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
              <p className="mt-1.5 text-[11px] text-[#6b7280]">
                {activeAliases.length} active {activeAliases.length === 1 ? 'alias' : 'aliases'}{' '}
                available for this key.
              </p>
            </div>
          ) : (
            <div>
              <label
                htmlFor="connect-temp-key"
                className="mb-1 block text-xs font-medium text-[#111827]"
              >
                Paste key (temporary, never saved)
              </label>
              <div className="relative">
                <input
                  id="connect-temp-key"
                  type={showTempKey ? 'text' : 'password'}
                  autoComplete="off"
                  value={tempKey}
                  onChange={(event) => setTempKey(event.target.value)}
                  placeholder={DEFAULT_PLACEHOLDER_KEY}
                  className="font-mono-code w-full rounded-md border border-[#cbd2df] bg-white py-1.5 pl-2.5 pr-8 text-xs text-[#111827]"
                />
                <button
                  type="button"
                  onClick={() => setShowTempKey((prev) => !prev)}
                  aria-label={showTempKey ? 'Hide pasted key' : 'Show pasted key'}
                  className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-[#6b7280] hover:text-[#111827]"
                >
                  {showTempKey ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
              <p className="mt-1.5 text-[11px] text-[#6b7280]">
                Updates all snippets live in memory only. Cleared when this modal closes.
              </p>
            </div>
          )}
        </div>

        {/* 5 Client Tabs */}
        <div>
          <div
            className="flex flex-wrap gap-1 border-b border-[#e2e6ee]"
            role="tablist"
            aria-label="Client configuration formats"
          >
            {CLIENT_TABS.map((tab) => {
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative px-3 py-2 text-xs font-medium transition-colors ${
                    isSelected ? 'text-[#1d4ed8]' : 'text-[#4b5563] hover:text-[#111827]'
                  }`}
                >
                  {tab.label}
                  {isSelected ? (
                    <span className="absolute inset-x-0 bottom-0 h-[2px] bg-[#1d4ed8]" />
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="mt-4 space-y-4">
            {/* Tab 1: OpenCode / Orca */}
            {activeTab === 'opencode' ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#4b5563]">
                    <Badge variant="info">Chat Completions: {openCodeConfig.chatCount}</Badge>
                    <Badge variant={openCodeConfig.responsesCount > 0 ? 'success' : 'neutral'}>
                      OpenAI Responses: {openCodeConfig.responsesCount}
                    </Badge>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-[#111827]">
                    <input
                      type="checkbox"
                      checked={mergeAllToChat}
                      onChange={(event) => setMergeAllToChat(event.target.checked)}
                      className="rounded border-[#cbd2df] text-[#1d4ed8]"
                    />
                    <span>Merge all into Chat Completions</span>
                  </label>
                </div>

                <CopySecretBox label="opencode.json" multiline value={openCodeConfig.json} />
              </div>
            ) : null}

            {/* Tab 2: OpenAI Codex CLI */}
            {activeTab === 'codex' ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="codex-model-select"
                      className="text-xs font-medium text-[#4b5563]"
                    >
                      Default model
                    </label>
                    <select
                      id="codex-model-select"
                      value={effectiveModel}
                      onChange={(event) => setSelectedModel(event.target.value)}
                      className="font-mono-code rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-xs text-[#111827]"
                    >
                      {modelChoices.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="inline-flex rounded-md border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
                    <button
                      type="button"
                      onClick={() => setShellKind('powershell')}
                      className={`rounded px-2.5 py-1 text-xs font-medium ${
                        shellKind === 'powershell'
                          ? 'bg-white text-[#111827] shadow-xs'
                          : 'text-[#4b5563]'
                      }`}
                    >
                      PowerShell
                    </button>
                    <button
                      type="button"
                      onClick={() => setShellKind('bash')}
                      className={`rounded px-2.5 py-1 text-xs font-medium ${
                        shellKind === 'bash'
                          ? 'bg-white text-[#111827] shadow-xs'
                          : 'text-[#4b5563]'
                      }`}
                    >
                      Bash
                    </button>
                  </div>
                </div>

                <CopySecretBox
                  label="~/.codex/config.toml (wire_api = responses)"
                  multiline
                  value={codexConfig.configToml}
                />

                <CopySecretBox
                  label={
                    shellKind === 'powershell'
                      ? 'Set API key (PowerShell)'
                      : 'Set API key (Bash / Zsh)'
                  }
                  value={
                    shellKind === 'powershell' ? codexConfig.powershellEnv : codexConfig.bashEnv
                  }
                />
              </div>
            ) : null}

            {/* Tab 3: Claude Code */}
            {activeTab === 'claude-code' ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="claude-model-select"
                      className="text-xs font-medium text-[#4b5563]"
                    >
                      Default model
                    </label>
                    <select
                      id="claude-model-select"
                      value={effectiveModel}
                      onChange={(event) => setSelectedModel(event.target.value)}
                      className="font-mono-code rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-xs text-[#111827]"
                    >
                      {modelChoices.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="inline-flex rounded-md border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
                    <button
                      type="button"
                      onClick={() => setShellKind('powershell')}
                      className={`rounded px-2.5 py-1 text-xs font-medium ${
                        shellKind === 'powershell'
                          ? 'bg-white text-[#111827] shadow-xs'
                          : 'text-[#4b5563]'
                      }`}
                    >
                      PowerShell
                    </button>
                    <button
                      type="button"
                      onClick={() => setShellKind('bash')}
                      className={`rounded px-2.5 py-1 text-xs font-medium ${
                        shellKind === 'bash'
                          ? 'bg-white text-[#111827] shadow-xs'
                          : 'text-[#4b5563]'
                      }`}
                    >
                      Bash
                    </button>
                  </div>
                </div>

                <CopySecretBox
                  label={
                    shellKind === 'powershell'
                      ? 'PowerShell environment (no /v1 suffix)'
                      : 'Bash / Zsh environment (no /v1 suffix)'
                  }
                  multiline
                  value={
                    shellKind === 'powershell'
                      ? claudeCodeConfig.powershellEnv
                      : claudeCodeConfig.bashEnv
                  }
                />

                <CopySecretBox
                  label="~/.claude/settings.json"
                  multiline
                  value={claudeCodeConfig.settingsJson}
                />
              </div>
            ) : null}

            {/* Tab 4: Cursor / VS Code Copilot */}
            {activeTab === 'cursor' ? (
              <div className="space-y-3.5">
                <CopySecretBox label="Override OpenAI Base URL" value={cursorConfig.baseUrl} />
                <CopySecretBox label="API Key" value={cursorConfig.apiKey} />

                <div className="rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-medium text-[#111827]">
                      Model IDs (click any chip to copy)
                    </span>
                    <span className="tabular-nums-strict text-[11px] text-[#6b7280]">
                      {cursorConfig.models.length} models
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {cursorConfig.models.map((model) => (
                      <CopyableChip key={model} value={model} />
                    ))}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Tab 5: cURL / SDK */}
            {activeTab === 'curl-sdk' ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 text-[#6b7280]" />
                  <label htmlFor="curl-model-select" className="text-xs font-medium text-[#4b5563]">
                    Model
                  </label>
                  <select
                    id="curl-model-select"
                    value={effectiveModel}
                    onChange={(event) => setSelectedModel(event.target.value)}
                    className="font-mono-code rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-xs text-[#111827]"
                  >
                    {modelChoices.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </div>

                <CopySecretBox
                  label="cURL — OpenAI Chat Completions (/v1/chat/completions)"
                  multiline
                  value={curlSdkConfig.curlOpenAi}
                />

                <CopySecretBox
                  label="cURL — Anthropic Messages (/v1/messages)"
                  multiline
                  value={curlSdkConfig.curlAnthropic}
                />

                <CopySecretBox
                  label="TypeScript SDK (openai + @anthropic-ai/sdk)"
                  multiline
                  value={curlSdkConfig.typescriptSnippet}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
