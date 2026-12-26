import type { CliAccountItem, CliDriverId } from './types.js';

export const ACCOUNT_LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

/**
 * Validates that a URL uses an explicit http: or https: scheme.
 * Returns the normalized href or null if invalid or unsafe.
 */
export function validateSafeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Generates the next available `<driver>-<n>` label for a driver,
 * skipping any labels already taken (case-insensitive).
 */
export function generateNextAccountLabel(
  driver: CliDriverId,
  existingAccounts: ReadonlyArray<Pick<CliAccountItem, 'driver' | 'label'>>,
  extraTakenLabels?: ReadonlySet<string>,
): string {
  const taken = new Set<string>();
  for (const account of existingAccounts) {
    if (account.driver === driver) {
      taken.add(account.label.toLowerCase());
    }
  }
  if (extraTakenLabels) {
    for (const label of extraTakenLabels) {
      taken.add(label.toLowerCase());
    }
  }

  let index = 1;
  while (taken.has(`${driver}-${index}`.toLowerCase())) {
    index += 1;
  }
  return `${driver}-${index}`;
}
