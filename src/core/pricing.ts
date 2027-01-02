import { randomUUID } from 'node:crypto';
import type { ProviderType } from '../config/schema.js';
import type { AppDatabase } from '../db/client.js';
import { type ModelPricingRow, modelPricing } from '../db/schema.js';
import type { CanonicalUsage } from './canonical.js';

export interface PricingRule {
  providerType: ProviderType;
  modelPattern: string;
  inputPer1mUsd: number;
  outputPer1mUsd: number;
  cacheReadPer1mUsd: number;
  cacheWritePer1mUsd: number;
}

export type PricingSource = 'db' | 'builtin' | 'override';

export interface DynamicPricingRule {
  id: string | null;
  providerPattern: string;
  modelPattern: string;
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m: number;
  cacheWritePer1m: number;
  isActive: boolean;
  source: PricingSource;
  updatedAt: number | null;
}

export interface PricingOverview {
  custom: DynamicPricingRule[];
  builtin: DynamicPricingRule[];
  effective: DynamicPricingRule[];
}

export const DEFAULT_MODEL_PRICING: readonly PricingRule[] = [
  // OpenAI
  {
    providerType: 'openai',
    modelPattern: 'gpt-6.1-sol',
    inputPer1mUsd: 2.5,
    outputPer1mUsd: 15.0,
    cacheReadPer1mUsd: 0.25,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-6-luna',
    inputPer1mUsd: 2.0,
    outputPer1mUsd: 12.0,
    cacheReadPer1mUsd: 0.2,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4.1',
    inputPer1mUsd: 2.0,
    outputPer1mUsd: 8.0,
    cacheReadPer1mUsd: 0.5,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4.1-mini',
    inputPer1mUsd: 0.4,
    outputPer1mUsd: 1.6,
    cacheReadPer1mUsd: 0.1,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4.1-nano',
    inputPer1mUsd: 0.1,
    outputPer1mUsd: 0.4,
    cacheReadPer1mUsd: 0.025,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4o',
    inputPer1mUsd: 2.5,
    outputPer1mUsd: 10.0,
    cacheReadPer1mUsd: 1.25,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4o-mini',
    inputPer1mUsd: 0.15,
    outputPer1mUsd: 0.6,
    cacheReadPer1mUsd: 0.075,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'o3',
    inputPer1mUsd: 2.0,
    outputPer1mUsd: 8.0,
    cacheReadPer1mUsd: 0.5,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'openai',
    modelPattern: 'o4-mini',
    inputPer1mUsd: 1.1,
    outputPer1mUsd: 4.4,
    cacheReadPer1mUsd: 0.275,
    cacheWritePer1mUsd: 0,
  },
  // Anthropic
  {
    providerType: 'anthropic',
    modelPattern: 'claude-sonnet-4-5',
    inputPer1mUsd: 3.0,
    outputPer1mUsd: 15.0,
    cacheReadPer1mUsd: 0.3,
    cacheWritePer1mUsd: 3.75,
  },
  {
    providerType: 'anthropic',
    modelPattern: 'claude-opus-4-1',
    inputPer1mUsd: 15.0,
    outputPer1mUsd: 75.0,
    cacheReadPer1mUsd: 1.5,
    cacheWritePer1mUsd: 18.75,
  },
  {
    providerType: 'anthropic',
    modelPattern: 'claude-haiku-4-5',
    inputPer1mUsd: 1.0,
    outputPer1mUsd: 5.0,
    cacheReadPer1mUsd: 0.1,
    cacheWritePer1mUsd: 1.25,
  },
  // Gemini
  {
    providerType: 'gemini',
    modelPattern: 'gemini-2.5-pro',
    inputPer1mUsd: 1.25,
    outputPer1mUsd: 10.0,
    cacheReadPer1mUsd: 0.3125,
    cacheWritePer1mUsd: 0,
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-2.5-flash',
    inputPer1mUsd: 0.3,
    outputPer1mUsd: 2.5,
    cacheReadPer1mUsd: 0.075,
    cacheWritePer1mUsd: 0,
  },
];

const PATTERN_BOUNDARY_CHARS: ReadonlySet<string> = new Set(['-', ':', '@', '_']);

function makePatternKey(providerPattern: string, modelPattern: string): string {
  return `${providerPattern}\0${modelPattern}`;
}

function toBuiltinDynamicRules(rules: readonly PricingRule[]): DynamicPricingRule[] {
  return rules.map((rule) => ({
    id: null,
    providerPattern: rule.providerType,
    modelPattern: rule.modelPattern,
    inputPer1m: rule.inputPer1mUsd,
    outputPer1m: rule.outputPer1mUsd,
    cacheReadPer1m: rule.cacheReadPer1mUsd,
    cacheWritePer1m: rule.cacheWritePer1mUsd,
    isActive: true,
    source: 'builtin',
    updatedAt: null,
  }));
}

function isExactModelMatch(model: string, pattern: string): boolean {
  return !pattern.endsWith('*') && model === pattern;
}

function getWildcardPrefixMatchLength(model: string, pattern: string): number | null {
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    return model.startsWith(prefix) ? prefix.length : null;
  }
  if (!model.startsWith(pattern) || model === pattern) {
    return null;
  }
  const nextChar = model[pattern.length];
  return nextChar !== undefined && PATTERN_BOUNDARY_CHARS.has(nextChar) ? pattern.length : null;
}

function findExactMatch(
  rules: readonly DynamicPricingRule[],
  model: string,
): DynamicPricingRule | undefined {
  return rules.find((rule) => isExactModelMatch(model, rule.modelPattern));
}

function findLongestWildcardMatch(
  rules: readonly DynamicPricingRule[],
  model: string,
): DynamicPricingRule | undefined {
  let best: DynamicPricingRule | undefined;
  let bestLen = -1;
  for (const rule of rules) {
    const len = getWildcardPrefixMatchLength(model, rule.modelPattern);
    if (len !== null && len > bestLen) {
      best = rule;
      bestLen = len;
    }
  }
  return best;
}

function findInTier(
  rules: readonly DynamicPricingRule[],
  providerType: ProviderType,
  model: string,
  providerId?: string,
  allowCrossProviderForCompat = false,
): DynamicPricingRule | undefined {
  const providerIdRules =
    providerId && providerId !== providerType
      ? rules.filter((r) => r.providerPattern === providerId)
      : [];
  const providerTypeRules = rules.filter((r) => r.providerPattern === providerType);
  const wildcardProviderRules = rules.filter((r) => r.providerPattern === '*');

  // 1. Exact (provider, model)
  const exactById = findExactMatch(providerIdRules, model);
  if (exactById) {
    return exactById;
  }
  const exactByType = findExactMatch(providerTypeRules, model);
  if (exactByType) {
    return exactByType;
  }

  // 2. Exact (*, model)
  const exactWildcardProvider = findExactMatch(wildcardProviderRules, model);
  if (exactWildcardProvider) {
    return exactWildcardProvider;
  }

  // 3. Longest wildcard (provider, prefix*)
  const wildcardById = findLongestWildcardMatch(providerIdRules, model);
  if (wildcardById) {
    return wildcardById;
  }
  const wildcardByType = findLongestWildcardMatch(providerTypeRules, model);
  if (wildcardByType) {
    return wildcardByType;
  }

  // 4. Longest wildcard (*, prefix*)
  const wildcardAnyProvider = findLongestWildcardMatch(wildcardProviderRules, model);
  if (wildcardAnyProvider) {
    return wildcardAnyProvider;
  }

  // Optional fallback for openai_compat using bare model name (e.g. openai/gpt-4o-mini -> gpt-4o-mini)
  if (providerType === 'openai_compat') {
    const lastSlashIndex = model.lastIndexOf('/');
    const bareModel =
      lastSlashIndex >= 0 && lastSlashIndex < model.length - 1
        ? model.slice(lastSlashIndex + 1)
        : undefined;

    if (bareModel) {
      const bareExactById = findExactMatch(providerIdRules, bareModel);
      if (bareExactById) return bareExactById;
      const bareExactByType = findExactMatch(providerTypeRules, bareModel);
      if (bareExactByType) return bareExactByType;
      const bareExactWildcard = findExactMatch(wildcardProviderRules, bareModel);
      if (bareExactWildcard) return bareExactWildcard;
      const bareWildById = findLongestWildcardMatch(providerIdRules, bareModel);
      if (bareWildById) return bareWildById;
      const bareWildByType = findLongestWildcardMatch(providerTypeRules, bareModel);
      if (bareWildByType) return bareWildByType;
      const bareWildAny = findLongestWildcardMatch(wildcardProviderRules, bareModel);
      if (bareWildAny) return bareWildAny;
    }

    if (allowCrossProviderForCompat) {
      const otherRules = rules.filter(
        (r) => r.providerPattern !== 'openai_compat' && r.providerPattern !== '*',
      );
      const crossExact = findExactMatch(otherRules, model);
      if (crossExact) return crossExact;
      const crossWild = findLongestWildcardMatch(otherRules, model);
      if (crossWild) return crossWild;
      if (bareModel) {
        const bareCrossExact = findExactMatch(otherRules, bareModel);
        if (bareCrossExact) return bareCrossExact;
        const bareCrossWild = findLongestWildcardMatch(otherRules, bareModel);
        if (bareCrossWild) return bareCrossWild;
      }
    }
  }

  return undefined;
}

function computeCostFromRule(
  providerType: ProviderType,
  rule: {
    inputPer1m: number;
    outputPer1m: number;
    cacheReadPer1m: number;
    cacheWritePer1m: number;
  },
  usage: CanonicalUsage,
): number {
  const inputTokens = Math.max(0, usage.inputTokens);
  const outputTokens = Math.max(0, usage.outputTokens);
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens ?? 0);
  const reasoningTokens = Math.max(0, usage.reasoningTokens ?? 0);

  const billableInputTokens =
    providerType === 'anthropic' ? inputTokens : Math.max(0, inputTokens - cacheReadTokens);
  const billableOutputTokens =
    providerType === 'gemini' ? outputTokens + reasoningTokens : outputTokens;

  const cost =
    (billableInputTokens / 1_000_000) * rule.inputPer1m +
    (billableOutputTokens / 1_000_000) * rule.outputPer1m +
    (cacheReadTokens / 1_000_000) * rule.cacheReadPer1m +
    (cacheWriteTokens / 1_000_000) * rule.cacheWritePer1m;

  return Math.round(Math.max(0, cost) * 1e10) / 1e10;
}

export class PricingCatalog {
  private readonly customRows: readonly DynamicPricingRule[];
  private readonly activeCustomRules: readonly DynamicPricingRule[];
  private readonly builtinRules: readonly DynamicPricingRule[];

  constructor(
    dbRows: readonly ModelPricingRow[] = [],
    builtinSource: readonly PricingRule[] = DEFAULT_MODEL_PRICING,
  ) {
    this.builtinRules = toBuiltinDynamicRules(builtinSource);
    const builtinKeySet = new Set(
      this.builtinRules.map((r) => makePatternKey(r.providerPattern, r.modelPattern)),
    );

    this.customRows = dbRows.map((row) => ({
      id: row.id,
      providerPattern: row.providerPattern,
      modelPattern: row.modelPattern,
      inputPer1m: row.inputPer1m,
      outputPer1m: row.outputPer1m,
      cacheReadPer1m: row.cacheReadPer1m,
      cacheWritePer1m: row.cacheWritePer1m,
      isActive: row.isActive === 1,
      source: builtinKeySet.has(makePatternKey(row.providerPattern, row.modelPattern))
        ? 'override'
        : 'db',
      updatedAt: row.updatedAt,
    }));

    this.activeCustomRules = this.customRows.filter((row) => row.isActive);
  }

  findPricing(
    providerType: ProviderType,
    model: string,
    providerId?: string,
  ): DynamicPricingRule | undefined {
    const dbMatch = findInTier(this.activeCustomRules, providerType, model, providerId, false);
    if (dbMatch) {
      return dbMatch;
    }
    return findInTier(this.builtinRules, providerType, model, providerId, true);
  }

  calculateCost(
    providerType: ProviderType,
    model: string,
    usage: CanonicalUsage,
    providerId?: string,
  ): number {
    const rule = this.findPricing(providerType, model, providerId);
    if (!rule) {
      return 0;
    }
    return computeCostFromRule(providerType, rule, usage);
  }

  getOverview(): PricingOverview {
    const activeOverrides = new Map<string, DynamicPricingRule>();
    for (const row of this.activeCustomRules) {
      activeOverrides.set(makePatternKey(row.providerPattern, row.modelPattern), row);
    }

    const effective: DynamicPricingRule[] = [];
    const seen = new Set<string>();

    for (const row of this.activeCustomRules) {
      const key = makePatternKey(row.providerPattern, row.modelPattern);
      seen.add(key);
      effective.push(row);
    }
    for (const builtin of this.builtinRules) {
      const key = makePatternKey(builtin.providerPattern, builtin.modelPattern);
      if (!seen.has(key)) {
        effective.push(builtin);
      }
    }

    effective.sort((a, b) => {
      const providerCmp = a.providerPattern.localeCompare(b.providerPattern);
      return providerCmp !== 0 ? providerCmp : a.modelPattern.localeCompare(b.modelPattern);
    });

    return {
      custom: [...this.customRows].sort((a, b) => {
        const providerCmp = a.providerPattern.localeCompare(b.providerPattern);
        return providerCmp !== 0 ? providerCmp : a.modelPattern.localeCompare(b.modelPattern);
      }),
      builtin: [...this.builtinRules],
      effective,
    };
  }
}

export function seedDefaultPricing(db: AppDatabase): void {
  const now = Date.now();
  for (const rule of DEFAULT_MODEL_PRICING) {
    db.insert(modelPricing)
      .values({
        id: randomUUID(),
        providerPattern: rule.providerType,
        modelPattern: rule.modelPattern,
        inputPer1m: rule.inputPer1mUsd,
        outputPer1m: rule.outputPer1mUsd,
        cacheReadPer1m: rule.cacheReadPer1mUsd,
        cacheWritePer1m: rule.cacheWritePer1mUsd,
        isActive: 1,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [modelPricing.providerPattern, modelPricing.modelPattern],
      })
      .run();
  }
}

export interface PricingServiceOptions {
  db?: AppDatabase;
  rules?: readonly PricingRule[];
}

function isProviderType(value: string): value is ProviderType {
  return (
    value === 'openai' || value === 'anthropic' || value === 'gemini' || value === 'openai_compat'
  );
}

export class PricingService {
  private readonly db?: AppDatabase;
  private catalog: PricingCatalog;

  constructor(options: PricingServiceOptions = {}) {
    this.db = options.db;
    if (options.rules) {
      this.catalog = new PricingCatalog([], options.rules);
    } else if (this.db) {
      this.catalog = new PricingCatalog([], DEFAULT_MODEL_PRICING);
      this.reload();
    } else {
      this.catalog = new PricingCatalog([], DEFAULT_MODEL_PRICING);
    }
  }

  reload(): void {
    if (!this.db) {
      return;
    }
    const rows = this.db.select().from(modelPricing).all();
    this.catalog = new PricingCatalog(rows, DEFAULT_MODEL_PRICING);
  }

  getCatalog(): PricingCatalog {
    return this.catalog;
  }

  findPricing(
    providerType: ProviderType,
    model: string,
    providerId?: string,
  ): PricingRule | undefined {
    const matched = this.catalog.findPricing(providerType, model, providerId);
    if (!matched) {
      return undefined;
    }
    return {
      providerType: isProviderType(matched.providerPattern)
        ? matched.providerPattern
        : providerType,
      modelPattern: matched.modelPattern,
      inputPer1mUsd: matched.inputPer1m,
      outputPer1mUsd: matched.outputPer1m,
      cacheReadPer1mUsd: matched.cacheReadPer1m,
      cacheWritePer1mUsd: matched.cacheWritePer1m,
    };
  }

  calculateCost(
    providerType: ProviderType,
    model: string,
    usage: CanonicalUsage,
    providerId?: string,
  ): number {
    return this.catalog.calculateCost(providerType, model, usage, providerId);
  }
}
