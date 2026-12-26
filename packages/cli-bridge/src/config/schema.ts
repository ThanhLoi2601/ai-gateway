import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  AGY_EFFORTS,
  type CliDriverId,
  LOG_LEVELS,
  MODEL_ID_REGEX,
  OUTPUT_MODES,
} from '../core/types.js';

export const DEFAULT_TOOLS_DIR = path.join(os.homedir(), '.ai-gateway', 'cli-tools');
export const DEFAULT_PROFILES_DIR = path.resolve('data', 'cli-profiles');

export const DEFAULT_SERVER_CONFIG = {
  host: '127.0.0.1',
  port: 8790,
  logLevel: 'info' as const,
  maxConcurrency: 3,
  maxQueueSize: 10,
  queueTimeoutMs: 15000,
  requestTimeoutMs: 180000,
  modelCacheTtlMs: 300000,
  healthRefreshMinIntervalMs: 5000,
  toolsDir: DEFAULT_TOOLS_DIR,
  profilesDir: DEFAULT_PROFILES_DIR,
};

const optionalModelIdSchema = z
  .string()
  .default('')
  .refine((value) => value === '' || MODEL_ID_REGEX.test(value), {
    message: 'defaultModel must be empty or match ^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$',
  });

export function createDriverConfigSchema(defaultBinary: string) {
  return z.object({
    enabled: z.boolean().default(true),
    binaryPath: z.string().trim().min(1).default(defaultBinary),
    defaultModel: optionalModelIdSchema,
    extraArgs: z.array(z.string()).default([]),
    loginArgs: z.array(z.string()).optional(),
    extraLoginArgs: z.array(z.string()).default([]),
    statusArgs: z.array(z.string()).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(900000)
      .default(DEFAULT_SERVER_CONFIG.requestTimeoutMs),
    outputMode: z.enum(OUTPUT_MODES).default('auto'),
  });
}

export function createAgyDriverConfigSchema(defaultBinary: string) {
  return createDriverConfigSchema(defaultBinary).extend({
    effort: z.enum(AGY_EFFORTS).optional(),
  });
}

export const serverConfigSchema = z.object({
  host: z.string().trim().min(1).default(DEFAULT_SERVER_CONFIG.host),
  port: z.number().int().min(1).max(65535).default(DEFAULT_SERVER_CONFIG.port),
  apiKey: z.string().min(1).optional(),
  logLevel: z.enum(LOG_LEVELS).default(DEFAULT_SERVER_CONFIG.logLevel),
  maxConcurrency: z.number().int().min(1).max(64).default(DEFAULT_SERVER_CONFIG.maxConcurrency),
  maxQueueSize: z.number().int().min(0).max(500).default(DEFAULT_SERVER_CONFIG.maxQueueSize),
  queueTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(300000)
    .default(DEFAULT_SERVER_CONFIG.queueTimeoutMs),
  requestTimeoutMs: z
    .number()
    .int()
    .min(100)
    .max(900000)
    .default(DEFAULT_SERVER_CONFIG.requestTimeoutMs),
  modelCacheTtlMs: z
    .number()
    .int()
    .min(1000)
    .max(3600000)
    .default(DEFAULT_SERVER_CONFIG.modelCacheTtlMs),
  healthRefreshMinIntervalMs: z
    .number()
    .int()
    .min(0)
    .max(300000)
    .default(DEFAULT_SERVER_CONFIG.healthRefreshMinIntervalMs),
  toolsDir: z.string().trim().min(1).default(DEFAULT_SERVER_CONFIG.toolsDir),
  profilesDir: z.string().trim().min(1).default(DEFAULT_SERVER_CONFIG.profilesDir),
});

export const bridgeConfigSchema = z.object({
  server: serverConfigSchema.default({}),
  drivers: z
    .object({
      agy: createAgyDriverConfigSchema('agy').default({}),
      claude: createDriverConfigSchema('claude').default({}),
      gemini: createDriverConfigSchema('gemini').default({}),
      codex: createDriverConfigSchema('codex').default({}),
      opencode: createDriverConfigSchema('opencode').default({}),
    })
    .default({}),
});

export type BridgeServerConfig = z.infer<typeof serverConfigSchema>;
export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;
export type BridgeDriverConfigMap = Record<CliDriverId, BridgeConfig['drivers'][CliDriverId]>;
