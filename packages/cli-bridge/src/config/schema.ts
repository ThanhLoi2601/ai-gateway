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

export const TOOL_TAG_NAME_REGEX = /^[a-z0-9_]{3,32}$/;

export const DEFAULT_TOOL_CALLING_CONFIG = {
  enabled: true,
  tagName: 'gw_tool_call',
  maxToolSchemaBytes: 49152,
  hardMaxToolSchemaBytes: 98304,
  maxToolDescriptionChars: 300,
  maxSingleToolCallBytes: 262144,
  maxRepairAttempts: 1,
  perDriver: {
    agy: true,
    claude: true,
    gemini: true,
    codex: true,
    opencode: true,
  },
} as const;

export const toolCallingPerDriverSchema = z.object({
  agy: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.perDriver.agy),
  claude: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.perDriver.claude),
  gemini: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.perDriver.gemini),
  codex: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.perDriver.codex),
  opencode: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.perDriver.opencode),
});

export const toolCallingConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_TOOL_CALLING_CONFIG.enabled),
    tagName: z
      .string()
      .trim()
      .regex(TOOL_TAG_NAME_REGEX, 'tagName must match ^[a-z0-9_]{3,32}$')
      .default(DEFAULT_TOOL_CALLING_CONFIG.tagName),
    maxToolSchemaBytes: z
      .number()
      .int()
      .min(256)
      .max(1048576)
      .default(DEFAULT_TOOL_CALLING_CONFIG.maxToolSchemaBytes),
    hardMaxToolSchemaBytes: z
      .number()
      .int()
      .min(256)
      .max(2097152)
      .default(DEFAULT_TOOL_CALLING_CONFIG.hardMaxToolSchemaBytes),
    maxToolDescriptionChars: z
      .number()
      .int()
      .min(32)
      .max(4000)
      .default(DEFAULT_TOOL_CALLING_CONFIG.maxToolDescriptionChars),
    maxSingleToolCallBytes: z
      .number()
      .int()
      .min(1024)
      .max(4194304)
      .default(DEFAULT_TOOL_CALLING_CONFIG.maxSingleToolCallBytes),
    maxRepairAttempts: z
      .number()
      .int()
      .min(0)
      .max(1)
      .default(DEFAULT_TOOL_CALLING_CONFIG.maxRepairAttempts),
    perDriver: toolCallingPerDriverSchema.default({}),
  })
  .refine((cfg) => cfg.hardMaxToolSchemaBytes >= cfg.maxToolSchemaBytes, {
    message: 'hardMaxToolSchemaBytes must be greater than or equal to maxToolSchemaBytes',
    path: ['hardMaxToolSchemaBytes'],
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
  toolCalling: toolCallingConfigSchema.default({}),
});

export type BridgeServerConfig = z.infer<typeof serverConfigSchema>;
export type ToolCallingConfig = z.infer<typeof toolCallingConfigSchema>;
export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;
export type BridgeDriverConfigMap = Record<CliDriverId, BridgeConfig['drivers'][CliDriverId]>;
