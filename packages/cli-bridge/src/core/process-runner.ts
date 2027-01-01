import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, accessSync, closeSync, openSync, readSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type IsolatedTempFile, MODEL_ID_REGEX, redactSecrets } from './types.js';

export const SAFE_CMD_ARG_REGEX = /^[a-zA-Z0-9._:@/=+{}-]+$/;
export const MAX_STDERR_BYTES = 16 * 1024;
const MAX_SHIM_READ_BYTES = 32 * 1024;
const MAX_SHEBANG_READ_BYTES = 256;
const MAX_PROBE_STDOUT_BYTES = 256 * 1024;
const POSIX_NODE_SHEBANG_REGEX = /^#!\s*\/usr\/bin\/env\s+node\s*(?:\r?\n|$)/;
const POSIX_KILL_ESCALATION_MS = 3000;
const CLEANUP_MAX_RETRIES = 20;
const CLEANUP_RETRY_DELAY_MS = 50;

const BLOCKED_ENV_EXACT_NAMES: ReadonlySet<string> = new Set([
  'cli_bridge_api_key',
  'admin_master_key',
  'encryption_master_key',
  'ai_gateway_admin_key',
  'ai_gateway_virtual_key',
  'database_url',
  'database_path',
]);

const WINDOWS_EXT_PRIORITY = ['.exe', '.com', '.cmd', '.bat'] as const;
const JS_SCRIPT_EXTS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs']);

export interface PreparedSpawnCommand {
  command: string;
  args: string[];
  shell: false;
  windowsVerbatimArguments?: boolean;
}

export interface CliProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  abortReason: 'client' | 'timeout' | null;
}

export interface RunCliProcessOptions {
  binaryPath: string;
  args: string[];
  prompt: string;
  requestId?: string;
  timeoutMs: number;
  signal: AbortSignal;
  envOverrides?: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
  extraSecrets?: readonly string[];
  tempRootDir?: string;
  tempFiles?: readonly IsolatedTempFile[];
}

export interface CliProcessHandle {
  cwd: string;
  stdout: AsyncIterable<Buffer>;
  done: Promise<CliProcessResult>;
  pid: number | undefined;
}

export interface ProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function validateModelId(model: string): string {
  if (!MODEL_ID_REGEX.test(model)) {
    throw new Error(
      `Invalid model ID "${redactSecrets(model)}". Must match ${MODEL_ID_REGEX.source}.`,
    );
  }
  return model;
}

export function appendCappedBuffer(existing: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) {
    return Buffer.alloc(0);
  }
  if (chunk.length >= maxBytes) {
    return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  }
  const combinedLength = existing.length + chunk.length;
  if (combinedLength <= maxBytes) {
    return Buffer.concat([existing, chunk], combinedLength);
  }
  const keepFromExisting = maxBytes - chunk.length;
  return Buffer.concat([existing.subarray(existing.length - keepFromExisting), chunk], maxBytes);
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (!isExistingFile(candidate)) {
    return false;
  }
  if (platform === 'win32') {
    return true;
  }
  if (JS_SCRIPT_EXTS.has(path.extname(candidate).toLowerCase())) {
    return true;
  }
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeCandidateWithExtensions(
  baseCandidate: string,
  platform: NodeJS.Platform,
): string | null {
  if (platform === 'win32') {
    const ext = path.extname(baseCandidate).toLowerCase();
    if (ext) {
      return isExecutableFile(baseCandidate, platform) ? baseCandidate : null;
    }
    for (const candidateExt of WINDOWS_EXT_PRIORITY) {
      const fullPath = `${baseCandidate}${candidateExt}`;
      if (isExecutableFile(fullPath, platform)) {
        return fullPath;
      }
    }
    return isExecutableFile(baseCandidate, platform) ? baseCandidate : null;
  }
  return isExecutableFile(baseCandidate, platform) ? baseCandidate : null;
}

export function resolveExecutablePath(
  binarySpec: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  extraSearchDirs?: readonly string[],
): string | null {
  const trimmed = binarySpec.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const hasPathSeparator = trimmed.includes('/') || trimmed.includes('\\');
  if (hasPathSeparator) {
    return probeCandidateWithExtensions(path.resolve(trimmed), platform);
  }

  if (extraSearchDirs && extraSearchDirs.length > 0) {
    for (const rawDir of extraSearchDirs) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (dir.length === 0) {
        continue;
      }
      const resolved = probeCandidateWithExtensions(path.join(dir, trimmed), platform);
      if (resolved) {
        return resolved;
      }
    }
  }

  const pathEnv = env.PATH ?? env.Path ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const directories = pathEnv
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0);

  for (const dir of directories) {
    const resolved = probeCandidateWithExtensions(path.join(dir, trimmed), platform);
    if (resolved) {
      return resolved;
    }
  }

  return null;
}

function readFilePrefixUtf8(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function extractNodeEntryFromCmdShim(shimPath: string, shimContent: string): string | null {
  const shimDir = path.dirname(shimPath);
  const quotedPattern = /"(?:%~dp0|%dp0%|%basedir%)[\\/]+([^"\r\n]+?\.(?:m?js|cjs))"/gi;
  const unquotedPattern = /(?:%~dp0|%dp0%|%basedir%)[\\/]+([^\s"\r\n]+?\.(?:m?js|cjs))/gi;

  for (const pattern of [quotedPattern, unquotedPattern]) {
    let match = pattern.exec(shimContent);
    while (match !== null) {
      const relativeTarget = match[1]?.replace(/[\\/]+/g, path.sep);
      if (relativeTarget) {
        const candidate = path.resolve(shimDir, relativeTarget);
        if (isExistingFile(candidate)) {
          return candidate;
        }
      }
      match = pattern.exec(shimContent);
    }
  }

  return null;
}

function buildSafeCmdLine(shimPath: string, args: readonly string[]): string {
  const parts = [`"${shimPath}"`];
  for (const arg of args) {
    if (arg === '') {
      parts.push('""');
    } else {
      parts.push(arg);
    }
  }
  return `"${parts.join(' ')}"`;
}

export function prepareSpawnCommand(
  resolvedPath: string,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    nodeExecPath?: string;
    readShim?: (filePath: string) => string;
  } = {},
): PreparedSpawnCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const ext = path.extname(resolvedPath).toLowerCase();

  if (JS_SCRIPT_EXTS.has(ext)) {
    return {
      command: nodeExecPath,
      args: [resolvedPath, ...args],
      shell: false,
    };
  }

  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const readShim =
      options.readShim ?? ((filePath: string) => readFilePrefixUtf8(filePath, MAX_SHIM_READ_BYTES));
    let shimContent = '';
    try {
      shimContent = readShim(resolvedPath);
    } catch {
      shimContent = '';
    }

    const jsEntry = extractNodeEntryFromCmdShim(resolvedPath, shimContent);
    if (jsEntry) {
      return {
        command: nodeExecPath,
        args: [jsEntry, ...args],
        shell: false,
      };
    }

    for (const arg of args) {
      if (arg !== '' && !SAFE_CMD_ARG_REGEX.test(arg)) {
        throw new Error(
          `Unsafe argument rejected for Windows .cmd fallback execution (binary: "${path.basename(resolvedPath)}").`,
        );
      }
    }

    const comSpec = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', buildSafeCmdLine(resolvedPath, args)],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }

  if (platform !== 'win32') {
    const readShebang =
      options.readShim ??
      ((filePath: string) => readFilePrefixUtf8(filePath, MAX_SHEBANG_READ_BYTES));
    let header = '';
    try {
      header = readShebang(resolvedPath);
    } catch {
      header = '';
    }
    if (POSIX_NODE_SHEBANG_REGEX.test(header)) {
      return {
        command: nodeExecPath,
        args: [resolvedPath, ...args],
        shell: false,
      };
    }
  }

  return {
    command: resolvedPath,
    args: [...args],
    shell: false,
  };
}

export function buildSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  envOverrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('cli_bridge_') || BLOCKED_ENV_EXACT_NAMES.has(lowerKey)) {
      continue;
    }
    filtered[key] = value;
  }

  filtered.NO_COLOR = '1';
  filtered.CI = '1';

  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('cli_bridge_') || BLOCKED_ENV_EXACT_NAMES.has(lowerKey)) {
        continue;
      }
      for (const existingKey of Object.keys(filtered)) {
        if (existingKey.toLowerCase() === lowerKey && existingKey !== key) {
          delete filtered[existingKey];
        }
      }
      filtered[key] = value;
    }
  }

  return filtered;
}

export function killProcessTree(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
): () => void {
  if (!pid || pid <= 0) {
    return () => {};
  }

  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
        }
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
    return () => {};
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return () => {};
    }
  }

  const escalationTimer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process group already exited.
      }
    }
  }, POSIX_KILL_ESCALATION_MS);

  if (typeof escalationTimer.unref === 'function') {
    escalationTimer.unref();
  }

  return () => {
    clearTimeout(escalationTimer);
  };
}

function isRetryableCleanupError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = String(error.code);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

export async function removeDirWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt <= CLEANUP_MAX_RETRIES; attempt += 1) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === CLEANUP_MAX_RETRIES || !isRetryableCleanupError(error)) {
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, CLEANUP_RETRY_DELAY_MS);
      });
    }
  }
}

function sanitizeDirSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return cleaned.length > 0 ? cleaned : randomUUID();
}

async function writeIsolatedTempFiles(
  isolatedCwd: string,
  tempFiles: readonly IsolatedTempFile[] | undefined,
): Promise<void> {
  if (!tempFiles || tempFiles.length === 0) {
    return;
  }
  const resolvedRoot = path.resolve(isolatedCwd);
  for (const file of tempFiles) {
    const targetPath = path.resolve(resolvedRoot, file.relativePath);
    const rel = path.relative(resolvedRoot, targetPath);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid isolated temp file path "${file.relativePath}"`);
    }
    await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    await writeFile(targetPath, file.content, { encoding: 'utf8', mode: 0o600 });
  }
}

export async function runCliProcess(options: RunCliProcessOptions): Promise<CliProcessHandle> {
  const prepared = prepareSpawnCommand(options.binaryPath, options.args, {
    env: options.baseEnv ?? process.env,
  });

  const tempRoot = options.tempRootDir ?? path.join(os.tmpdir(), 'ai-gw-cli-bridge');
  const dirName = `${sanitizeDirSegment(options.requestId ?? randomUUID())}-${randomUUID().slice(0, 8)}`;
  const isolatedCwd = path.join(tempRoot, dirName);
  await mkdir(isolatedCwd, { recursive: true, mode: 0o700 });

  const env = buildSubprocessEnv(options.baseEnv ?? process.env, options.envOverrides);
  const secrets = [...(options.extraSecrets ?? [])];
  const baseApiKey = (options.baseEnv ?? process.env).CLI_BRIDGE_API_KEY;
  if (baseApiKey) {
    secrets.push(baseApiKey);
  }

  let child: ReturnType<typeof spawn>;
  try {
    await writeIsolatedTempFiles(isolatedCwd, options.tempFiles);
    child = spawn(prepared.command, prepared.args, {
      cwd: isolatedCwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
  } catch (error) {
    await removeDirWithRetry(isolatedCwd);
    throw error;
  }

  let stderrBuffer: Buffer = Buffer.alloc(0);
  let abortReason: 'client' | 'timeout' | null = null;
  let cancelKillEscalation: () => void = () => {};
  let processExited = false;
  let killIssued = false;

  const triggerKill = (reason: 'client' | 'timeout'): void => {
    if (abortReason === null) {
      abortReason = reason;
    }
    if (processExited || killIssued) {
      return;
    }
    killIssued = true;
    cancelKillEscalation = killProcessTree(child.pid);
  };

  const timeoutTimer = setTimeout(() => {
    triggerKill('timeout');
  }, options.timeoutMs);
  if (typeof timeoutTimer.unref === 'function') {
    timeoutTimer.unref();
  }

  const onClientAbort = (): void => {
    triggerKill('client');
  };
  if (options.signal.aborted) {
    triggerKill('client');
  } else {
    options.signal.addEventListener('abort', onClientAbort, { once: true });
  }

  if (child.stderr) {
    child.stderr.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stderrBuffer = appendCappedBuffer(stderrBuffer, buf, MAX_STDERR_BYTES);
    });
  }

  if (child.stdin) {
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin.
    });
    if (!options.signal.aborted) {
      child.stdin.end(options.prompt, 'utf8');
    } else {
      child.stdin.end();
    }
  }

  const done = new Promise<CliProcessResult>((resolve) => {
    let settled = false;
    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      processExited = true;
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener('abort', onClientAbort);
      cancelKillEscalation();

      if (spawnError) {
        stderrBuffer = appendCappedBuffer(
          stderrBuffer,
          Buffer.from(`${spawnError.message}\n`, 'utf8'),
          MAX_STDERR_BYTES,
        );
      }

      void removeDirWithRetry(isolatedCwd).then(() => {
        resolve({
          exitCode,
          signal,
          stderr: redactSecrets(stderrBuffer.toString('utf8'), secrets),
          abortReason,
        });
      });
    };

    child.once('error', (error) => {
      finish(null, null, error);
    });

    child.once('close', (code, signal) => {
      finish(code, signal);
    });
  });

  async function* stdoutIterator(): AsyncIterable<Buffer> {
    if (!child.stdout) {
      return;
    }
    try {
      for await (const chunk of child.stdout) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      }
    } catch {
      // Stream terminated due to abort or child kill; exit result is captured by `done`.
    }
  }

  return {
    cwd: isolatedCwd,
    stdout: stdoutIterator(),
    done,
    pid: child.pid,
  };
}

export async function runShortProbe(
  binaryPath: string,
  args: readonly string[],
  options: {
    timeoutMs?: number;
    baseEnv?: NodeJS.ProcessEnv;
    envOverrides?: Record<string, string>;
    cwd?: string;
  } = {},
): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  let prepared: PreparedSpawnCommand;
  try {
    prepared = prepareSpawnCommand(binaryPath, args, { env: options.baseEnv ?? process.env });
  } catch (error) {
    return {
      exitCode: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : 'Failed to prepare probe command',
      timedOut: false,
    };
  }

  const env = buildSubprocessEnv(options.baseEnv ?? process.env, options.envOverrides);

  return new Promise<ProbeResult>((resolve) => {
    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;
    let cancelEscalation: () => void = () => {};

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(prepared.command, prepared.args, {
        cwd: options.cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : 'Failed to spawn probe',
        timedOut: false,
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      cancelEscalation = killProcessTree(child.pid);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stdoutBuf = appendCappedBuffer(stdoutBuf, buf, MAX_PROBE_STDOUT_BYTES);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stderrBuf = appendCappedBuffer(stderrBuf, buf, MAX_STDERR_BYTES);
    });

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cancelEscalation();
      resolve({
        exitCode,
        stdout: stdoutBuf.toString('utf8'),
        stderr: redactSecrets(stderrBuf.toString('utf8')),
        timedOut,
      });
    };

    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code));
  });
}
