import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { CliDriverId } from '../core/types.js';

function enforcePosixDirMode(dirPath: string): void {
  if (process.platform === 'win32') {
    return;
  }
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX permissions (e.g. FAT/WSL drvFS).
  }
}

export function buildProfileEnv(driver: CliDriverId, profileDir: string): Record<string, string> {
  const resolved = path.resolve(profileDir);
  switch (driver) {
    case 'claude':
      return {
        CLAUDE_CONFIG_DIR: resolved,
      };
    case 'codex':
      return {
        CODEX_HOME: resolved,
      };
    case 'gemini':
      return {
        HOME: resolved,
        USERPROFILE: resolved,
        XDG_CONFIG_HOME: path.join(resolved, '.config'),
        GEMINI_CLI_HOME: resolved,
      };
    case 'opencode':
      return {
        XDG_CONFIG_HOME: path.join(resolved, 'config'),
        XDG_DATA_HOME: path.join(resolved, 'data'),
        XDG_STATE_HOME: path.join(resolved, 'state'),
      };
    case 'agy':
      return {
        HOME: resolved,
        USERPROFILE: resolved,
        APPDATA: path.join(resolved, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(resolved, 'AppData', 'Local'),
      };
  }
}

export function ensureProfileDirectories(driver: CliDriverId, profileDir: string): void {
  const resolved = path.resolve(profileDir);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  enforcePosixDirMode(resolved);

  const env = buildProfileEnv(driver, resolved);
  for (const dirPath of Object.values(env)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    enforcePosixDirMode(dirPath);
  }
}
