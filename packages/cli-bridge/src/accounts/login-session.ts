import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  buildSubprocessEnv,
  killProcessTree,
  prepareSpawnCommand,
  removeDirWithRetry,
  runShortProbe,
} from '../core/process-runner.js';
import { type BridgeLogger, type CliDriverId, redactSecrets } from '../core/types.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { buildProfileEnv, ensureProfileDirectories } from './profile-env.js';
import type { AccountStore, CliAccount, SerializedCliAccount } from './store.js';

export const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
export const DEFAULT_LOGIN_RETENTION_MS = 15 * 60_000;
export const DEFAULT_LOGIN_MAX_LOG_LINES = 500;
export const DEFAULT_LOGIN_MAX_LOG_BYTES = 64 * 1024;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping intentionally matches ESC (\u001b).
const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const AUTH_URL_REGEX = /https:\/\/[^\s"'<>)\]]+/gi;
const DEVICE_CODE_CONTEXT_REGEX =
  /\b(?:code|enter|verification|device)[^\n]{0,40}?\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/i;
const DEVICE_CODE_STANDALONE_REGEX = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4,5})\s*$/;
const AWAITING_INPUT_REGEX =
  /(?:paste|enter\s+(?:the\s+)?(?:auth(?:orization)?\s+)?code|authorization\s+code|verification\s+code|enter\s+token)/i;

interface DriverAuthSpec {
  loginArgs: readonly string[];
  loginEnv?: Record<string, string>;
  statusArgs?: readonly string[];
  statusFiles: readonly string[];
}

const DRIVER_AUTH_SPECS: Readonly<Record<CliDriverId, DriverAuthSpec>> = {
  agy: {
    loginArgs: ['login', '--no-browser'],
    statusArgs: ['login', '--status'],
    statusFiles: [],
  },
  claude: {
    loginArgs: ['auth', 'login'],
    statusArgs: ['auth', 'status'],
    statusFiles: ['.credentials.json', '.claude.json', 'credentials.json'],
  },
  codex: {
    loginArgs: ['login', '--device-auth'],
    statusArgs: ['login', 'status'],
    statusFiles: ['auth.json'],
  },
  gemini: {
    loginArgs: [],
    loginEnv: { NO_BROWSER: 'true' },
    statusFiles: [
      path.join('.gemini', 'oauth_creds.json'),
      path.join('.config', 'gemini', 'oauth_creds.json'),
      path.join('.gemini', 'google_accounts.json'),
    ],
  },
  opencode: {
    loginArgs: ['auth', 'login'],
    statusFiles: [path.join('data', 'opencode', 'auth.json')],
  },
};

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, '');
}

export function extractAuthUrl(line: string): string | null {
  const clean = stripAnsi(line);
  AUTH_URL_REGEX.lastIndex = 0;
  const match = AUTH_URL_REGEX.exec(clean);
  if (!match?.[0]) {
    return null;
  }
  const trimmed = match[0].replace(/[.,;:!?)]+$/, '');
  return trimmed.startsWith('https://') ? trimmed : null;
}

export function extractDeviceCode(line: string): string | null {
  const clean = stripAnsi(line);
  const contextMatch = DEVICE_CODE_CONTEXT_REGEX.exec(clean);
  if (contextMatch?.[1]) {
    return contextMatch[1].toUpperCase();
  }
  const standaloneMatch = DEVICE_CODE_STANDALONE_REGEX.exec(clean);
  if (standaloneMatch?.[1] && !/^\d{4}-\d{4}$/.test(standaloneMatch[1])) {
    return standaloneMatch[1].toUpperCase();
  }
  return null;
}

export function detectAwaitingInput(line: string): boolean {
  return AWAITING_INPUT_REGEX.test(stripAnsi(line));
}

export interface LoginLogEntry {
  stream: 'stdout' | 'stderr';
  line: string;
  ts: number;
}

export type LoginSseEvent =
  | { event: 'log'; data: LoginLogEntry }
  | { event: 'auth_url'; data: { url: string; ts: number } }
  | { event: 'device_code'; data: { code: string; ts: number } }
  | { event: 'awaiting_input'; data: { prompt: string; ts: number } }
  | { event: 'input_sent'; data: { ok: true; ts: number } }
  | { event: 'error'; data: { message: string; code: string; ts: number } }
  | {
      event: 'done';
      data: {
        ok: boolean;
        exitCode: number | null;
        status: CliAccount['status'];
        cancelled?: boolean;
        account: SerializedCliAccount;
      };
    };

export class LoginSessionError extends Error {
  readonly status: 400 | 404 | 409 | 500 | 503;
  readonly code: string;
  readonly sessionId?: string;

  constructor(options: {
    status: 400 | 404 | 409 | 500 | 503;
    code: string;
    message: string;
    sessionId?: string;
  }) {
    super(options.message);
    this.name = 'LoginSessionError';
    this.status = options.status;
    this.code = options.code;
    this.sessionId = options.sessionId;
  }
}

interface InternalLoginSession {
  id: string;
  accountId: string;
  driver: CliDriverId;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  createdAt: number;
  expiresAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  logs: LoginLogEntry[];
  logBytes: number;
  authUrl: string | null;
  deviceCode: string | null;
  awaitingInputPrompt: string | null;
  errorEvent: { message: string; code: string; ts: number } | null;
  finalAccount: SerializedCliAccount | null;
  submittedSecrets: string[];
  listeners: Set<(event: LoginSseEvent) => void>;
  child: ReturnType<typeof spawn>;
  cwd: string;
  cancelReason: 'cancelled' | 'timeout' | null;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  retentionTimer: ReturnType<typeof setTimeout> | undefined;
  cancelEscalation: () => void;
}

export interface LoginSessionManagerOptions {
  registry: DriverRegistry;
  store: AccountStore;
  baseEnv?: NodeJS.ProcessEnv;
  logger?: BridgeLogger;
  extraSecrets?: readonly string[];
  tempRootDir?: string;
  timeoutMs?: number;
  retentionMs?: number;
  maxLogLines?: number;
  maxLogBytes?: number;
  now?: () => number;
}

export class LoginSessionManager {
  private readonly registry: DriverRegistry;
  private readonly store: AccountStore;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly logger?: BridgeLogger;
  private readonly extraSecrets: readonly string[];
  private readonly tempRootDir: string;
  private readonly timeoutMs: number;
  private readonly retentionMs: number;
  private readonly maxLogLines: number;
  private readonly maxLogBytes: number;
  private readonly now: () => number;

  private readonly sessions = new Map<string, InternalLoginSession>();
  private readonly activeSessionByAccount = new Map<string, string>();

  constructor(options: LoginSessionManagerOptions) {
    this.registry = options.registry;
    this.store = options.store;
    this.baseEnv = options.baseEnv ?? process.env;
    this.logger = options.logger;
    this.extraSecrets = options.extraSecrets ?? [];
    this.tempRootDir = options.tempRootDir ?? path.join(os.tmpdir(), 'ai-gw-cli-login');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_LOGIN_RETENTION_MS;
    this.maxLogLines = options.maxLogLines ?? DEFAULT_LOGIN_MAX_LOG_LINES;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_LOGIN_MAX_LOG_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  getActiveSessionId(accountId: string): string | null {
    return this.activeSessionByAccount.get(accountId) ?? null;
  }

  private getDetectedBinary(driver: CliDriverId): string {
    const availability = this.registry.getDriverAvailability(driver);
    if (availability.status !== 'detected' || !availability.binaryPath) {
      throw new LoginSessionError({
        status: 503,
        code: 'cli_driver_unavailable',
        message: `CLI driver "${driver}" is not installed or detected on this host.`,
      });
    }
    return availability.binaryPath;
  }

  private hasStatusFile(driver: CliDriverId, profileDir: string): boolean {
    const spec = DRIVER_AUTH_SPECS[driver];
    for (const relPath of spec.statusFiles) {
      if (existsSync(path.join(profileDir, relPath))) {
        return true;
      }
    }
    return false;
  }

  async checkAccountStatus(
    accountId: string,
  ): Promise<{ account: SerializedCliAccount; authenticated: boolean; output: string }> {
    const account = this.store.getById(accountId);
    if (!account) {
      throw new LoginSessionError({
        status: 404,
        code: 'account_not_found',
        message: `Account "${accountId}" not found.`,
      });
    }

    ensureProfileDirectories(account.driver, account.profileDir);
    const driverConfig = this.registry.getDriverConfig(account.driver);
    const spec = DRIVER_AUTH_SPECS[account.driver];
    const statusArgs = driverConfig.statusArgs ?? spec.statusArgs;

    let authenticated = false;
    let output = '';

    if (statusArgs && statusArgs.length > 0) {
      const binaryPath = this.getDetectedBinary(account.driver);
      const profileEnv = buildProfileEnv(account.driver, account.profileDir);
      const isolatedCwd = path.join(this.tempRootDir, `status-${randomUUID().slice(0, 8)}`);
      await mkdir(isolatedCwd, { recursive: true, mode: 0o700 });
      try {
        const probe = await runShortProbe(binaryPath, statusArgs, {
          timeoutMs: 10_000,
          baseEnv: this.baseEnv,
          envOverrides: profileEnv,
          cwd: isolatedCwd,
        });
        output = redactSecrets(
          `${probe.stdout}\n${probe.stderr}`.trim(),
          this.getBaseSecrets(),
        ).slice(0, 500);
        if (probe.exitCode === 0) {
          authenticated = true;
        } else if (
          spec.statusFiles.length > 0 &&
          this.hasStatusFile(account.driver, account.profileDir)
        ) {
          authenticated = true;
        }
      } finally {
        await removeDirWithRetry(isolatedCwd);
      }
    } else {
      authenticated = this.hasStatusFile(account.driver, account.profileDir);
      output = authenticated
        ? 'Auth credential file detected in isolated profile.'
        : 'No auth credential file found in isolated profile.';
    }

    const updated = this.store.updateRuntimeState(
      account.id,
      authenticated
        ? {
            status: 'authenticated',
            cooldownUntil: null,
            consecutiveErrors: 0,
            lastErrorCode: null,
          }
        : {
            status: account.status === 'authenticated' ? 'expired' : 'pending',
          },
    );

    const finalAccount = updated ?? account;
    return {
      account: this.store.serializeAccount(
        finalAccount,
        this.getActiveSessionId(finalAccount.id),
        this.now(),
      ),
      authenticated,
      output,
    };
  }

  async startLogin(
    accountId: string,
  ): Promise<{ sessionId: string; accountId: string; driver: CliDriverId; expiresAt: number }> {
    const account = this.store.getById(accountId);
    if (!account) {
      throw new LoginSessionError({
        status: 404,
        code: 'account_not_found',
        message: `Account "${accountId}" not found.`,
      });
    }

    const existingSessionId = this.activeSessionByAccount.get(accountId);
    if (existingSessionId) {
      throw new LoginSessionError({
        status: 409,
        code: 'login_in_progress',
        message: `A login session is already running for account "${account.label}".`,
        sessionId: existingSessionId,
      });
    }

    const binaryPath = this.getDetectedBinary(account.driver);
    ensureProfileDirectories(account.driver, account.profileDir);

    const driverConfig = this.registry.getDriverConfig(account.driver);
    const spec = DRIVER_AUTH_SPECS[account.driver];
    const loginArgs = [
      ...(driverConfig.loginArgs ?? spec.loginArgs),
      ...(driverConfig.extraLoginArgs ?? []),
    ];

    const sessionId = `login_${randomBytes(6).toString('hex')}`;
    const isolatedCwd = path.join(this.tempRootDir, `login-${randomUUID().slice(0, 8)}`);
    // Synchronously reserve the slot before awaiting mkdir to avoid TOCTOU races.
    this.activeSessionByAccount.set(account.id, sessionId);

    let cwdCreated = false;
    let child: ReturnType<typeof spawn>;
    let createdAt: number;
    let expiresAt: number;

    try {
      await mkdir(isolatedCwd, { recursive: true, mode: 0o700 });
      cwdCreated = true;

      if (this.activeSessionByAccount.get(account.id) !== sessionId) {
        throw new LoginSessionError({
          status: 409,
          code: 'login_cancelled',
          message: 'Login session was cancelled before start.',
        });
      }

      const envOverrides = {
        ...(spec.loginEnv ?? {}),
        ...buildProfileEnv(account.driver, account.profileDir),
      };
      const env = buildSubprocessEnv(this.baseEnv, envOverrides);

      let prepared: ReturnType<typeof prepareSpawnCommand>;
      try {
        prepared = prepareSpawnCommand(binaryPath, loginArgs, { env: this.baseEnv });
      } catch (error) {
        throw new LoginSessionError({
          status: 500,
          code: 'login_spawn_failed',
          message: error instanceof Error ? error.message : 'Failed to prepare login command.',
        });
      }

      try {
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
        throw new LoginSessionError({
          status: 500,
          code: 'login_spawn_failed',
          message: redactSecrets(
            error instanceof Error ? error.message : 'Failed to spawn login command.',
            this.getBaseSecrets(),
          ),
        });
      }

      child.stdin?.on('error', () => {
        // Ignore EPIPE if child closes stdin early.
      });

      createdAt = this.now();
      expiresAt = createdAt + this.timeoutMs;

      const session: InternalLoginSession = {
        id: sessionId,
        accountId: account.id,
        driver: account.driver,
        status: 'running',
        createdAt,
        expiresAt,
        finishedAt: null,
        exitCode: null,
        logs: [],
        logBytes: 0,
        authUrl: null,
        deviceCode: null,
        awaitingInputPrompt: null,
        errorEvent: null,
        finalAccount: null,
        submittedSecrets: [],
        listeners: new Set(),
        child,
        cwd: isolatedCwd,
        cancelReason: null,
        timeoutTimer: undefined,
        retentionTimer: undefined,
        cancelEscalation: () => {},
      };

      this.sessions.set(sessionId, session);
    } catch (error) {
      if (this.activeSessionByAccount.get(account.id) === sessionId) {
        this.activeSessionByAccount.delete(account.id);
      }
      if (cwdCreated) {
        await removeDirWithRetry(isolatedCwd);
      }
      throw error;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new LoginSessionError({
        status: 500,
        code: 'login_spawn_failed',
        message: 'Failed to register login session.',
      });
    }

    this.logger?.info('cli_login_started', {
      sessionId,
      accountId: account.id,
      driver: account.driver,
    });

    const triggerKill = (reason: 'cancelled' | 'timeout'): void => {
      if (session.status !== 'running' || session.cancelReason !== null) {
        return;
      }
      session.cancelReason = reason;
      session.cancelEscalation = killProcessTree(session.child.pid);
    };

    session.timeoutTimer = setTimeout(() => {
      triggerKill('timeout');
    }, this.timeoutMs);
    if (typeof session.timeoutTimer.unref === 'function') {
      session.timeoutTimer.unref();
    }

    const redactSessionLine = (line: string): string => {
      const secrets = [...this.getBaseSecrets(), ...session.submittedSecrets];
      return redactSecrets(line, secrets);
    };

    const pushLine = (stream: 'stdout' | 'stderr', rawLine: string): void => {
      const normalized = rawLine.replace(/\r$/, '');
      const redacted = redactSessionLine(normalized);
      const ts = this.now();

      const logEntry: LoginLogEntry = {
        stream,
        line: redacted,
        ts,
      };
      const entryBytes = Buffer.byteLength(logEntry.line, 'utf8') + 1;
      session.logs.push(logEntry);
      session.logBytes += entryBytes;

      while (
        session.logs.length > this.maxLogLines ||
        (session.logs.length > 1 && session.logBytes > this.maxLogBytes)
      ) {
        const removed = session.logs.shift();
        if (removed) {
          session.logBytes -= Buffer.byteLength(removed.line, 'utf8') + 1;
        }
      }

      this.emit(session, { event: 'log', data: logEntry });

      const cleanForExtraction = stripAnsi(redacted);
      const authUrl = extractAuthUrl(cleanForExtraction);
      if (authUrl && authUrl !== session.authUrl) {
        session.authUrl = authUrl;
        this.emit(session, { event: 'auth_url', data: { url: authUrl, ts } });
      }

      const deviceCode = extractDeviceCode(cleanForExtraction);
      if (deviceCode && deviceCode !== session.deviceCode) {
        session.deviceCode = deviceCode;
        this.emit(session, { event: 'device_code', data: { code: deviceCode, ts } });
      }

      if (detectAwaitingInput(cleanForExtraction)) {
        const prompt = cleanForExtraction.trim().slice(0, 240);
        session.awaitingInputPrompt = prompt;
        this.emit(session, { event: 'awaiting_input', data: { prompt, ts } });
      }
    };

    const attachLineDecoder = (
      streamName: 'stdout' | 'stderr',
      stream: NodeJS.ReadableStream | null,
    ): (() => void) => {
      const decoder = new StringDecoder('utf8');
      let partial = '';

      if (stream) {
        stream.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          partial += text;
          const lines = partial.split('\n');
          partial = lines.pop() ?? '';
          for (const line of lines) {
            pushLine(streamName, line);
          }
          // Flush interactive prompts that omit a trailing newline (e.g. "Enter authorization code: ").
          if (partial.length > 0 && detectAwaitingInput(redactSessionLine(partial))) {
            const prompt = stripAnsi(redactSessionLine(partial)).trim().slice(0, 240);
            if (prompt !== session.awaitingInputPrompt) {
              session.awaitingInputPrompt = prompt;
              this.emit(session, { event: 'awaiting_input', data: { prompt, ts: this.now() } });
            }
          }
        });
      }

      return () => {
        partial += decoder.end();
        if (partial.length > 0) {
          pushLine(streamName, partial);
          partial = '';
        }
      };
    };

    const flushStdout = attachLineDecoder('stdout', child.stdout);
    const flushStderr = attachLineDecoder('stderr', child.stderr);

    let finalized = false;
    const finalize = async (exitCode: number | null, spawnError?: Error): Promise<void> => {
      if (finalized) {
        return;
      }
      finalized = true;

      if (session.timeoutTimer) {
        clearTimeout(session.timeoutTimer);
        session.timeoutTimer = undefined;
      }
      session.cancelEscalation();
      flushStdout();
      flushStderr();

      if (spawnError) {
        pushLine('stderr', spawnError.message);
      }

      await removeDirWithRetry(session.cwd);

      const currentAccount = this.store.getById(session.accountId);
      let finalStatus: InternalLoginSession['status'];
      let updatedAccount: CliAccount | undefined = currentAccount;

      if (session.cancelReason === 'cancelled') {
        finalStatus = 'cancelled';
      } else if (session.cancelReason === 'timeout') {
        finalStatus = 'failed';
        session.errorEvent = {
          code: 'login_timeout',
          message: `Login session timed out after ${Math.round(this.timeoutMs / 1000)}s.`,
          ts: this.now(),
        };
      } else if (exitCode === 0 && !spawnError && currentAccount) {
        finalStatus = 'succeeded';
        const hasCliStatusProbe = Boolean(
          driverConfig.statusArgs?.length || spec.statusArgs?.length,
        );
        if (hasCliStatusProbe) {
          try {
            const probeResult = await this.checkAccountStatus(currentAccount.id);
            updatedAccount = this.store.getById(currentAccount.id);
            if (!probeResult.authenticated) {
              finalStatus = 'failed';
              session.errorEvent = {
                code: 'login_status_unverified',
                message: 'Login exited cleanly, but status probe did not confirm authentication.',
                ts: this.now(),
              };
            }
          } catch (probeError) {
            updatedAccount = this.store.updateRuntimeState(currentAccount.id, {
              status: 'authenticated',
              cooldownUntil: null,
              consecutiveErrors: 0,
              lastErrorCode: null,
            });
            this.logger?.warn('cli_login_status_probe_failed', {
              sessionId,
              accountId: currentAccount.id,
              error: probeError instanceof Error ? probeError.message : String(probeError),
            });
          }
        } else {
          updatedAccount = this.store.updateRuntimeState(currentAccount.id, {
            status: 'authenticated',
            cooldownUntil: null,
            consecutiveErrors: 0,
            lastErrorCode: null,
          });
        }
      } else {
        finalStatus = 'failed';
        session.errorEvent = {
          code: 'login_failed',
          message: spawnError
            ? redactSessionLine(spawnError.message)
            : `Login process exited with code ${exitCode ?? 'unknown'}.`,
          ts: this.now(),
        };
      }

      session.status = finalStatus;
      session.exitCode = exitCode;
      session.finishedAt = this.now();
      session.submittedSecrets.length = 0;

      if (this.activeSessionByAccount.get(session.accountId) === sessionId) {
        this.activeSessionByAccount.delete(session.accountId);
      }

      const fallbackAccount: CliAccount = updatedAccount ??
        currentAccount ?? {
          id: session.accountId,
          driver: session.driver,
          label: 'deleted',
          profileDir: '',
          status: 'error',
          isActive: false,
          cooldownUntil: null,
          consecutiveErrors: 0,
          lastErrorCode: null,
          lastUsedAt: null,
          createdAt: session.createdAt,
          updatedAt: session.finishedAt,
        };
      const serialized = this.store.serializeAccount(fallbackAccount, null, session.finishedAt);
      session.finalAccount = serialized;

      this.logger?.info('cli_login_finished', {
        sessionId,
        accountId: session.accountId,
        driver: session.driver,
        status: finalStatus,
        exitCode,
      });

      if (session.errorEvent) {
        this.emit(session, { event: 'error', data: session.errorEvent });
      }
      this.emit(session, {
        event: 'done',
        data: {
          ok: finalStatus === 'succeeded',
          exitCode,
          status: serialized.status,
          ...(finalStatus === 'cancelled' ? { cancelled: true } : {}),
          account: serialized,
        },
      });
      session.listeners.clear();

      session.retentionTimer = setTimeout(() => {
        this.sessions.delete(sessionId);
      }, this.retentionMs);
      if (typeof session.retentionTimer.unref === 'function') {
        session.retentionTimer.unref();
      }
    };

    child.once('error', (error) => {
      void finalize(null, error);
    });
    child.once('close', (code) => {
      void finalize(code);
    });

    return {
      sessionId,
      accountId: account.id,
      driver: account.driver,
      expiresAt,
    };
  }

  sendInput(accountId: string, sessionId: string, rawInput: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.accountId !== accountId) {
      throw new LoginSessionError({
        status: 404,
        code: 'login_session_not_found',
        message: `Login session "${sessionId}" not found for account "${accountId}".`,
      });
    }
    if (session.status !== 'running') {
      throw new LoginSessionError({
        status: 409,
        code: 'login_session_not_running',
        message: 'Login session is no longer running.',
      });
    }
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      throw new LoginSessionError({
        status: 400,
        code: 'invalid_login_input',
        message: 'input must be a non-empty string.',
      });
    }

    // Track submitted auth code strictly in-memory so echoed output is scrubbed from logs/SSE.
    if (!session.submittedSecrets.includes(trimmed)) {
      session.submittedSecrets.push(trimmed);
    }

    if (!session.child.stdin || session.child.stdin.destroyed) {
      throw new LoginSessionError({
        status: 409,
        code: 'login_stdin_closed',
        message: 'Login process stdin is already closed.',
      });
    }

    session.child.stdin.write(`${trimmed}\n`, 'utf8');
    // Never log or echo the submitted authorization code value.
    this.emit(session, { event: 'input_sent', data: { ok: true, ts: this.now() } });
  }

  subscribe(
    accountId: string,
    sessionId: string,
    listener: (event: LoginSseEvent) => void,
  ): { unsubscribe: () => void; finished: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session || session.accountId !== accountId) {
      throw new LoginSessionError({
        status: 404,
        code: 'login_session_not_found',
        message: `Login session "${sessionId}" not found for account "${accountId}".`,
      });
    }

    for (const log of session.logs) {
      listener({ event: 'log', data: log });
    }
    if (session.authUrl) {
      listener({ event: 'auth_url', data: { url: session.authUrl, ts: session.createdAt } });
    }
    if (session.deviceCode) {
      listener({
        event: 'device_code',
        data: { code: session.deviceCode, ts: session.createdAt },
      });
    }
    if (session.awaitingInputPrompt) {
      listener({
        event: 'awaiting_input',
        data: { prompt: session.awaitingInputPrompt, ts: session.createdAt },
      });
    }

    if (session.status !== 'running') {
      if (session.errorEvent) {
        listener({ event: 'error', data: session.errorEvent });
      }
      const account = session.finalAccount;
      if (account) {
        listener({
          event: 'done',
          data: {
            ok: session.status === 'succeeded',
            exitCode: session.exitCode,
            status: account.status,
            ...(session.status === 'cancelled' ? { cancelled: true } : {}),
            account,
          },
        });
      }
      return { unsubscribe: () => {}, finished: true };
    }

    session.listeners.add(listener);
    return {
      unsubscribe: () => {
        session.listeners.delete(listener);
      },
      finished: false,
    };
  }

  cancelSession(
    accountId: string,
    sessionId: string,
  ): { sessionId: string; cancelled: boolean; status: InternalLoginSession['status'] } {
    const session = this.sessions.get(sessionId);
    if (!session || session.accountId !== accountId) {
      throw new LoginSessionError({
        status: 404,
        code: 'login_session_not_found',
        message: `Login session "${sessionId}" not found for account "${accountId}".`,
      });
    }

    if (session.status !== 'running') {
      return { sessionId, cancelled: false, status: session.status };
    }

    if (session.cancelReason === null) {
      session.cancelReason = 'cancelled';
      session.cancelEscalation = killProcessTree(session.child.pid);
    }
    return { sessionId, cancelled: true, status: session.status };
  }

  async cancelForAccount(accountId: string): Promise<void> {
    const sessionId = this.activeSessionByAccount.get(accountId);
    if (!sessionId) {
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'running') {
      this.activeSessionByAccount.delete(accountId);
      return;
    }

    await new Promise<void>((resolve) => {
      const finishTimer = setTimeout(resolve, 2500);
      if (typeof finishTimer.unref === 'function') {
        finishTimer.unref();
      }
      session.child.once('close', () => {
        clearTimeout(finishTimer);
        resolve();
      });
      if (session.cancelReason === null) {
        session.cancelReason = 'cancelled';
        session.cancelEscalation = killProcessTree(session.child.pid);
      }
    });
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (session.timeoutTimer) {
        clearTimeout(session.timeoutTimer);
        session.timeoutTimer = undefined;
      }
      if (session.retentionTimer) {
        clearTimeout(session.retentionTimer);
        session.retentionTimer = undefined;
      }
      if (session.status === 'running') {
        session.cancelReason = 'cancelled';
        session.cancelEscalation = killProcessTree(session.child.pid);
      }
      session.listeners.clear();
    }
    this.activeSessionByAccount.clear();
  }

  private getBaseSecrets(): string[] {
    const secrets = [...this.extraSecrets];
    if (this.baseEnv.CLI_BRIDGE_API_KEY) {
      secrets.push(this.baseEnv.CLI_BRIDGE_API_KEY);
    }
    return secrets;
  }

  private emit(session: InternalLoginSession, event: LoginSseEvent): void {
    for (const listener of session.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber error.
      }
    }
  }
}
