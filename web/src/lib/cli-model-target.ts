import { ACCOUNT_LABEL_REGEX } from './cli-accounts.js';
import type {
  CliAccountItem,
  CliBridgeModelItem,
  CliDriverId,
  CliToolInfo,
  ProviderItem,
} from './types.js';

export const CLI_DRIVER_ORDER: readonly CliDriverId[] = [
  'agy',
  'codex',
  'claude',
  'gemini',
  'opencode',
];

export const CLI_DRIVER_DISPLAY_NAMES: Record<CliDriverId, string> = {
  agy: 'Antigravity',
  codex: 'Codex CLI',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
};

export const CUSTOM_MODEL_OPTION_VALUE = '__custom__';

export interface ParsedCliModelTarget {
  driver: CliDriverId;
  accountLabel: string;
  model: string;
}

export interface ComposeCliModelTargetInput {
  driver: CliDriverId | '';
  accountLabel?: string | null;
  model?: string | null;
}

export interface ProvidersDeepLink {
  tab?: 'providers' | 'credentials' | 'aliases';
  newAliasProvider?: string;
  newAliasModel?: string;
}

export function isCliDriverId(value: string): value is CliDriverId {
  return (CLI_DRIVER_ORDER as readonly string[]).includes(value);
}

/**
 * Determines whether a provider entry represents the Host CLI Bridge.
 */
export function isCliBridgeProvider(
  providerId: string,
  provider?: Pick<ProviderItem, 'id' | 'presetId' | 'baseUrl'>,
): boolean {
  if (providerId === 'host-cli-bridge') {
    return true;
  }
  if (!provider) {
    return false;
  }
  if (provider.id === 'host-cli-bridge' || provider.presetId === 'host-cli-bridge') {
    return true;
  }
  try {
    const parsed = new URL(provider.baseUrl);
    if (parsed.port === '8790') {
      return true;
    }
    if (parsed.hostname.toLowerCase().includes('cli-bridge')) {
      return true;
    }
  } catch {
    // Ignore malformed baseUrl strings.
  }
  return false;
}

/**
 * Parses a CLI Bridge target model string into its structured parts.
 * Supports all 4 forms:
 * - `<driver>`
 * - `<driver>/<model>` (including models containing `/`)
 * - `<driver>@<label>`
 * - `<driver>@<label>/<model>`
 *
 * Returns `null` when the string is empty or does not match a valid CLI driver syntax.
 */
export function parseCliModelTarget(raw: string): ParsedCliModelTarget | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const slashIdx = trimmed.indexOf('/');
  const headPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const modelPart = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : '';

  if (slashIdx >= 0 && modelPart.trim().length === 0) {
    return null;
  }

  const firstAt = headPart.indexOf('@');
  const lastAt = headPart.lastIndexOf('@');
  if (firstAt !== lastAt) {
    return null;
  }

  const driverPart = firstAt >= 0 ? headPart.slice(0, firstAt) : headPart;
  const accountLabel = firstAt >= 0 ? headPart.slice(firstAt + 1) : '';

  if (!isCliDriverId(driverPart)) {
    return null;
  }

  if (firstAt >= 0 && !ACCOUNT_LABEL_REGEX.test(accountLabel)) {
    return null;
  }

  return {
    driver: driverPart,
    accountLabel,
    model: modelPart.trim(),
  };
}

/**
 * Composes structured CLI target parts back into the canonical CLI Bridge model string.
 */
export function composeCliModelTarget(input: ComposeCliModelTargetInput): string {
  if (!input.driver) {
    return '';
  }
  const label = input.accountLabel?.trim() ?? '';
  const model = input.model?.trim() ?? '';
  const head = label.length > 0 ? `${input.driver}@${label}` : input.driver;
  return model.length > 0 ? `${head}/${model}` : head;
}

/**
 * Filters live models from `/admin/cli-bridge/models` for a given driver,
 * returning deduplicated model identifiers without the `<driver>/` prefix.
 */
export function filterModelsForDriver(
  models: ReadonlyArray<CliBridgeModelItem>,
  driver: CliDriverId,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const prefix = `${driver}/`;

  for (const item of models) {
    if (item.driver !== driver) {
      continue;
    }
    let modelName: string | null = item.model;
    if (modelName === null && item.id.startsWith(prefix)) {
      modelName = item.id.slice(prefix.length);
    }
    if (!modelName) {
      continue;
    }
    const cleaned = modelName.trim();
    if (cleaned.length === 0 || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    result.push(cleaned);
  }

  return result;
}

/**
 * Resolves the `<select>` value and whether custom model input should be shown
 * for a parsed model string against the live known model list.
 */
export function resolveModelPickerSelection(
  model: string,
  knownModels: ReadonlyArray<string>,
  options?: { loading?: boolean; forceCustom?: boolean },
): { selectValue: string; isCustom: boolean } {
  if (options?.forceCustom) {
    return { selectValue: CUSTOM_MODEL_OPTION_VALUE, isCustom: true };
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    return { selectValue: '', isCustom: false };
  }
  if (knownModels.includes(trimmed)) {
    return { selectValue: trimmed, isCustom: false };
  }
  if (options?.loading) {
    return { selectValue: trimmed, isCustom: false };
  }
  return { selectValue: CUSTOM_MODEL_OPTION_VALUE, isCustom: true };
}

/**
 * Orders CLI drivers so installed (detected and enabled) CLIs appear first.
 */
export function partitionCliDriversForPicker(clis: ReadonlyArray<CliToolInfo>): {
  installed: Array<{ driver: CliDriverId; displayName: string; statusLabel: string }>;
  unavailable: Array<{ driver: CliDriverId; displayName: string; statusLabel: string }>;
} {
  const byDriver = new Map<CliDriverId, CliToolInfo>();
  for (const cli of clis) {
    byDriver.set(cli.driver, cli);
  }

  const installed: Array<{ driver: CliDriverId; displayName: string; statusLabel: string }> = [];
  const unavailable: Array<{ driver: CliDriverId; displayName: string; statusLabel: string }> = [];

  for (const driver of CLI_DRIVER_ORDER) {
    const info = byDriver.get(driver);
    const displayName = info?.displayName ?? CLI_DRIVER_DISPLAY_NAMES[driver];
    if (info && info.status === 'detected' && !info.disabled) {
      installed.push({
        driver,
        displayName,
        statusLabel: 'Installed',
      });
    } else {
      unavailable.push({
        driver,
        displayName,
        statusLabel: info?.disabled ? 'Disabled' : 'Not installed',
      });
    }
  }

  return { installed, unavailable };
}

/**
 * Formats an account option label with a concise runtime status tag.
 */
export function formatAccountOptionLabel(
  account: Pick<CliAccountItem, 'label' | 'status' | 'isActive' | 'health' | 'cooldownUntil'>,
  nowMs = Date.now(),
): string {
  if (!account.isActive) {
    return `${account.label} (paused)`;
  }
  if (account.status === 'authenticated') {
    const inCooldown =
      account.health === 'cooldown' ||
      (account.cooldownUntil !== null && account.cooldownUntil > nowMs);
    return inCooldown ? `${account.label} (cooldown)` : `${account.label} (ready)`;
  }
  return `${account.label} (${account.status})`;
}

/**
 * Generates a readable, collision-free suggested alias name for a CLI model string.
 */
export function suggestAliasNameFromCliModel(
  modelString: string,
  existingAliases: ReadonlyArray<string> = [],
): string {
  const parsed = parseCliModelTarget(modelString);
  let base: string;

  if (parsed) {
    const { driver, accountLabel, model } = parsed;
    if (model.length > 0) {
      const modelSlug = model
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
      const startsWithDriver = modelSlug.toLowerCase().startsWith(driver.toLowerCase());
      if (accountLabel.length > 0) {
        base = startsWithDriver
          ? `${modelSlug}-${accountLabel}`
          : `${driver}-${accountLabel}-${modelSlug}`;
      } else {
        base = startsWithDriver ? modelSlug : `${driver}-${modelSlug}`;
      }
    } else if (accountLabel.length > 0) {
      const lowerLabel = accountLabel.toLowerCase();
      const lowerDriver = driver.toLowerCase();
      base =
        lowerLabel === lowerDriver || lowerLabel.startsWith(`${lowerDriver}-`)
          ? accountLabel
          : `${driver}-${accountLabel}`;
    } else {
      base = `${driver}-cli`;
    }
  } else {
    base = modelString
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  const sanitized = (base || 'cli-alias').slice(0, 64);
  const taken = new Set(existingAliases.map((item) => item.toLowerCase()));
  if (!taken.has(sanitized.toLowerCase())) {
    return sanitized;
  }

  let suffix = 2;
  while (taken.has(`${sanitized}-${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  return `${sanitized}-${suffix}`;
}

export function buildUseInAliasSearch(modelString: string, providerId = 'host-cli-bridge'): string {
  const params = new URLSearchParams();
  params.set('tab', 'aliases');
  params.set('newAliasProvider', providerId);
  params.set('newAliasModel', modelString);
  return `?${params.toString()}`;
}

export function buildUseInAliasHref(modelString: string, providerId = 'host-cli-bridge'): string {
  return `/ui/providers${buildUseInAliasSearch(modelString, providerId)}`;
}

export function parseProvidersDeepLink(search: string): ProvidersDeepLink | null {
  if (!search || search === '?') {
    return null;
  }
  const params = new URLSearchParams(search);
  const rawTab = params.get('tab');
  const tab =
    rawTab === 'providers' || rawTab === 'credentials' || rawTab === 'aliases' ? rawTab : undefined;
  const newAliasProvider = params.get('newAliasProvider')?.trim() || undefined;
  const newAliasModel = params.get('newAliasModel')?.trim() || undefined;

  if (!tab && !newAliasProvider && !newAliasModel) {
    return null;
  }

  return {
    tab,
    newAliasProvider,
    newAliasModel,
  };
}
