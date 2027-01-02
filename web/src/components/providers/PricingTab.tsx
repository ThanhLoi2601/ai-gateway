import {
  AlertCircle,
  DollarSign,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { type FormEvent, useMemo, useState } from 'react';
import { ApiError, createPricingRule, deletePricingRule, patchPricingRule } from '../../lib/api';
import type { DynamicPricingRule, PricingOverview, PricingSource } from '../../lib/types';
import { Badge, type BadgeVariant } from '../Badge';
import { ConfirmDialog } from '../ConfirmDialog';
import { EmptyState } from '../EmptyState';
import { Modal } from '../Modal';

type FilterMode = 'effective' | 'custom';

const PRICING_SOURCE_BADGE: Record<PricingSource, { label: string; variant: BadgeVariant }> = {
  builtin: { label: 'Built-in', variant: 'neutral' },
  db: { label: 'Custom', variant: 'info' },
  override: { label: 'Override', variant: 'warning' },
};

function formatPricePer1m(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return '$0.00';
  }
  if (value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  if (value < 1) {
    return `$${value.toFixed(3)}`;
  }
  return `$${value.toFixed(2)}`;
}

export interface PricingTabProps {
  overview: PricingOverview | null;
  loading: boolean;
  providerIds: string[];
  onChanged: () => Promise<void>;
  externalAddTrigger?: number;
}

export function PricingTab({
  overview,
  loading,
  providerIds,
  onChanged,
  externalAddTrigger = 0,
}: PricingTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('effective');
  const [pageError, setPageError] = useState<string | null>(null);

  // Add / Override / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<DynamicPricingRule | null>(null);
  const [overrideMode, setOverrideMode] = useState(false);
  const [providerPattern, setProviderPattern] = useState('*');
  const [modelPattern, setModelPattern] = useState('');
  const [inputPer1m, setInputPer1m] = useState('');
  const [outputPer1m, setOutputPer1m] = useState('');
  const [cacheReadPer1m, setCacheReadPer1m] = useState('0');
  const [cacheWritePer1m, setCacheWritePer1m] = useState('0');
  const [isActive, setIsActive] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Delete confirm state
  const [deleteTarget, setDeleteTarget] = useState<DynamicPricingRule | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Track external "Add pricing rule" button click from ProvidersPage tab header
  const [lastExternalTrigger, setLastExternalTrigger] = useState(externalAddTrigger);
  if (externalAddTrigger !== lastExternalTrigger) {
    setLastExternalTrigger(externalAddTrigger);
    setEditingRule(null);
    setOverrideMode(false);
    setProviderPattern('*');
    setModelPattern('');
    setInputPer1m('');
    setOutputPer1m('');
    setCacheReadPer1m('0');
    setCacheWritePer1m('0');
    setIsActive(true);
    setFormError(null);
    setModalOpen(true);
  }

  const openAddModal = () => {
    setEditingRule(null);
    setOverrideMode(false);
    setProviderPattern('*');
    setModelPattern('');
    setInputPer1m('');
    setOutputPer1m('');
    setCacheReadPer1m('0');
    setCacheWritePer1m('0');
    setIsActive(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openOverrideModal = (rule: DynamicPricingRule) => {
    setEditingRule(null);
    setOverrideMode(true);
    setProviderPattern(rule.providerPattern);
    setModelPattern(rule.modelPattern);
    setInputPer1m(String(rule.inputPer1m));
    setOutputPer1m(String(rule.outputPer1m));
    setCacheReadPer1m(String(rule.cacheReadPer1m));
    setCacheWritePer1m(String(rule.cacheWritePer1m));
    setIsActive(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (rule: DynamicPricingRule) => {
    setEditingRule(rule);
    setOverrideMode(false);
    setProviderPattern(rule.providerPattern);
    setModelPattern(rule.modelPattern);
    setInputPer1m(String(rule.inputPer1m));
    setOutputPer1m(String(rule.outputPer1m));
    setCacheReadPer1m(String(rule.cacheReadPer1m));
    setCacheWritePer1m(String(rule.cacheWritePer1m));
    setIsActive(rule.isActive);
    setFormError(null);
    setModalOpen(true);
  };

  const rows = useMemo(() => {
    if (!overview) {
      return [];
    }
    const base = filterMode === 'custom' ? overview.custom : overview.effective;
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return base;
    }
    return base.filter(
      (rule) =>
        rule.providerPattern.toLowerCase().includes(query) ||
        rule.modelPattern.toLowerCase().includes(query) ||
        rule.source.toLowerCase().includes(query),
    );
  }, [overview, filterMode, searchQuery]);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanedProvider = providerPattern.trim();
    const cleanedModel = modelPattern.trim();
    if (!cleanedProvider) {
      setFormError('Provider pattern is required (use "*" for all providers).');
      return;
    }
    if (!cleanedModel) {
      setFormError('Model pattern is required.');
      return;
    }

    const parsedInput = Number(inputPer1m.trim());
    const parsedOutput = Number(outputPer1m.trim());
    const parsedCacheRead = cacheReadPer1m.trim() === '' ? 0 : Number(cacheReadPer1m.trim());
    const parsedCacheWrite = cacheWritePer1m.trim() === '' ? 0 : Number(cacheWritePer1m.trim());

    if (
      !Number.isFinite(parsedInput) ||
      parsedInput < 0 ||
      !Number.isFinite(parsedOutput) ||
      parsedOutput < 0 ||
      !Number.isFinite(parsedCacheRead) ||
      parsedCacheRead < 0 ||
      !Number.isFinite(parsedCacheWrite) ||
      parsedCacheWrite < 0
    ) {
      setFormError('All prices must be valid numbers greater than or equal to 0.');
      return;
    }

    setSaving(true);
    setFormError(null);
    setPageError(null);
    try {
      if (editingRule?.id) {
        await patchPricingRule(editingRule.id, {
          inputPer1m: parsedInput,
          outputPer1m: parsedOutput,
          cacheReadPer1m: parsedCacheRead,
          cacheWritePer1m: parsedCacheWrite,
          isActive,
        });
      } else {
        await createPricingRule({
          providerPattern: cleanedProvider,
          modelPattern: cleanedModel,
          inputPer1m: parsedInput,
          outputPer1m: parsedOutput,
          cacheReadPer1m: parsedCacheRead,
          cacheWritePer1m: parsedCacheWrite,
          isActive,
        });
      }
      setModalOpen(false);
      await onChanged();
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : 'Failed to save pricing rule.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget?.id) {
      return;
    }
    setDeleting(true);
    setPageError(null);
    try {
      await deletePricingRule(deleteTarget.id);
      setDeleteTarget(null);
      await onChanged();
    } catch (error) {
      setPageError(error instanceof ApiError ? error.message : 'Failed to delete pricing rule.');
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const customCount = overview?.custom.length ?? 0;
  const effectiveCount = overview?.effective.length ?? 0;

  return (
    <div className="mt-5 space-y-4">
      {/* Search & Filter Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-[#e2e6ee] bg-white p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative min-w-[220px] flex-1 sm:max-w-sm">
          <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-2.5 text-[#6b7280]">
            <Search className="h-3.5 w-3.5" />
          </div>
          <input
            type="text"
            aria-label="Search pricing rules by provider or model"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search provider or model pattern..."
            className="w-full rounded-lg border border-[#cbd2df] bg-white py-1.5 pl-8 pr-7 text-xs text-[#111827] placeholder:text-[#6b7280]"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute inset-y-0 right-1.5 flex items-center text-[#6b7280] hover:text-[#111827]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
            <button
              type="button"
              onClick={() => setFilterMode('effective')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                filterMode === 'effective' ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
              }`}
            >
              All Effective ({effectiveCount})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('custom')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                filterMode === 'custom' ? 'bg-white text-[#111827] shadow-xs' : 'text-[#4b5563]'
              }`}
            >
              Custom Only ({customCount})
            </button>
          </div>
        </div>
      </div>

      {pageError ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#b91c1c]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{pageError}</span>
        </div>
      ) : null}

      {loading && !overview ? (
        <div className="rounded-xl border border-[#e2e6ee] bg-white p-10 text-center text-sm text-[#6b7280]">
          Loading pricing catalog...
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={DollarSign}
          title={
            filterMode === 'custom' && !searchQuery
              ? 'No custom pricing rules yet'
              : 'No matching pricing rules'
          }
          description={
            filterMode === 'custom' && !searchQuery
              ? 'Add a custom pricing rule or override any built-in model price. Changes hot-reload immediately without resetting key cooldowns.'
              : 'Adjust your search query or switch back to All Effective rules.'
          }
          action={
            <button
              type="button"
              onClick={openAddModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
            >
              <Plus className="h-4 w-4" />
              Add pricing rule
            </button>
          }
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[#e2e6ee] bg-white">
          <table className="w-full min-w-[880px] text-left text-sm">
            <thead>
              <tr className="border-b border-[#e2e6ee] bg-[#f7f8fa] text-xs font-medium text-[#4b5563]">
                <th className="px-4 py-3">Provider pattern</th>
                <th className="px-4 py-3">Model pattern</th>
                <th className="px-4 py-3">Source</th>
                <th className="px-4 py-3 text-right">Input ($/1M)</th>
                <th className="px-4 py-3 text-right">Output ($/1M)</th>
                <th className="px-4 py-3 text-right">Cache read ($/1M)</th>
                <th className="px-4 py-3 text-right">Cache write ($/1M)</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e2e6ee]">
              {rows.map((rule) => {
                const badge = PRICING_SOURCE_BADGE[rule.source];
                const isCustom = rule.id !== null;
                return (
                  <tr
                    key={rule.id ?? `${rule.source}:${rule.providerPattern}:${rule.modelPattern}`}
                    className={`hover:bg-[#f7f8fa] ${!rule.isActive ? 'opacity-60' : ''}`}
                  >
                    <td className="font-mono-code px-4 py-3 text-xs font-medium text-[#111827]">
                      {rule.providerPattern}
                    </td>
                    <td className="font-mono-code px-4 py-3 text-xs text-[#111827]">
                      {rule.modelPattern}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {!rule.isActive ? <Badge variant="neutral">Inactive</Badge> : null}
                      </div>
                    </td>
                    <td className="tabular-nums-strict px-4 py-3 text-right text-xs font-medium text-[#111827]">
                      {formatPricePer1m(rule.inputPer1m)}
                    </td>
                    <td className="tabular-nums-strict px-4 py-3 text-right text-xs font-medium text-[#111827]">
                      {formatPricePer1m(rule.outputPer1m)}
                    </td>
                    <td className="tabular-nums-strict px-4 py-3 text-right text-xs text-[#4b5563]">
                      {formatPricePer1m(rule.cacheReadPer1m)}
                    </td>
                    <td className="tabular-nums-strict px-4 py-3 text-right text-xs text-[#4b5563]">
                      {formatPricePer1m(rule.cacheWritePer1m)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {isCustom ? (
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => openEditModal(rule)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(rule)}
                            className="inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-xs font-medium text-[#b91c1c] hover:bg-[#fef2f2]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            {rule.source === 'override' ? 'Revert' : 'Delete'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => openOverrideModal(rule)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#bfdbfe] bg-[#eff6ff] px-2.5 py-1 text-xs font-medium text-[#1d4ed8] hover:bg-[#dbeafe]"
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          Override
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Add / Override / Edit Pricing Rule Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={
          editingRule
            ? `Edit pricing rule: ${editingRule.providerPattern}/${editingRule.modelPattern}`
            : overrideMode
              ? `Override built-in price: ${providerPattern}/${modelPattern}`
              : 'Add pricing rule'
        }
        description="Unit prices are USD per 1 million tokens. New rates apply to future requests immediately."
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="pricing-rule-form"
              disabled={saving}
              className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
            >
              {saving
                ? 'Saving...'
                : editingRule
                  ? 'Save changes'
                  : overrideMode
                    ? 'Save override'
                    : 'Add rule'}
            </button>
          </>
        }
      >
        <form id="pricing-rule-form" onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="pricing-provider-pattern"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Provider pattern
              </label>
              <input
                id="pricing-provider-pattern"
                type="text"
                required
                disabled={editingRule !== null}
                list="pricing-provider-suggestions"
                value={providerPattern}
                onChange={(event) => setProviderPattern(event.target.value)}
                placeholder="* or openai"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827] disabled:bg-[#f7f8fa] disabled:text-[#6b7280]"
              />
              <datalist id="pricing-provider-suggestions">
                <option value="*" />
                <option value="openai" />
                <option value="anthropic" />
                <option value="gemini" />
                {providerIds.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
            </div>

            <div>
              <label
                htmlFor="pricing-model-pattern"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Model pattern
              </label>
              <input
                id="pricing-model-pattern"
                type="text"
                required
                disabled={editingRule !== null}
                value={modelPattern}
                onChange={(event) => setModelPattern(event.target.value)}
                placeholder="e.g. gpt-4.1* or claude-sonnet-4-5"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827] disabled:bg-[#f7f8fa] disabled:text-[#6b7280]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="pricing-input"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Input ($ / 1M tokens)
              </label>
              <input
                id="pricing-input"
                type="number"
                min={0}
                step="any"
                required
                value={inputPer1m}
                onChange={(event) => setInputPer1m(event.target.value)}
                placeholder="e.g. 2.50"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>

            <div>
              <label
                htmlFor="pricing-output"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Output ($ / 1M tokens)
              </label>
              <input
                id="pricing-output"
                type="number"
                min={0}
                step="any"
                required
                value={outputPer1m}
                onChange={(event) => setOutputPer1m(event.target.value)}
                placeholder="e.g. 10.00"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>

            <div>
              <label
                htmlFor="pricing-cache-read"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Cache read ($ / 1M tokens)
              </label>
              <input
                id="pricing-cache-read"
                type="number"
                min={0}
                step="any"
                value={cacheReadPer1m}
                onChange={(event) => setCacheReadPer1m(event.target.value)}
                placeholder="0"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>

            <div>
              <label
                htmlFor="pricing-cache-write"
                className="mb-1.5 block text-sm font-medium text-[#111827]"
              >
                Cache write ($ / 1M tokens)
              </label>
              <input
                id="pricing-cache-write"
                type="number"
                min={0}
                step="any"
                value={cacheWritePer1m}
                onChange={(event) => setCacheWritePer1m(event.target.value)}
                placeholder="0"
                className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] px-3 py-2 text-sm text-[#111827]"
              />
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-sm text-[#111827]">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(event) => setIsActive(event.target.checked)}
              className="rounded border-[#cbd2df] text-[#1d4ed8]"
            />
            <span>Rule is active</span>
          </label>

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

      {/* Delete / Revert Confirm Dialog */}
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={
          deleteTarget?.source === 'override'
            ? 'Revert pricing override?'
            : 'Delete custom pricing rule?'
        }
        description={
          deleteTarget
            ? deleteTarget.source === 'override'
              ? `Deleting the override for "${deleteTarget.providerPattern}/${deleteTarget.modelPattern}" will immediately restore the built-in rate.`
              : `Deleting "${deleteTarget.providerPattern}/${deleteTarget.modelPattern}" will remove this custom pricing rule immediately.`
            : undefined
        }
        confirmLabel={deleteTarget?.source === 'override' ? 'Revert to built-in' : 'Delete rule'}
        destructive
        busy={deleting}
      />
    </div>
  );
}
