import { CLI_DRIVER_IDS, type CliDriverId } from '../core/types.js';

export type CliInstallMethod = 'npm' | 'manual';
export type MultiAccountSupport = 'isolated' | 'single-or-isolated';

export interface CliCatalogEntry {
  readonly driver: CliDriverId;
  readonly displayName: string;
  readonly installMethod: CliInstallMethod;
  readonly packageName: string | null;
  readonly manualInstallUrl: string | null;
  readonly multiAccountSupport: MultiAccountSupport;
}

export const CLI_CATALOG: Readonly<Record<CliDriverId, CliCatalogEntry>> = {
  agy: {
    driver: 'agy',
    displayName: 'Antigravity (agy)',
    installMethod: 'manual',
    packageName: null,
    manualInstallUrl: 'https://antigravity.google/download',
    multiAccountSupport: 'single-or-isolated',
  },
  claude: {
    driver: 'claude',
    displayName: 'Claude Code',
    installMethod: 'npm',
    packageName: '@anthropic-ai/claude-code',
    manualInstallUrl: null,
    multiAccountSupport: 'isolated',
  },
  gemini: {
    driver: 'gemini',
    displayName: 'Gemini CLI',
    installMethod: 'npm',
    packageName: '@google/gemini-cli',
    manualInstallUrl: null,
    multiAccountSupport: 'isolated',
  },
  codex: {
    driver: 'codex',
    displayName: 'OpenAI Codex CLI',
    installMethod: 'npm',
    packageName: '@openai/codex',
    manualInstallUrl: null,
    multiAccountSupport: 'isolated',
  },
  opencode: {
    driver: 'opencode',
    displayName: 'OpenCode CLI',
    installMethod: 'npm',
    packageName: 'opencode-ai',
    manualInstallUrl: null,
    multiAccountSupport: 'isolated',
  },
};

export function isWhitelistedDriverId(value: string): value is CliDriverId {
  return (CLI_DRIVER_IDS as readonly string[]).includes(value);
}

export function getCliCatalogEntry(driver: string): CliCatalogEntry | undefined {
  if (!isWhitelistedDriverId(driver)) {
    return undefined;
  }
  return CLI_CATALOG[driver];
}
