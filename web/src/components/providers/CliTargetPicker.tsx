import {
  AlertTriangle,
  Code2,
  ExternalLink,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { type MouseEvent, memo, useMemo, useState } from 'react';
import {
  CUSTOM_MODEL_OPTION_VALUE,
  composeCliModelTarget,
  filterModelsForDriver,
  formatAccountOptionLabel,
  isCliDriverId,
  parseCliModelTarget,
  partitionCliDriversForPicker,
  resolveModelPickerSelection,
} from '../../lib/cli-model-target';
import type { CliAccountItem, CliBridgeModelItem, CliDriverId, CliToolInfo } from '../../lib/types';

export interface CliBridgeCatalogState {
  loading: boolean;
  loaded: boolean;
  offline: boolean;
  errorMessage: string | null;
  clis: CliToolInfo[];
  accounts: CliAccountItem[];
  models: CliBridgeModelItem[];
}

export interface CliTargetPickerProps {
  rowIndex: number;
  value: string;
  catalog: CliBridgeCatalogState;
  onChange: (nextModel: string) => void;
  onRetryCatalog: () => void;
  onNavigateCliAccounts?: () => void;
}

export const CliTargetPicker = memo(function CliTargetPicker({
  rowIndex,
  value,
  catalog,
  onChange,
  onRetryCatalog,
  onNavigateCliAccounts,
}: CliTargetPickerProps) {
  const parsed = useMemo(() => parseCliModelTarget(value), [value]);
  const [rawMode, setRawMode] = useState<boolean>(
    () => value.trim().length > 0 && parseCliModelTarget(value) === null,
  );
  const [forceCustomModel, setForceCustomModel] = useState(false);

  const partitionedDrivers = useMemo(
    () => partitionCliDriversForPicker(catalog.clis),
    [catalog.clis],
  );

  const selectedDriver: CliDriverId | '' = parsed?.driver ?? '';
  const selectedAccount = parsed?.accountLabel ?? '';
  const selectedModel = parsed?.model ?? '';

  const driverAccounts = useMemo(() => {
    if (!selectedDriver) {
      return [];
    }
    return catalog.accounts.filter((acc) => acc.driver === selectedDriver);
  }, [catalog.accounts, selectedDriver]);

  const knownModels = useMemo(() => {
    if (!selectedDriver) {
      return [];
    }
    return filterModelsForDriver(catalog.models, selectedDriver);
  }, [catalog.models, selectedDriver]);

  const modelSelection = useMemo(
    () =>
      resolveModelPickerSelection(selectedModel, knownModels, {
        loading: catalog.loading,
        forceCustom: forceCustomModel,
      }),
    [selectedModel, knownModels, catalog.loading, forceCustomModel],
  );

  const hasMissingPinnedAccount =
    selectedAccount.length > 0 && !driverAccounts.some((acc) => acc.label === selectedAccount);

  const showRawInput = rawMode || catalog.offline;
  const composedPreview = value.trim();

  const handleManageAccountsClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      !onNavigateCliAccounts ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    onNavigateCliAccounts();
  };

  const handleDriverChange = (nextRaw: string) => {
    setForceCustomModel(false);
    if (!isCliDriverId(nextRaw)) {
      onChange('');
      return;
    }
    onChange(composeCliModelTarget({ driver: nextRaw }));
  };

  const handleAccountChange = (nextAccount: string) => {
    if (!selectedDriver) {
      return;
    }
    onChange(
      composeCliModelTarget({
        driver: selectedDriver,
        accountLabel: nextAccount,
        model: selectedModel,
      }),
    );
  };

  const handleModelSelectChange = (nextVal: string) => {
    if (!selectedDriver) {
      return;
    }
    if (nextVal === CUSTOM_MODEL_OPTION_VALUE) {
      setForceCustomModel(true);
      return;
    }
    setForceCustomModel(false);
    onChange(
      composeCliModelTarget({
        driver: selectedDriver,
        accountLabel: selectedAccount,
        model: nextVal,
      }),
    );
  };

  const handleCustomModelInputChange = (nextCustomModel: string) => {
    if (!selectedDriver) {
      return;
    }
    onChange(
      composeCliModelTarget({
        driver: selectedDriver,
        accountLabel: selectedAccount,
        model: nextCustomModel,
      }),
    );
  };

  return (
    <div className="mt-2.5 space-y-2.5 border-t border-[#e2e6ee] pt-2.5">
      {/* Compact target preview bar + raw/visual toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[11px] font-medium text-[#6b7280]">Target</span>
          {composedPreview ? (
            <code className="font-mono-code max-w-[280px] truncate rounded-md border border-[#bfdbfe] bg-[#eff6ff] px-2 py-0.5 text-[11px] font-medium text-[#1e40af]">
              {composedPreview}
            </code>
          ) : (
            <span className="rounded-md border border-dashed border-[#cbd2df] bg-white px-2 py-0.5 text-[11px] text-[#6b7280]">
              Choose a CLI below
            </span>
          )}
          {catalog.loading ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-[#6b7280]">
              <Loader2 className="h-3 w-3 animate-spin" />
              Loading CLI catalog...
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          {!catalog.offline ? (
            <button
              type="button"
              onClick={() => setRawMode((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2 py-1 text-[11px] font-medium text-[#4b5563] hover:bg-[#eff1f5] hover:text-[#111827]"
            >
              {rawMode ? (
                <>
                  <SlidersHorizontal className="h-3 w-3" />
                  <span>Visual picker</span>
                </>
              ) : (
                <>
                  <Code2 className="h-3 w-3" />
                  <span>Raw input</span>
                </>
              )}
            </button>
          ) : null}
        </div>
      </div>

      {catalog.offline ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#fde68a] bg-[#fffbeb] px-2.5 py-1.5 text-[11px] text-[#b45309]">
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {catalog.errorMessage ?? 'CLI Bridge is offline — enter target string manually.'}
            </span>
          </div>
          <button
            type="button"
            onClick={onRetryCatalog}
            disabled={catalog.loading}
            className="inline-flex items-center gap-1 rounded border border-[#f59e0b]/40 bg-white px-2 py-0.5 font-medium text-[#92400e] hover:bg-[#fef3c7] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${catalog.loading ? 'animate-spin' : ''}`} />
            <span>Retry</span>
          </button>
        </div>
      ) : null}

      {showRawInput ? (
        <div>
          <input
            type="text"
            aria-label={`Target ${rowIndex + 1} model`}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder="e.g. codex, claude/sonnet, codex@codex-1, claude@work/sonnet"
            autoComplete="off"
            spellCheck={false}
            className="font-mono-code w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
          />
        </div>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {/* 1. CLI selector */}
            <div>
              <label
                htmlFor={`cli-driver-${rowIndex}`}
                className="mb-1 block text-[11px] font-medium text-[#4b5563]"
              >
                CLI
              </label>
              <select
                id={`cli-driver-${rowIndex}`}
                aria-label={`Target ${rowIndex + 1} CLI`}
                value={selectedDriver}
                onChange={(event) => handleDriverChange(event.target.value)}
                className="w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
              >
                <option value="">Select CLI...</option>
                {partitionedDrivers.installed.length > 0 ? (
                  <optgroup label="Installed">
                    {partitionedDrivers.installed.map((item) => (
                      <option key={item.driver} value={item.driver}>
                        {item.displayName} ({item.driver})
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {partitionedDrivers.unavailable.length > 0 ? (
                  <optgroup
                    label={
                      partitionedDrivers.installed.length > 0
                        ? 'Not installed / disabled'
                        : 'Available CLIs'
                    }
                  >
                    {partitionedDrivers.unavailable.map((item) => (
                      <option key={item.driver} value={item.driver}>
                        {item.displayName} ({item.driver}) — {item.statusLabel}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </div>

            {/* 2. Account selector */}
            <div>
              <div className="mb-1 flex items-center justify-between gap-1">
                <label
                  htmlFor={`cli-account-${rowIndex}`}
                  className="text-[11px] font-medium text-[#4b5563]"
                >
                  Account
                </label>
                <a
                  href="/ui/cli-accounts"
                  onClick={handleManageAccountsClick}
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#1d4ed8] hover:underline"
                >
                  <span>CLI Accounts</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              </div>
              <select
                id={`cli-account-${rowIndex}`}
                aria-label={`Target ${rowIndex + 1} account`}
                value={selectedAccount}
                disabled={!selectedDriver}
                onChange={(event) => handleAccountChange(event.target.value)}
                className="w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827] disabled:bg-[#eff1f5] disabled:text-[#6b7280]"
              >
                <option value="">
                  {driverAccounts.length > 0 ? 'Auto-rotate (all accounts)' : 'System default'}
                </option>
                {driverAccounts.map((acc) => (
                  <option key={acc.id} value={acc.label}>
                    {formatAccountOptionLabel(acc)}
                  </option>
                ))}
                {hasMissingPinnedAccount ? (
                  <option value={selectedAccount}>{selectedAccount} (not found)</option>
                ) : null}
              </select>
            </div>

            {/* 3. Model selector */}
            <div>
              <label
                htmlFor={`cli-model-${rowIndex}`}
                className="mb-1 block text-[11px] font-medium text-[#4b5563]"
              >
                Model
              </label>
              <select
                id={`cli-model-${rowIndex}`}
                aria-label={`Target ${rowIndex + 1} model`}
                value={modelSelection.selectValue}
                disabled={!selectedDriver}
                onChange={(event) => handleModelSelectChange(event.target.value)}
                className="w-full rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827] disabled:bg-[#eff1f5] disabled:text-[#6b7280]"
              >
                <option value="">CLI default</option>
                {catalog.loading && selectedModel && !knownModels.includes(selectedModel) ? (
                  <option value={selectedModel}>{selectedModel}</option>
                ) : null}
                {knownModels.map((modelName) => (
                  <option key={modelName} value={modelName}>
                    {modelName}
                  </option>
                ))}
                <option value={CUSTOM_MODEL_OPTION_VALUE}>Custom model...</option>
              </select>
            </div>
          </div>

          {selectedDriver && modelSelection.isCustom ? (
            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
              <label
                htmlFor={`cli-custom-model-${rowIndex}`}
                className="shrink-0 text-[11px] font-medium text-[#4b5563]"
              >
                Custom model
              </label>
              <input
                id={`cli-custom-model-${rowIndex}`}
                type="text"
                aria-label={`Target ${rowIndex + 1} custom model`}
                value={selectedModel}
                onChange={(event) => handleCustomModelInputChange(event.target.value)}
                placeholder="e.g. sonnet, gemini-2.5-pro, anthropic/claude-3-5-sonnet"
                autoComplete="off"
                spellCheck={false}
                className="font-mono-code flex-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1.5 text-xs text-[#111827]"
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
});
