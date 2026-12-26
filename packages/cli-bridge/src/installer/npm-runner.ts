import { statSync } from 'node:fs';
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
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findBundledNpmCliJs(
  nodeExecPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const overridePath = env.CLI_BRIDGE_NPM_CLI_JS?.trim();
  if (overridePath) {
    const resolved = path.resolve(overridePath);
    if (!isFile(resolved)) {
      throw new Error(`CLI_BRIDGE_NPM_CLI_JS does not exist or is not a file: "${resolved}"`);
    }
    return resolved;
  }

  const execDir = path.dirname(nodeExecPath);
  const candidates = [
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];

  for (const candidate of candidates) {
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

  const npmCliJs = findBundledNpmCliJs(nodeExecPath, env);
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
  // Use `--prefix .` with cwd=toolsDir so all arguments remain 100% constant / safe
  // even when toolsDir contains spaces on Windows.
  const npmBinName = platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmBin = resolveExecutablePath(npmBinName, env, platform);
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
