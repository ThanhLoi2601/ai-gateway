import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { parse } from 'yaml';
import type { ZodError } from 'zod';
import {
  type AppConfig,
  type EnvConfig,
  type GatewayConfig,
  createDefaultGatewayConfig,
  envSchema,
  gatewayConfigSchema,
} from './schema.js';

const ENV_PREFIX = 'env:';
const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

function formatZodIssues(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function resolveEnvReferences(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  path = '',
): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith(ENV_PREFIX)) {
      return value;
    }

    const varName = value.slice(ENV_PREFIX.length);
    const location = path || '<root>';
    if (!ENV_VAR_NAME_REGEX.test(varName)) {
      throw new ConfigError(`Invalid env reference "${value}" at ${location}`);
    }

    const resolved = env[varName];
    if (resolved === undefined || resolved === '') {
      throw new ConfigError(
        `Missing required environment variable "${varName}" referenced at ${location}`,
      );
    }

    return resolved;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const itemPath = `${path}[${index}]`;
      return resolveEnvReferences(item, env, itemPath);
    });
  }

  if (isPlainObject(value)) {
    const resolvedObject: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const entryPath = path ? `${path}.${key}` : key;
      resolvedObject[key] = resolveEnvReferences(entry, env, entryPath);
    }
    return resolvedObject;
  }

  return value;
}

export function parseGatewayConfigYaml(
  yamlContent: string,
  env: NodeJS.ProcessEnv = process.env,
): GatewayConfig {
  if (yamlContent.trim().length === 0) {
    return createDefaultGatewayConfig();
  }

  let parsed: unknown;
  try {
    parsed = parse(yamlContent);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown YAML parse error';
    throw new ConfigError(`Failed to parse gateway YAML configuration: ${message}`, {
      cause: error,
    });
  }

  if (parsed === null || parsed === undefined) {
    return createDefaultGatewayConfig();
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigError('Gateway configuration root must be a YAML mapping object');
  }

  const resolved = resolveEnvReferences(parsed, env);
  const result = gatewayConfigSchema.safeParse(resolved);
  if (!result.success) {
    throw new ConfigError(`Invalid gateway configuration: ${formatZodIssues(result.error)}`);
  }

  return result.data;
}

export function loadGatewayConfig(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
): GatewayConfig {
  if (!existsSync(configPath)) {
    return createDefaultGatewayConfig();
  }

  let yamlContent: string;
  try {
    yamlContent = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return createDefaultGatewayConfig();
    }
    const message = error instanceof Error ? error.message : 'Unknown file read error';
    throw new ConfigError(`Failed to read gateway config at "${configPath}": ${message}`, {
      cause: error,
    });
  }

  return parseGatewayConfigYaml(yamlContent, env);
}

export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(`Invalid environment configuration: ${formatZodIssues(result.error)}`);
  }
  return result.data;
}

export function loadDotEnvIfExists(
  envFilePath: string = path.resolve(process.cwd(), '.env'),
  targetEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!existsSync(envFilePath)) {
    return false;
  }
  const result = dotenv.config({
    path: envFilePath,
    processEnv: targetEnv as Record<string, string>,
    override: false,
  });
  return result.error === undefined;
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const envConfig = loadEnvConfig(env);
  const gatewayConfig = loadGatewayConfig(envConfig.CONFIG_PATH, env);
  return {
    env: envConfig,
    gateway: gatewayConfig,
  };
}
