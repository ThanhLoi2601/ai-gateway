import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { assertBindAddressSafety } from '../core/auth.js';
import { CLI_DRIVER_IDS, type CliDriverId, isRecord } from '../core/types.js';
import { type BridgeConfig, bridgeConfigSchema } from './schema.js';

export interface LoadBridgeConfigOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

function parseOptionalInt(raw: string | undefined, varName: string): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid integer value for ${varName}: "${raw}"`);
  }
  return parsed;
}

function parseOptionalBoolean(raw: string | undefined, varName: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(`Invalid boolean value for ${varName}: "${raw}"`);
}

function expandHomeDir(rawPath: string): string {
  if (rawPath === '~') {
    return os.homedir();
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function readYamlConfig(configPath: string): Record<string, unknown> {
  const rawText = readFileSync(configPath, 'utf8');
  const parsed: unknown = parseYaml(rawText);
  if (parsed === null || parsed === undefined) {
    return {};
  }
  if (!isRecord(parsed)) {
    throw new Error(`Config file "${configPath}" must contain a YAML mapping object.`);
  }
  return parsed;
}

function cloneDriverRecord(
  rawDrivers: Record<string, unknown>,
  id: CliDriverId,
): Record<string, unknown> {
  const existing = rawDrivers[id];
  return isRecord(existing) ? { ...existing } : {};
}

export function loadBridgeConfig(options: LoadBridgeConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  let rawConfig: Record<string, unknown> = {};
  const explicitPath = env.CLI_BRIDGE_CONFIG_PATH?.trim();

  if (explicitPath) {
    const resolvedPath = path.resolve(cwd, explicitPath);
    if (!existsSync(resolvedPath)) {
      throw new Error(`CLI_BRIDGE_CONFIG_PATH does not exist: "${resolvedPath}"`);
    }
    rawConfig = readYamlConfig(resolvedPath);
  } else {
    const candidates = [
      path.join(cwd, 'cli-bridge.yaml'),
      path.join(cwd, 'packages', 'cli-bridge', 'cli-bridge.yaml'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        rawConfig = readYamlConfig(candidate);
        break;
      }
    }
  }

  const server: Record<string, unknown> = isRecord(rawConfig.server) ? { ...rawConfig.server } : {};
  const drivers: Record<string, unknown> = isRecord(rawConfig.drivers)
    ? { ...rawConfig.drivers }
    : {};
  const toolCalling: Record<string, unknown> = isRecord(rawConfig.toolCalling)
    ? { ...rawConfig.toolCalling }
    : {};

  if (env.CLI_BRIDGE_HOST?.trim()) {
    server.host = env.CLI_BRIDGE_HOST.trim();
  }
  const envPort = parseOptionalInt(env.CLI_BRIDGE_PORT, 'CLI_BRIDGE_PORT');
  if (envPort !== undefined) {
    server.port = envPort;
  }
  if (env.CLI_BRIDGE_API_KEY !== undefined && env.CLI_BRIDGE_API_KEY !== '') {
    server.apiKey = env.CLI_BRIDGE_API_KEY;
  }
  if (env.CLI_BRIDGE_LOG_LEVEL?.trim()) {
    server.logLevel = env.CLI_BRIDGE_LOG_LEVEL.trim().toLowerCase();
  }
  const maxConcurrency = parseOptionalInt(
    env.CLI_BRIDGE_MAX_CONCURRENCY,
    'CLI_BRIDGE_MAX_CONCURRENCY',
  );
  if (maxConcurrency !== undefined) {
    server.maxConcurrency = maxConcurrency;
  }
  const maxQueueSize = parseOptionalInt(env.CLI_BRIDGE_MAX_QUEUE_SIZE, 'CLI_BRIDGE_MAX_QUEUE_SIZE');
  if (maxQueueSize !== undefined) {
    server.maxQueueSize = maxQueueSize;
  }
  const queueTimeoutMs = parseOptionalInt(
    env.CLI_BRIDGE_QUEUE_TIMEOUT_MS,
    'CLI_BRIDGE_QUEUE_TIMEOUT_MS',
  );
  if (queueTimeoutMs !== undefined) {
    server.queueTimeoutMs = queueTimeoutMs;
  }
  const requestTimeoutMs = parseOptionalInt(
    env.CLI_BRIDGE_REQUEST_TIMEOUT_MS,
    'CLI_BRIDGE_REQUEST_TIMEOUT_MS',
  );
  if (requestTimeoutMs !== undefined) {
    server.requestTimeoutMs = requestTimeoutMs;
  }

  const rawToolsDir =
    env.CLI_BRIDGE_TOOLS_DIR?.trim() ||
    (typeof server.toolsDir === 'string' ? server.toolsDir.trim() : '') ||
    (typeof rawConfig.toolsDir === 'string' ? rawConfig.toolsDir.trim() : '');
  if (rawToolsDir) {
    server.toolsDir = path.resolve(cwd, expandHomeDir(rawToolsDir));
  }

  const rawProfilesDir =
    env.CLI_BRIDGE_PROFILES_DIR?.trim() ||
    (typeof server.profilesDir === 'string' ? server.profilesDir.trim() : '') ||
    (typeof rawConfig.profilesDir === 'string' ? rawConfig.profilesDir.trim() : '');
  if (rawProfilesDir) {
    server.profilesDir = path.resolve(cwd, expandHomeDir(rawProfilesDir));
  } else {
    server.profilesDir = path.resolve(cwd, 'data', 'cli-profiles');
  }

  const effectiveRequestTimeoutMs =
    requestTimeoutMs !== undefined
      ? requestTimeoutMs
      : typeof server.requestTimeoutMs === 'number'
        ? server.requestTimeoutMs
        : undefined;

  for (const id of CLI_DRIVER_IDS) {
    const prefix = `CLI_BRIDGE_${id.toUpperCase()}`;
    const driverObj = cloneDriverRecord(drivers, id);
    let touched = false;

    const binOverride = env[`${prefix}_BIN`]?.trim();
    if (binOverride) {
      driverObj.binaryPath = binOverride;
      touched = true;
    }

    const defaultModelOverride = env[`${prefix}_DEFAULT_MODEL`];
    if (defaultModelOverride !== undefined) {
      driverObj.defaultModel = defaultModelOverride.trim();
      touched = true;
    }

    const outputModeOverride = env[`${prefix}_OUTPUT_MODE`]?.trim().toLowerCase();
    if (outputModeOverride) {
      driverObj.outputMode = outputModeOverride;
      touched = true;
    }

    const enabledOverride = parseOptionalBoolean(env[`${prefix}_ENABLED`], `${prefix}_ENABLED`);
    if (enabledOverride !== undefined) {
      driverObj.enabled = enabledOverride;
      touched = true;
    }

    if (effectiveRequestTimeoutMs !== undefined && driverObj.timeoutMs === undefined) {
      driverObj.timeoutMs = effectiveRequestTimeoutMs;
      touched = true;
    }

    if (id === 'agy' && env.CLI_BRIDGE_AGY_EFFORT?.trim()) {
      driverObj.effort = env.CLI_BRIDGE_AGY_EFFORT.trim().toLowerCase();
      touched = true;
    }

    if (touched || isRecord(drivers[id])) {
      drivers[id] = driverObj;
    }
  }

  const toolCallingEnabled = parseOptionalBoolean(
    env.CLI_BRIDGE_TOOL_CALLING_ENABLED,
    'CLI_BRIDGE_TOOL_CALLING_ENABLED',
  );
  if (toolCallingEnabled !== undefined) {
    toolCalling.enabled = toolCallingEnabled;
  }

  const maxToolSchemaBytes = parseOptionalInt(
    env.CLI_BRIDGE_MAX_TOOL_SCHEMA_BYTES,
    'CLI_BRIDGE_MAX_TOOL_SCHEMA_BYTES',
  );
  if (maxToolSchemaBytes !== undefined) {
    toolCalling.maxToolSchemaBytes = maxToolSchemaBytes;
  }

  const parsed = bridgeConfigSchema.safeParse({ server, drivers, toolCalling });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid CLI Bridge configuration: ${details}`);
  }

  assertBindAddressSafety(parsed.data.server.host, parsed.data.server.apiKey);
  return parsed.data;
}
