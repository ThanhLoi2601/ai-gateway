import { randomUUID } from 'node:crypto';
import type { ProviderType } from '../config/schema.js';
import type { AppDatabase } from '../db/client.js';
import { modelPricing } from '../db/schema.js';
import type { CanonicalUsage } from './canonical.js';

export interface PricingRule {
  providerType: ProviderType;
  modelPattern: string;
  inputPer1mUsd: number;
  outputPer1mUsd: number;
  cacheReadPer1mUsd: number;
  cacheWritePer1mUsd: number;
}

export const DEFAULT_MODEL_PRICING: readonly PricingRule[] = [
  // OpenAI
  // Reference / estimated USD per 1M token pricing for newer GPT-6 series models
  // (aligned with OpenAI flagship reasoning tier; override in SQLite model_pricing if billing differs)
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

export function seedDefaultPricing(db: AppDatabase): void {
  const now = Date.now();
  for (const rule of DEFAULT_MODEL_PRICING) {
    db.insert(modelPricing)
      .values({
        id: randomUUID(),
        providerType: rule.providerType,
        modelPattern: rule.modelPattern,
        inputPer1mUsd: rule.inputPer1mUsd,
        outputPer1mUsd: rule.outputPer1mUsd,
        cacheReadPer1mUsd: rule.cacheReadPer1mUsd,
        cacheWritePer1mUsd: rule.cacheWritePer1mUsd,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [modelPricing.providerType, modelPricing.modelPattern],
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

const PATTERN_BOUNDARY_CHARS: ReadonlySet<string> = new Set(['-', ':', '@', '_']);

function matchesModelPattern(model: string, pattern: string): boolean {
  if (model === pattern) {
    return true;
  }
  if (!model.startsWith(pattern)) {
    return false;
  }
  const nextChar = model[pattern.length];
  return nextChar !== undefined && PATTERN_BOUNDARY_CHARS.has(nextChar);
}

function findBestRuleForCandidates(
  rules: readonly PricingRule[],
  model: string,
): PricingRule | undefined {
  for (const rule of rules) {
    if (rule.modelPattern === model) {
      return rule;
    }
  }

  let best: PricingRule | undefined;
  for (const rule of rules) {
    if (matchesModelPattern(model, rule.modelPattern)) {
      if (!best || rule.modelPattern.length > best.modelPattern.length) {
        best = rule;
      }
    }
  }
  return best;
}

export class PricingService {
  private readonly db?: AppDatabase;
  private rules: PricingRule[] = [];

  constructor(options: PricingServiceOptions = {}) {
    this.db = options.db;
    if (options.rules) {
      this.rules = [...options.rules];
    } else if (this.db) {
      this.reload();
    } else {
      this.rules = [...DEFAULT_MODEL_PRICING];
    }
  }

  reload(): void {
    if (!this.db) {
      return;
    }
    const rows = this.db.select().from(modelPricing).all();
    if (rows.length === 0) {
      this.rules = [...DEFAULT_MODEL_PRICING];
      return;
    }
    const loaded: PricingRule[] = [];
    for (const row of rows) {
      if (!isProviderType(row.providerType)) {
        continue;
      }
      loaded.push({
        providerType: row.providerType,
        modelPattern: row.modelPattern,
        inputPer1mUsd: row.inputPer1mUsd,
        outputPer1mUsd: row.outputPer1mUsd,
        cacheReadPer1mUsd: row.cacheReadPer1mUsd,
        cacheWritePer1mUsd: row.cacheWritePer1mUsd,
      });
    }
    this.rules = loaded;
  }

  findPricing(providerType: ProviderType, model: string): PricingRule | undefined {
    const providerRules = this.rules.filter((rule) => rule.providerType === providerType);
    const directMatch = findBestRuleForCandidates(providerRules, model);
    if (directMatch) {
      return directMatch;
    }

    if (providerType === 'openai_compat') {
      const otherRules = this.rules.filter((rule) => rule.providerType !== 'openai_compat');
      const fullMatch = findBestRuleForCandidates(otherRules, model);
      if (fullMatch) {
        return fullMatch;
      }
      const lastSlashIndex = model.lastIndexOf('/');
      if (lastSlashIndex >= 0 && lastSlashIndex < model.length - 1) {
        const bareModel = model.slice(lastSlashIndex + 1);
        return findBestRuleForCandidates(otherRules, bareModel);
      }
    }

    return undefined;
  }

  calculateCost(providerType: ProviderType, model: string, usage: CanonicalUsage): number {
    const rule = this.findPricing(providerType, model);
    if (!rule) {
      return 0;
    }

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
      (billableInputTokens / 1_000_000) * rule.inputPer1mUsd +
      (billableOutputTokens / 1_000_000) * rule.outputPer1mUsd +
      (cacheReadTokens / 1_000_000) * rule.cacheReadPer1mUsd +
      (cacheWriteTokens / 1_000_000) * rule.cacheWritePer1mUsd;

    return Math.round(Math.max(0, cost) * 1e10) / 1e10;
  }
}
