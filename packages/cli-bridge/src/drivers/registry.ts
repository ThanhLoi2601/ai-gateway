import path from 'node:path';
import type { BridgeConfig } from '../config/schema.js';
import { resolveExecutablePath, runShortProbe, validateModelId } from '../core/process-runner.js';
import {
  ACCOUNT_LABEL_REGEX,
  CLI_DRIVER_IDS,
  type CliAvailability,
  type CliDriver,
  type CliDriverId,
  type DriverConfig,
} from '../core/types.js';
import { agyDriver } from './agy.js';
import { claudeDriver } from './claude.js';
import { codexDriver } from './codex.js';
import { geminiDriver } from './gemini.js';
import { opencodeDriver } from './opencode.js';

export class DriverRegistryError extends Error {
  readonly status: 400 | 404 | 503;
  readonly type: string;
  readonly code: string;
  readonly param: string | null;

  constructor(options: {
    message: string;
    status: 400 | 404 | 503;
    type: string;
    code: string;
    param?: string | null;
  }) {
    super(options.message);
    this.name = 'DriverRegistryError';
    this.status = options.status;
    this.type = options.type;
    this.code = options.code;
    this.param = options.param ?? null;
  }
}

export interface ParsedModelTarget {
  driver: CliDriver;
  driverId: CliDriverId;
  driverConfig: DriverConfig;
  binaryPath: string;
  accountLabel: string | undefined;
  upstreamModel: string | undefined;
  responseModel: string;
}

export interface OpenAIModelItem {
  id: string;
  object: 'model';
  owned_by: string;
}

interface ModelCacheEntry {
  models: string[];
  expiresAtMs: number;
}

export interface DriverRegistryOptions {
  config: BridgeConfig;
  drivers?: readonly CliDriver[];
  baseEnv?: NodeJS.ProcessEnv;
  now?: () => number;
}

const DEFAULT_DRIVERS: readonly CliDriver[] = [
  agyDriver,
  claudeDriver,
  geminiDriver,
  codexDriver,
  opencodeDriver,
];

function parseVersionText(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return combined ? combined.slice(0, 64) : null;
}

function isDriverId(value: string): value is CliDriverId {
  return (CLI_DRIVER_IDS as readonly string[]).includes(value);
}

export class DriverRegistry {
  private readonly config: BridgeConfig;
  private readonly toolsBinDirs: readonly string[];
  private readonly drivers = new Map<CliDriverId, CliDriver>();
  private readonly availability = new Map<CliDriverId, CliAvailability>();
  private readonly modelCache = new Map<CliDriverId, ModelCacheEntry>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private lastRefreshAtMs = 0;

  constructor(options: DriverRegistryOptions) {
    this.config = options.config;
    this.toolsBinDirs = [
      path.join(options.config.server.toolsDir, 'node_modules', '.bin'),
      path.join(options.config.server.toolsDir, 'bin'),
    ];
    this.baseEnv = options.baseEnv ?? process.env;
    this.now = options.now ?? (() => Date.now());

    const list = options.drivers ?? DEFAULT_DRIVERS;
    for (const driver of list) {
      this.drivers.set(driver.id, driver);
      this.availability.set(driver.id, {
        status: 'missing',
        binaryPath: null,
        version: null,
        activeProcesses: 0,
      });
    }
  }

  getDriver(id: CliDriverId): CliDriver | undefined {
    return this.drivers.get(id);
  }

  getDriverConfig(id: CliDriverId): DriverConfig {
    return this.config.drivers[id];
  }

  incrementActive(id: CliDriverId): void {
    const current = this.availability.get(id);
    if (current) {
      current.activeProcesses += 1;
    }
  }

  decrementActive(id: CliDriverId): void {
    const current = this.availability.get(id);
    if (current) {
      current.activeProcesses = Math.max(0, current.activeProcesses - 1);
    }
  }

  getToolsDir(): string {
    return this.config.server.toolsDir;
  }

  getDriverAvailability(id: CliDriverId): CliAvailability {
    const entry = this.availability.get(id);
    return entry
      ? { ...entry }
      : { status: 'missing', binaryPath: null, version: null, activeProcesses: 0 };
  }

  getAvailabilitySnapshot(): Record<CliDriverId, CliAvailability> {
    const snapshot = {} as Record<CliDriverId, CliAvailability>;
    for (const id of CLI_DRIVER_IDS) {
      snapshot[id] = this.getDriverAvailability(id);
    }
    return snapshot;
  }

  async refreshDriver(id: CliDriverId): Promise<CliAvailability> {
    this.modelCache.delete(id);
    await this.detectOne(id);
    return this.getDriverAvailability(id);
  }

  async refreshAll(options: { minIntervalMs?: number } = {}): Promise<{
    refreshed: boolean;
    drivers: Record<CliDriverId, CliAvailability>;
  }> {
    const minIntervalMs = options.minIntervalMs ?? this.config.server.healthRefreshMinIntervalMs;
    const nowMs = this.now();
    if (
      minIntervalMs > 0 &&
      this.lastRefreshAtMs > 0 &&
      nowMs - this.lastRefreshAtMs < minIntervalMs
    ) {
      return { refreshed: false, drivers: this.getAvailabilitySnapshot() };
    }
    const drivers = await this.detectAll({ force: true });
    return { refreshed: true, drivers };
  }

  async detectAll(
    options: { force?: boolean } = {},
  ): Promise<Record<CliDriverId, CliAvailability>> {
    const nowMs = this.now();
    if (
      !options.force &&
      this.lastRefreshAtMs > 0 &&
      nowMs - this.lastRefreshAtMs < this.config.server.healthRefreshMinIntervalMs
    ) {
      return this.getAvailabilitySnapshot();
    }

    this.lastRefreshAtMs = nowMs;
    await Promise.all(CLI_DRIVER_IDS.map((id) => this.detectOne(id)));
    return this.getAvailabilitySnapshot();
  }

  async refreshIfAllowed(): Promise<{
    refreshed: boolean;
    drivers: Record<CliDriverId, CliAvailability>;
  }> {
    const nowMs = this.now();
    if (
      this.lastRefreshAtMs > 0 &&
      nowMs - this.lastRefreshAtMs < this.config.server.healthRefreshMinIntervalMs
    ) {
      return { refreshed: false, drivers: this.getAvailabilitySnapshot() };
    }
    const drivers = await this.detectAll({ force: true });
    return { refreshed: true, drivers };
  }

  private async detectOne(id: CliDriverId): Promise<void> {
    const existing = this.availability.get(id);
    const activeProcesses = existing?.activeProcesses ?? 0;
    const driver = this.drivers.get(id);
    const driverConfig = this.config.drivers[id];

    if (!driver || !driverConfig.enabled) {
      this.availability.set(id, {
        status: 'missing',
        binaryPath: null,
        version: null,
        activeProcesses,
        disabled: true,
      });
      this.modelCache.delete(id);
      return;
    }

    const resolvedPath = resolveExecutablePath(
      driverConfig.binaryPath,
      this.baseEnv,
      process.platform,
      this.toolsBinDirs,
    );
    if (!resolvedPath) {
      this.availability.set(id, {
        status: 'missing',
        binaryPath: null,
        version: null,
        activeProcesses,
      });
      this.modelCache.delete(id);
      return;
    }

    let version: string | null = null;
    try {
      const probe = await runShortProbe(resolvedPath, ['--version'], {
        timeoutMs: 5000,
        baseEnv: this.baseEnv,
      });
      if (probe.exitCode === 0) {
        version = parseVersionText(probe.stdout, probe.stderr);
      }
    } catch {
      version = null;
    }

    this.availability.set(id, {
      status: 'detected',
      binaryPath: resolvedPath,
      version,
      activeProcesses,
    });
  }

  parseModelTarget(requestedModel: string): ParsedModelTarget {
    const trimmed = requestedModel.trim();
    if (trimmed.length === 0) {
      throw new DriverRegistryError({
        message: 'Model must be a non-empty string.',
        status: 400,
        type: 'invalid_request_error',
        code: 'invalid_model',
        param: 'model',
      });
    }

    try {
      validateModelId(trimmed);
    } catch (error) {
      throw new DriverRegistryError({
        message: error instanceof Error ? error.message : 'Invalid model identifier.',
        status: 400,
        type: 'invalid_request_error',
        code: 'invalid_model',
        param: 'model',
      });
    }

    const slashIndex = trimmed.indexOf('/');
    const headPart = slashIndex >= 0 ? trimmed.slice(0, slashIndex) : trimmed;
    const modelPart = slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : undefined;

    const atIndex = headPart.indexOf('@');
    const driverPart = atIndex >= 0 ? headPart.slice(0, atIndex) : headPart;
    const accountLabel = atIndex >= 0 ? headPart.slice(atIndex + 1) : undefined;

    if (!isDriverId(driverPart)) {
      throw new DriverRegistryError({
        message: `Unknown CLI driver "${driverPart}". Supported drivers: ${CLI_DRIVER_IDS.join(', ')}.`,
        status: 404,
        type: 'not_found_error',
        code: 'model_not_found',
        param: 'model',
      });
    }

    if (accountLabel !== undefined && !ACCOUNT_LABEL_REGEX.test(accountLabel)) {
      throw new DriverRegistryError({
        message: `Invalid account label "${accountLabel}". Must match ${ACCOUNT_LABEL_REGEX.source}.`,
        status: 400,
        type: 'invalid_request_error',
        code: 'invalid_account_label',
        param: 'model',
      });
    }

    if (modelPart !== undefined) {
      if (modelPart.length === 0) {
        throw new DriverRegistryError({
          message: `Model suffix after "${headPart}/" must be non-empty.`,
          status: 400,
          type: 'invalid_request_error',
          code: 'invalid_model',
          param: 'model',
        });
      }
      try {
        validateModelId(modelPart);
      } catch (error) {
        throw new DriverRegistryError({
          message: error instanceof Error ? error.message : 'Invalid upstream model identifier.',
          status: 400,
          type: 'invalid_request_error',
          code: 'invalid_model',
          param: 'model',
        });
      }
    }

    const driver = this.drivers.get(driverPart);
    const driverConfig = this.config.drivers[driverPart];
    const info = this.availability.get(driverPart);

    if (
      !driver ||
      !driverConfig.enabled ||
      !info ||
      info.status !== 'detected' ||
      !info.binaryPath
    ) {
      throw new DriverRegistryError({
        message: `CLI driver "${driverPart}" is not available on this host.`,
        status: 503,
        type: 'api_error',
        code: 'cli_driver_unavailable',
        param: 'model',
      });
    }

    const effectiveModel =
      modelPart ?? (driverConfig.defaultModel.length > 0 ? driverConfig.defaultModel : undefined);

    if (effectiveModel !== undefined) {
      try {
        validateModelId(effectiveModel);
      } catch (error) {
        throw new DriverRegistryError({
          message: error instanceof Error ? error.message : 'Invalid configured default model.',
          status: 400,
          type: 'invalid_request_error',
          code: 'invalid_model',
          param: 'model',
        });
      }
    }

    const responseModelPrefix = accountLabel ? `${driverPart}@${accountLabel}` : driverPart;
    return {
      driver,
      driverId: driverPart,
      driverConfig,
      binaryPath: info.binaryPath,
      accountLabel,
      upstreamModel: effectiveModel,
      responseModel: effectiveModel
        ? `${responseModelPrefix}/${effectiveModel}`
        : responseModelPrefix,
    };
  }

  async listModels(): Promise<OpenAIModelItem[]> {
    const items: OpenAIModelItem[] = [];
    const seen = new Set<string>();

    const pushItem = (id: string, driverId: CliDriverId): void => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      items.push({
        id,
        object: 'model',
        owned_by: `cli-bridge:${driverId}`,
      });
    };

    for (const id of CLI_DRIVER_IDS) {
      const info = this.availability.get(id);
      const driver = this.drivers.get(id);
      const driverConfig = this.config.drivers[id];
      if (
        !info ||
        info.status !== 'detected' ||
        !info.binaryPath ||
        !driver ||
        !driverConfig.enabled
      ) {
        continue;
      }

      pushItem(id, id);

      if (driverConfig.defaultModel.length > 0) {
        pushItem(`${id}/${driverConfig.defaultModel}`, id);
      }

      if (driver.modelsArgs && driver.parseModelsOutput) {
        const discovered = await this.getDiscoveredModels(id, info.binaryPath, driver);
        for (const modelId of discovered) {
          pushItem(`${id}/${modelId}`, id);
        }
      }
    }

    return items;
  }

  private async getDiscoveredModels(
    id: CliDriverId,
    binaryPath: string,
    driver: CliDriver,
  ): Promise<string[]> {
    const nowMs = this.now();
    const cached = this.modelCache.get(id);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.models;
    }

    if (!driver.modelsArgs || !driver.parseModelsOutput) {
      return [];
    }

    let models: string[] = [];
    try {
      const probe = await runShortProbe(binaryPath, driver.modelsArgs, {
        timeoutMs: 8000,
        baseEnv: this.baseEnv,
      });
      if (probe.exitCode === 0) {
        models = driver.parseModelsOutput(probe.stdout);
      }
    } catch {
      models = [];
    }

    this.modelCache.set(id, {
      models,
      expiresAtMs: nowMs + this.config.server.modelCacheTtlMs,
    });
    return models;
  }
}
