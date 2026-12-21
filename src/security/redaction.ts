import type { EnvConfig } from '../config/schema.js';

export const REDACTED_VALUE = '[REDACTED]';

export const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'x-admin-key',
  'cookie',
  'set-cookie',
]);

export const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set([
  // Secret fields
  'apikey',
  'api_key',
  'keyhash',
  'key_hash',
  'encryptedsecret',
  'encrypted_secret',
  'secret',
  'password',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'adminmasterkey',
  'admin_master_key',
  'encryptionmasterkey',
  'encryption_master_key',
  'adminkey',
  'admin_key',
  'virtualkey',
  'virtual_key',
  'masterkey',
  'master_key',
  'authorization',
  'proxy-authorization',
  'proxyauthorization',
  'x-api-key',
  'x-goog-api-key',
  'x-admin-key',
  'xadminkey',
  'api-key',
  'cookie',
  'set-cookie',
  'setcookie',
  'xapikey',
  'xgoogapikey',
  // Prompt and completion fields
  'messages',
  'prompt',
  'prompts',
  'content',
  'completion',
  'completions',
  'system',
  'systeminstruction',
  'system_instruction',
  'input',
  'contents',
  'choices',
  'delta',
  'text',
  'thinking',
  'candidates',
  'reasoning_content',
  'reasoningcontent',
  'tool_calls',
  'toolcalls',
  'arguments',
  'function_call',
  'functioncall',
  'function_response',
  'functionresponse',
  'parts',
]);

const BEARER_REGEX = /\b(Bearer)\s+[^\s,;'"<>]+/gi;
const BASIC_REGEX = /\b(Basic)\s+[^\s,;'"<>]+/gi;
const VKEY_REGEX = /\bvkey_[A-Za-z0-9_-]{4,}/g;
const SK_ANT_REGEX = /\bsk-ant-[A-Za-z0-9_-]{8,}/g;
const SK_REGEX = /\bsk-[A-Za-z0-9_-]{16,}/g;
const AIZA_REGEX = /\bAIza[0-9A-Za-z_-]{20,}/g;
const INLINE_HEADER_KV_REGEX =
  /\b(proxy-authorization|authorization|x-api-key|x-goog-api-key|x-admin-key|api[-_]?key|set-cookie|cookie|admin[-_]?key|virtual[-_]?key|master[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
const QUERY_SECRET_REGEX = /([?&](?:key|api_key|apikey|token)=)([^&#\s]+)/gi;
const SESSION_COOKIE_REGEX = /\b(ai_gw_session)=([^\s;,'"]+)/gi;

function normalizeFieldName(name: string): string {
  return name.toLowerCase();
}

export function isSensitiveFieldName(name: string): boolean {
  const normalized = normalizeFieldName(name);
  if (SENSITIVE_FIELD_NAMES.has(normalized) || SENSITIVE_HEADER_NAMES.has(normalized)) {
    return true;
  }
  const stripped = normalized.replace(/[-_]/g, '');
  return SENSITIVE_FIELD_NAMES.has(stripped);
}

export function redactString(input: string): string {
  return input
    .replace(BEARER_REGEX, `$1 ${REDACTED_VALUE}`)
    .replace(BASIC_REGEX, `$1 ${REDACTED_VALUE}`)
    .replace(SESSION_COOKIE_REGEX, `$1=${REDACTED_VALUE}`)
    .replace(INLINE_HEADER_KV_REGEX, `$1$2 ${REDACTED_VALUE}`)
    .replace(QUERY_SECRET_REGEX, `$1${REDACTED_VALUE}`)
    .replace(VKEY_REGEX, REDACTED_VALUE)
    .replace(SK_ANT_REGEX, REDACTED_VALUE)
    .replace(SK_REGEX, REDACTED_VALUE)
    .replace(AIZA_REGEX, REDACTED_VALUE);
}

export function redactStringWithSecrets(input: string, rawSecrets: readonly string[]): string {
  const candidates = new Set<string>();
  for (const secret of rawSecrets) {
    if (secret.length === 0) {
      continue;
    }
    candidates.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length > 0) {
      candidates.add(encoded);
    }
  }

  let output = input;
  const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
  for (const candidate of sorted) {
    output = output.replaceAll(candidate, REDACTED_VALUE);
  }
  return redactString(output);
}

export function redactHeaders(
  headers: Headers | Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      redacted[lowerKey] = isSensitiveFieldName(lowerKey) ? REDACTED_VALUE : redactString(value);
    });
    return redacted;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (isSensitiveFieldName(lowerKey)) {
      redacted[lowerKey] = REDACTED_VALUE;
    } else if (typeof value === 'string') {
      redacted[lowerKey] = redactString(value);
    } else if (Array.isArray(value)) {
      redacted[lowerKey] = value.every((item): item is string => typeof item === 'string')
        ? redactString(value.join(', '))
        : value.map((item) => redactValue(item, seen));
    } else {
      redacted[lowerKey] = redactValue(value, seen);
    }
  }

  return redacted;
}

export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  try {
    if (value instanceof Headers) {
      return redactHeaders(value, seen);
    }

    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
      };
    }

    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen));
    }

    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (
        key.toLowerCase() === 'headers' &&
        (entry instanceof Headers ||
          (entry !== null && typeof entry === 'object' && !Array.isArray(entry)))
      ) {
        if (entry instanceof Headers) {
          output[key] = redactHeaders(entry, seen);
        } else if (seen.has(entry)) {
          output[key] = '[Circular]';
        } else {
          seen.add(entry);
          try {
            output[key] = redactHeaders(entry as Record<string, unknown>, seen);
          } finally {
            seen.delete(entry);
          }
        }
        continue;
      }
      if (isSensitiveFieldName(key)) {
        output[key] = REDACTED_VALUE;
        continue;
      }
      output[key] = redactValue(entry, seen);
    }

    return output;
  } finally {
    seen.delete(value);
  }
}

export function redactLogEntry(entry: Record<string, unknown>): Record<string, unknown> {
  return redactValue(entry) as Record<string, unknown>;
}

const LOG_LEVEL_WEIGHT: Record<EnvConfig['LOG_LEVEL'], number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug: (message: string, fields?: Record<string, unknown>) => void;
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}

export function createLogger(
  level: EnvConfig['LOG_LEVEL'],
  sink: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): Logger {
  const minWeight = LOG_LEVEL_WEIGHT[level];

  const write = (
    entryLevel: EnvConfig['LOG_LEVEL'],
    message: string,
    fields?: Record<string, unknown>,
  ): void => {
    if (LOG_LEVEL_WEIGHT[entryLevel] < minWeight) {
      return;
    }
    const payload = redactLogEntry({
      ts: new Date().toISOString(),
      level: entryLevel,
      msg: message,
      ...fields,
    });
    sink(JSON.stringify(payload));
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
  };
}
