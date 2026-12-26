import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { buildSubprocessEnv, killProcessTree } from '../core/process-runner.js';
import {
  type BridgeLogger,
  type CliAvailability,
  type CliDriverId,
  redactSecrets,
} from '../core/types.js';
import type { DriverRegistry } from '../drivers/registry.js';
import { getCliCatalogEntry } from './catalog.js';
import { resolveNpmInstallCommand } from './npm-runner.js';

export const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
export const DEFAULT_JOB_RETENTION_MS = 15 * 60_000;
export const DEFAULT_MAX_LOG_LINES = 500;
export const DEFAULT_MAX_LOG_BYTES = 64 * 1024;

export type InstallJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface InstallLogEntry {
  stream: 'stdout' | 'stderr';
  line: string;
  ts: number;
}

export type InstallSseEvent =
  | { event: 'log'; data: InstallLogEntry }
  | {
      event: 'status';
      data: { jobId: string; driver: CliDriverId; status: InstallJobStatus; ts: number };
    }
  | {
      event: 'done';
      data: {
        jobId: string;
        driver: CliDriverId;
        ok: boolean;
        exitCode: number | null;
        status: InstallJobStatus;
        error?: string;
        cli: CliAvailability & { driver: CliDriverId };
      };
    };

export class InstallJobError extends Error {
  readonly status: 400 | 404 | 409 | 500;
  readonly code: string;
  readonly jobId?: string;
  readonly activeJobId?: string;
  readonly manualInstallUrl?: string | null;

  constructor(options: {
    status: 400 | 404 | 409 | 500;
    code: string;
    message: string;
    jobId?: string;
    activeJobId?: string;
    manualInstallUrl?: string | null;
  }) {
    super(options.message);
    this.name = 'InstallJobError';
    this.status = options.status;
    this.code = options.code;
    this.jobId = options.jobId;
    this.activeJobId = options.activeJobId;
    this.manualInstallUrl = options.manualInstallUrl;
  }
}

interface InternalInstallJob {
  id: string;
  driver: CliDriverId;
  packageName: string;
  status: InstallJobStatus;
  createdAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  error?: string;
  cliResult?: CliAvailability & { driver: CliDriverId };
  logs: InstallLogEntry[];
  logBytes: number;
  listeners: Set<(event: InstallSseEvent) => void>;
  abortController: AbortController;
  cancelReason: 'cancelled' | 'timeout' | null;
  childPid: number | undefined;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  retentionTimer: ReturnType<typeof setTimeout> | undefined;
  cancelEscalation: () => void;
}

export interface InstallJobManagerOptions {
  registry: DriverRegistry;
  toolsDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  logger?: BridgeLogger;
  extraSecrets?: readonly string[];
  timeoutMs?: number;
  retentionMs?: number;
  maxLogLines?: number;
  maxLogBytes?: number;
  now?: () => number;
}

export interface InstallJobSnapshot {
  jobId: string;
  driver: CliDriverId;
  packageName: string;
  status: InstallJobStatus;
  createdAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  error?: string;
}

export class InstallJobManager {
  private readonly registry: DriverRegistry;
  private readonly toolsDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly logger?: BridgeLogger;
  private readonly extraSecrets: readonly string[];
  private readonly timeoutMs: number;
  private readonly retentionMs: number;
  private readonly maxLogLines: number;
  private readonly maxLogBytes: number;
  private readonly now: () => number;

  private readonly jobs = new Map<string, InternalInstallJob>();
  private readonly activeJobByDriver = new Map<CliDriverId, string>();

  constructor(options: InstallJobManagerOptions) {
    this.registry = options.registry;
    this.toolsDir = options.toolsDir;
    this.baseEnv = options.baseEnv ?? process.env;
    this.logger = options.logger;
    this.extraSecrets = options.extraSecrets ?? [];
    this.timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_JOB_RETENTION_MS;
    this.maxLogLines = options.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  getActiveJobId(driver: CliDriverId): string | null {
    return this.activeJobByDriver.get(driver) ?? null;
  }

  getJob(jobId: string): InstallJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    if (!job) {
      return undefined;
    }
    return {
      jobId: job.id,
      driver: job.driver,
      packageName: job.packageName,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
    };
  }

  startInstall(rawDriver: string): { jobId: string; driver: CliDriverId; packageName: string } {
    const entry = getCliCatalogEntry(rawDriver);
    if (!entry) {
      throw new InstallJobError({
        status: 400,
        code: 'invalid_driver',
        message: `Unknown CLI driver "${rawDriver}".`,
      });
    }

    if (entry.installMethod !== 'npm' || !entry.packageName) {
      throw new InstallJobError({
        status: 400,
        code: 'manual_install_required',
        message: `CLI driver "${entry.driver}" cannot be installed via npm and requires manual installation.`,
        manualInstallUrl: entry.manualInstallUrl,
      });
    }

    const existingJobId = this.activeJobByDriver.get(entry.driver);
    if (existingJobId) {
      throw new InstallJobError({
        status: 409,
        code: 'install_in_progress',
        message: `An install job is already running for "${entry.driver}".`,
        jobId: existingJobId,
        activeJobId: existingJobId,
      });
    }

    const env = buildSubprocessEnv(this.baseEnv);
    const secrets = [...this.extraSecrets];
    if (this.baseEnv.CLI_BRIDGE_API_KEY) {
      secrets.push(this.baseEnv.CLI_BRIDGE_API_KEY);
    }

    let prepared: ReturnType<typeof resolveNpmInstallCommand>;
    try {
      mkdirSync(this.toolsDir, { recursive: true });
      prepared = resolveNpmInstallCommand({
        packageName: entry.packageName,
        toolsDir: this.toolsDir,
        env: this.baseEnv,
      });
    } catch (error) {
      throw new InstallJobError({
        status: 500,
        code: 'install_prepare_failed',
        message: redactSecrets(
          error instanceof Error ? error.message : 'Failed to prepare npm installer command.',
          secrets,
        ),
      });
    }

    const jobId = `job_${randomBytes(6).toString('hex')}`;
    const job: InternalInstallJob = {
      id: jobId,
      driver: entry.driver,
      packageName: entry.packageName,
      status: 'running',
      createdAt: this.now(),
      finishedAt: null,
      exitCode: null,
      logs: [],
      logBytes: 0,
      listeners: new Set(),
      abortController: new AbortController(),
      cancelReason: null,
      childPid: undefined,
      timeoutTimer: undefined,
      retentionTimer: undefined,
      cancelEscalation: () => {},
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(prepared.command, prepared.args, {
        cwd: this.toolsDir,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      });
    } catch (error) {
      throw new InstallJobError({
        status: 500,
        code: 'install_spawn_failed',
        message: redactSecrets(
          error instanceof Error ? error.message : 'Failed to start npm installer process.',
          secrets,
        ),
      });
    }

    job.childPid = child.pid;
    this.jobs.set(jobId, job);
    this.activeJobByDriver.set(entry.driver, jobId);

    this.logger?.info('cli_install_started', {
      jobId,
      driver: entry.driver,
      packageName: entry.packageName,
      toolsDir: this.toolsDir,
    });

    const triggerKill = (reason: 'cancelled' | 'timeout'): void => {
      if (job.status !== 'running' || job.cancelReason !== null) {
        return;
      }
      job.cancelReason = reason;
      job.abortController.abort(new Error(`Install job ${reason}`));
    };

    job.timeoutTimer = setTimeout(() => {
      triggerKill('timeout');
    }, this.timeoutMs);
    if (typeof job.timeoutTimer.unref === 'function') {
      job.timeoutTimer.unref();
    }

    job.abortController.signal.addEventListener(
      'abort',
      () => {
        if (job.cancelReason === null) {
          job.cancelReason = 'cancelled';
        }
        job.cancelEscalation = killProcessTree(job.childPid);
      },
      { once: true },
    );

    const pushLog = (stream: 'stdout' | 'stderr', rawLine: string): void => {
      const cleaned = redactSecrets(rawLine.replace(/\r$/, ''), secrets);
      const entryLog: InstallLogEntry = {
        stream,
        line: cleaned,
        ts: this.now(),
      };
      const entryBytes = Buffer.byteLength(entryLog.line, 'utf8') + 1;
      job.logs.push(entryLog);
      job.logBytes += entryBytes;

      while (
        job.logs.length > this.maxLogLines ||
        (job.logs.length > 1 && job.logBytes > this.maxLogBytes)
      ) {
        const removed = job.logs.shift();
        if (removed) {
          job.logBytes -= Buffer.byteLength(removed.line, 'utf8') + 1;
        }
      }

      this.emit(job, { event: 'log', data: entryLog });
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
            pushLog(streamName, line);
          }
        });
      }

      return () => {
        partial += decoder.end();
        if (partial.length > 0) {
          pushLog(streamName, partial);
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

      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      job.cancelEscalation();
      flushStdout();
      flushStderr();

      if (spawnError) {
        pushLog('stderr', spawnError.message);
      }

      let finalStatus: InstallJobStatus;
      let errorMessage: string | undefined;

      if (job.cancelReason === 'cancelled') {
        finalStatus = 'cancelled';
        errorMessage = 'Installation cancelled.';
      } else if (job.cancelReason === 'timeout') {
        finalStatus = 'failed';
        errorMessage = `Installation timed out after ${Math.round(this.timeoutMs / 1000)}s.`;
      } else if (exitCode === 0 && !spawnError) {
        finalStatus = 'succeeded';
      } else {
        finalStatus = 'failed';
        errorMessage = spawnError
          ? redactSecrets(spawnError.message, secrets)
          : `npm exited with code ${exitCode ?? 'unknown'}.`;
      }

      let availability = this.registry.getDriverAvailability(entry.driver);
      if (finalStatus === 'succeeded') {
        try {
          availability = await this.registry.refreshDriver(entry.driver);
        } catch (refreshError) {
          this.logger?.warn('cli_install_refresh_failed', {
            jobId,
            driver: entry.driver,
            error: refreshError instanceof Error ? refreshError.message : String(refreshError),
          });
        }
      }

      const cliResult = { driver: entry.driver, ...availability };
      job.status = finalStatus;
      job.exitCode = exitCode;
      job.finishedAt = this.now();
      job.error = errorMessage;
      job.cliResult = cliResult;

      if (this.activeJobByDriver.get(entry.driver) === jobId) {
        this.activeJobByDriver.delete(entry.driver);
      }

      this.logger?.info('cli_install_finished', {
        jobId,
        driver: entry.driver,
        status: finalStatus,
        exitCode,
        detected: availability.status === 'detected',
      });

      this.emit(job, {
        event: 'status',
        data: { jobId, driver: entry.driver, status: finalStatus, ts: job.finishedAt },
      });
      this.emit(job, {
        event: 'done',
        data: {
          jobId,
          driver: entry.driver,
          ok: finalStatus === 'succeeded',
          exitCode,
          status: finalStatus,
          ...(errorMessage ? { error: errorMessage } : {}),
          cli: cliResult,
        },
      });
      job.listeners.clear();

      job.retentionTimer = setTimeout(() => {
        this.jobs.delete(jobId);
      }, this.retentionMs);
      if (typeof job.retentionTimer.unref === 'function') {
        job.retentionTimer.unref();
      }
    };

    child.once('error', (error) => {
      void finalize(null, error);
    });

    child.once('close', (code) => {
      void finalize(code);
    });

    return {
      jobId,
      driver: entry.driver,
      packageName: entry.packageName,
    };
  }

  subscribe(
    jobId: string,
    listener: (event: InstallSseEvent) => void,
  ): { unsubscribe: () => void; finished: boolean } {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new InstallJobError({
        status: 404,
        code: 'job_not_found',
        message: `Install job "${jobId}" was not found or has expired.`,
      });
    }

    listener({
      event: 'status',
      data: {
        jobId: job.id,
        driver: job.driver,
        status: 'running',
        ts: job.createdAt,
      },
    });

    for (const log of job.logs) {
      listener({ event: 'log', data: log });
    }

    if (job.status !== 'running') {
      listener({
        event: 'status',
        data: {
          jobId: job.id,
          driver: job.driver,
          status: job.status,
          ts: job.finishedAt ?? this.now(),
        },
      });
      const cli = job.cliResult ?? {
        driver: job.driver,
        ...this.registry.getDriverAvailability(job.driver),
      };
      listener({
        event: 'done',
        data: {
          jobId: job.id,
          driver: job.driver,
          ok: job.status === 'succeeded',
          exitCode: job.exitCode,
          status: job.status,
          ...(job.error ? { error: job.error } : {}),
          cli,
        },
      });
      return { unsubscribe: () => {}, finished: true };
    }

    job.listeners.add(listener);
    return {
      unsubscribe: () => {
        job.listeners.delete(listener);
      },
      finished: false,
    };
  }

  cancelJob(jobId: string): { jobId: string; cancelled: boolean; status: InstallJobStatus } {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new InstallJobError({
        status: 404,
        code: 'job_not_found',
        message: `Install job "${jobId}" was not found or has expired.`,
      });
    }

    if (job.status !== 'running') {
      return { jobId, cancelled: false, status: job.status };
    }

    if (job.cancelReason === null) {
      job.cancelReason = 'cancelled';
      job.abortController.abort(new Error('Install job cancelled by user'));
    }
    return { jobId, cancelled: true, status: job.status };
  }

  shutdown(): void {
    for (const job of this.jobs.values()) {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      if (job.retentionTimer) {
        clearTimeout(job.retentionTimer);
        job.retentionTimer = undefined;
      }
      if (job.status === 'running' && !job.abortController.signal.aborted) {
        job.cancelReason = 'cancelled';
        job.abortController.abort(new Error('Server shutting down'));
      }
      job.listeners.clear();
    }
    this.activeJobByDriver.clear();
  }

  private emit(job: InternalInstallJob, event: InstallSseEvent): void {
    for (const listener of job.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors so other subscribers continue cleanly.
      }
    }
  }
}
