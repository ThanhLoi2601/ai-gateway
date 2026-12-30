import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  type PreparedSpawnCommand,
  prepareSpawnCommand,
  resolveExecutablePath,
} from '../core/process-runner.js';

export interface ResolveNpmInstallCommandOptions {
  packageName: string;
  toolsDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  posixSystemCandidates?: readonly string[];
}

const DEFAULT_POSIX_NPM_CLI_CANDIDATES: readonly string[] = [
  '/usr/share/nodejs/npm/bin/npm-cli.js',
  '/usr/share/npm/bin/npm-cli.js',
  '/usr/lib/node_modules/npm/bin/npm-cli.js',
  '/usr/lib64/node_modules/npm/bin/npm-cli.js',
];

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function collectNodeExecDirs(nodeExecPath: string): string[] {
  const dirs: string[] = [path.dirname(nodeExecPath)];
  try {
    const realExecDir = path.dirname(realpathSync(nodeExecPath));
    if (!dirs.includes(realExecDir)) {
      dirs.push(realExecDir);
    }
  } catch {
    // Ignore when nodeExecPath is mocked or does not exist on disk.
  }
  return dirs;
}

export function findBundledNpmCliJs(
  nodeExecPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  posixSystemCandidates: readonly string[] = DEFAULT_POSIX_NPM_CLI_CANDIDATES,
): string | null {
  const overridePath = env.CLI_BRIDGE_NPM_CLI_JS?.trim();
  if (overridePath) {
    const resolved = path.resolve(overridePath);
    if (!isFile(resolved)) {
      throw new Error(`CLI_BRIDGE_NPM_CLI_JS does not exist or is not a file: "${resolved}"`);
    }
    return resolved;
  }

  const candidates: string[] = [];
  for (const execDir of collectNodeExecDirs(nodeExecPath)) {
    candidates.push(
      path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    );
    if (platform !== 'win32') {
      candidates.push(
        path.resolve(execDir, '..', 'lib64', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      );
    }
  }

  if (platform !== 'win32') {
    candidates.push(...posixSystemCandidates);
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (isFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function resolveNpmInstallCommand(
  options: ResolveNpmInstallCommandOptions,
): PreparedSpawnCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const packageSpec = `${options.packageName}@latest`;

  const npmCliJs = findBundledNpmCliJs(nodeExecPath, env, platform, options.posixSystemCandidates);
  if (npmCliJs) {
    return {
      command: nodeExecPath,
      args: [
        npmCliJs,
        'install',
        '--prefix',
        options.toolsDir,
        '--no-audit',
        '--no-fund',
        '--loglevel',
        'http',
        packageSpec,
      ],
      shell: false,
    };
  }

  // Fallback only when npm-cli.js is not found next to nodeExecPath.
  // Search sibling Node bin dirs before PATH so nvm/fnm/tarball installs work under systemd.
  // Use `--prefix .` with cwd=toolsDir so all arguments remain 100% constant / safe
  // even when toolsDir contains spaces on Windows.
  const npmBinName = platform === 'win32' ? 'npm.cmd' : 'npm';
  const nodeExecDirs = collectNodeExecDirs(nodeExecPath);
  const npmBin = resolveExecutablePath(npmBinName, env, platform, nodeExecDirs);
  if (!npmBin) {
    throw new Error('Could not locate npm-cli.js or npm executable.');
  }

  return prepareSpawnCommand(
    npmBin,
    ['install', '--prefix', '.', '--no-audit', '--no-fund', '--loglevel', 'http', packageSpec],
    {
      platform,
      env,
      nodeExecPath,
    },
  );
}
