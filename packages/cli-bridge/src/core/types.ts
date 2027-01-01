export const CLI_DRIVER_IDS = ['agy', 'claude', 'gemini', 'codex', 'opencode'] as const;
export type CliDriverId = (typeof CLI_DRIVER_IDS)[number];

export const MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;
export const ACCOUNT_LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

export const OUTPUT_MODES = ['auto', 'ndjson', 'text'] as const;
export type OutputMode = (typeof OUTPUT_MODES)[number];

export const AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface DriverConfig {
  enabled: boolean;
  binaryPath: string;
  defaultModel: string;
  extraArgs: string[];
  loginArgs?: string[];
  extraLoginArgs?: string[];
  statusArgs?: string[];
  timeoutMs: number;
  outputMode: OutputMode;
  effort?: AgyEffort;
}

export interface BridgeStreamEventTextDelta {
  type: 'text_delta';
  text: string;
}

export interface BridgeStreamEventReasoningDelta {
  type: 'reasoning_delta';
  text: string;
}

export interface BridgeStreamEventUsage {
  type: 'usage';
  inputTokens: number;
  outputTokens: number;
}

export interface BridgeStreamEventIgnore {
  type: 'ignore';
}

export interface BridgeStreamEventError {
  type: 'error';
  message: string;
  code?: string;
}

export interface BridgeStreamEventNativeToolSuppressed {
  type: 'native_tool_suppressed';
  eventKind: string;
}

export type BridgeStreamEvent =
  | BridgeStreamEventTextDelta
  | BridgeStreamEventReasoningDelta
  | BridgeStreamEventUsage
  | BridgeStreamEventIgnore
  | BridgeStreamEventError
  | BridgeStreamEventNativeToolSuppressed;

export interface IsolatedTempFile {
  relativePath: string;
  content: string;
}

export interface DriverParseState {
  emittedDeltaText: boolean;
  emittedAssistantText: boolean;
  inputTokens: number;
  outputTokens: number;
  nativeToolAttemptSuppressed: boolean;
  suppressedNativeToolKinds: string[];
}

export interface CliAvailability {
  status: 'detected' | 'missing';
  binaryPath: string | null;
  version: string | null;
  activeProcesses: number;
  disabled?: boolean;
}

export interface DriverRunOptions {
  model?: string;
  timeoutMs: number;
  requestId: string;
  signal: AbortSignal;
  config: DriverConfig;
  prompt: string;
  envOverrides?: Record<string, string>;
}

export interface CliDriver {
  readonly id: CliDriverId;
  readonly defaultBinary: string;
  readonly modelsArgs?: readonly string[];
  buildArgs(options: DriverRunOptions): string[];
  buildEnv?(options: DriverRunOptions): Record<string, string>;
  buildTempFiles?(options: DriverRunOptions): IsolatedTempFile[];
  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[];
  parseModelsOutput?(stdout: string): string[];
}

export interface BridgeLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const REDACTED_VALUE = '[REDACTED]';

const BEARER_REGEX = /\b(Bearer)\s+[^\s,;'"<>]+/gi;
const BASIC_REGEX = /\b(Basic)\s+[^\s,;'"<>]+/gi;
const VKEY_REGEX = /\bvkey_[A-Za-z0-9_-]{4,}/g;
const SK_ANT_REGEX = /\bsk-ant-[A-Za-z0-9_-]{8,}/g;
const SK_REGEX = /\bsk-[A-Za-z0-9_-]{16,}/g;
const AIZA_REGEX = /\bAIza[0-9A-Za-z_-]{20,}/g;
const INLINE_SECRET_KV_REGEX =
  /\b(proxy-authorization|authorization|x-api-key|x-goog-api-key|x-admin-key|api[-_]?key|cli_bridge_api_key|admin_master_key|encryption_master_key|set-cookie|cookie|secret|token)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;

const SENSITIVE_LOG_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api_key',
  'apikey',
  'cli_bridge_api_key',
  'admin_master_key',
  'encryption_master_key',
  'secret',
  'token',
  'password',
  'prompt',
  'messages',
  'completion',
  'content',
  'stdin',
  'tools',
  'arguments',
  'tool_calls',
  'toolcalls',
  'rawoutput',
  'raw_output',
  'repairprompt',
  'repair_prompt',
  'toolresult',
  'tool_result',
]);

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;
  const candidates = extraSecrets
    .filter((secret) => secret.length > 0)
    .flatMap((secret) => {
      const encoded = encodeURIComponent(secret);
      return encoded !== secret ? [secret, encoded] : [secret];
    })
    .sort((a, b) => b.length - a.length);

  for (const secret of candidates) {
    output = output.replaceAll(secret, REDACTED_VALUE);
  }

  return output
    .replace(BEARER_REGEX, `$1 ${REDACTED_VALUE}`)
    .replace(BASIC_REGEX, `$1 ${REDACTED_VALUE}`)
    .replace(INLINE_SECRET_KV_REGEX, `$1$2 ${REDACTED_VALUE}`)
    .replace(VKEY_REGEX, REDACTED_VALUE)
    .replace(SK_ANT_REGEX, REDACTED_VALUE)
    .replace(SK_REGEX, REDACTED_VALUE)
    .replace(AIZA_REGEX, REDACTED_VALUE);
}

function redactLogValue(value: unknown, extraSecrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, extraSecrets));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_LOG_KEYS.has(key.toLowerCase())) {
      result[key] = REDACTED_VALUE;
    } else {
      result[key] = redactLogValue(entry, extraSecrets);
    }
  }
  return result;
}

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createBridgeLogger(
  level: LogLevel,
  extraSecrets: readonly string[] = [],
  sink: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): BridgeLogger {
  const minWeight = LOG_LEVEL_WEIGHT[level];

  const write = (entryLevel: LogLevel, message: string, fields?: Record<string, unknown>): void => {
    if (LOG_LEVEL_WEIGHT[entryLevel] < minWeight) {
      return;
    }
    const base: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: entryLevel,
      msg: message,
      ...fields,
    };
    sink(JSON.stringify(redactLogValue(base, extraSecrets)));
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}
