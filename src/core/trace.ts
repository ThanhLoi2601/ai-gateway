export const MAX_TRACE_ATTEMPTS = 20;
export const MAX_TRACE_TOOL_NAMES = 50;
export const MAX_TRACE_TOOL_NAME_LENGTH = 64;
export const MAX_TRACE_STRING_LENGTH = 128;
export const MAX_TRACE_JSON_BYTES = 8 * 1024;

export type TraceEndpoint =
  | '/v1/chat/completions'
  | '/v1/responses'
  | '/v1/messages'
  | '/v1/messages/count_tokens'
  | '/admin/playground/chat';

export type TraceProtocolMode = 'native_passthrough' | 'canonical_translation';

export type TraceAttemptOutcome =
  | 'success'
  | 'rotated_key'
  | 'fallback_next'
  | 'failed'
  | 'aborted';

export type TraceRejectionReason =
  | 'rate_limit_exceeded'
  | 'budget_exceeded_daily'
  | 'budget_exceeded_monthly';

export interface RequestTraceAttempt {
  attemptIndex: number;
  provider: string;
  model: string;
  credentialLabel: string | null;
  statusCode: number | null;
  latencyMs: number;
  ttftMs: number | null;
  errorCode: string | null;
  outcome: TraceAttemptOutcome;
}

export interface RequestTrace {
  endpoint: TraceEndpoint;
  protocolMode?: TraceProtocolMode;
  requestedAlias?: string;
  attempts: RequestTraceAttempt[];
  toolNames?: string[];
  clientAborted?: boolean;
  rejectionReason?: TraceRejectionReason;
}

const VALID_ENDPOINTS: ReadonlySet<string> = new Set<TraceEndpoint>([
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/admin/playground/chat',
]);

const VALID_PROTOCOL_MODES: ReadonlySet<string> = new Set<TraceProtocolMode>([
  'native_passthrough',
  'canonical_translation',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set<TraceAttemptOutcome>([
  'success',
  'rotated_key',
  'fallback_next',
  'failed',
  'aborted',
]);

const VALID_REJECTION_REASONS: ReadonlySet<string> = new Set<TraceRejectionReason>([
  'rate_limit_exceeded',
  'budget_exceeded_daily',
  'budget_exceeded_monthly',
]);

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

function sanitizeShortString(value: string, maxLen: number): string {
  return stripControlChars(value).trim().slice(0, maxLen);
}

function sanitizeAttempt(attempt: RequestTraceAttempt): RequestTraceAttempt {
  return {
    attemptIndex: Math.max(0, Math.floor(attempt.attemptIndex)),
    provider: sanitizeShortString(attempt.provider, MAX_TRACE_STRING_LENGTH),
    model: sanitizeShortString(attempt.model, MAX_TRACE_STRING_LENGTH),
    credentialLabel:
      attempt.credentialLabel !== null
        ? sanitizeShortString(attempt.credentialLabel, MAX_TRACE_STRING_LENGTH)
        : null,
    statusCode:
      attempt.statusCode !== null && Number.isFinite(attempt.statusCode)
        ? Math.floor(attempt.statusCode)
        : null,
    latencyMs: Math.max(0, Math.round(attempt.latencyMs)),
    ttftMs:
      attempt.ttftMs !== null && Number.isFinite(attempt.ttftMs)
        ? Math.max(0, Math.round(attempt.ttftMs))
        : null,
    errorCode:
      attempt.errorCode !== null
        ? sanitizeShortString(attempt.errorCode, MAX_TRACE_STRING_LENGTH)
        : null,
    outcome: VALID_OUTCOMES.has(attempt.outcome) ? attempt.outcome : 'failed',
  };
}

function capAttempts(attempts: RequestTraceAttempt[], limit: number): RequestTraceAttempt[] {
  if (attempts.length <= limit) {
    return attempts;
  }
  if (limit <= 1) {
    const last = attempts[attempts.length - 1];
    return last ? [last] : [];
  }
  const headCount = Math.ceil(limit / 2);
  const tailCount = limit - headCount;
  return [...attempts.slice(0, headCount), ...attempts.slice(attempts.length - tailCount)];
}

function sanitizeToolNames(names?: readonly string[]): string[] | undefined {
  if (!names || names.length === 0) {
    return undefined;
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const clean = sanitizeShortString(raw, MAX_TRACE_TOOL_NAME_LENGTH);
    if (clean.length === 0 || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    result.push(clean);
    if (result.length >= MAX_TRACE_TOOL_NAMES) {
      break;
    }
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Allowlist-only trace serializer. Never persists prompt, completion, tool arguments,
 * tool results, secrets, or free-form upstream error bodies.
 */
export function serializeSafeTrace(trace: RequestTrace): string {
  const sanitizedTools = trace.toolNames ? sanitizeToolNames(trace.toolNames) : undefined;
  const safe: RequestTrace = {
    endpoint: VALID_ENDPOINTS.has(trace.endpoint) ? trace.endpoint : '/v1/chat/completions',
    ...(trace.protocolMode && VALID_PROTOCOL_MODES.has(trace.protocolMode)
      ? { protocolMode: trace.protocolMode }
      : {}),
    ...(trace.requestedAlias !== undefined && trace.requestedAlias.trim().length > 0
      ? { requestedAlias: sanitizeShortString(trace.requestedAlias, MAX_TRACE_STRING_LENGTH) }
      : {}),
    attempts: capAttempts(trace.attempts.map(sanitizeAttempt), MAX_TRACE_ATTEMPTS),
    ...(sanitizedTools ? { toolNames: sanitizedTools } : {}),
    ...(trace.clientAborted === true ? { clientAborted: true } : {}),
    ...(trace.rejectionReason && VALID_REJECTION_REASONS.has(trace.rejectionReason)
      ? { rejectionReason: trace.rejectionReason }
      : {}),
  };

  let json = JSON.stringify(safe);
  while (Buffer.byteLength(json, 'utf8') > MAX_TRACE_JSON_BYTES && safe.attempts.length > 2) {
    const nextLen = Math.max(2, Math.floor(safe.attempts.length / 2));
    safe.attempts = capAttempts(safe.attempts, nextLen);
    json = JSON.stringify(safe);
  }
  while (
    Buffer.byteLength(json, 'utf8') > MAX_TRACE_JSON_BYTES &&
    safe.toolNames &&
    safe.toolNames.length > 0
  ) {
    safe.toolNames = safe.toolNames.slice(0, Math.floor(safe.toolNames.length / 2));
    if (safe.toolNames.length === 0) {
      safe.toolNames = undefined;
    }
    json = JSON.stringify(safe);
  }
  while (Buffer.byteLength(json, 'utf8') > MAX_TRACE_JSON_BYTES && safe.attempts.length > 0) {
    safe.attempts = safe.attempts.slice(0, safe.attempts.length - 1);
    json = JSON.stringify(safe);
  }

  return json;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseSafeTrace(raw: string | null | undefined): RequestTrace | null {
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  if (typeof parsed.endpoint !== 'string' || !VALID_ENDPOINTS.has(parsed.endpoint)) {
    return null;
  }
  if (!Array.isArray(parsed.attempts)) {
    return null;
  }

  const attempts: RequestTraceAttempt[] = [];
  for (const item of parsed.attempts) {
    if (!isRecord(item)) {
      continue;
    }
    if (
      typeof item.attemptIndex !== 'number' ||
      typeof item.provider !== 'string' ||
      typeof item.model !== 'string' ||
      typeof item.latencyMs !== 'number' ||
      typeof item.outcome !== 'string' ||
      !VALID_OUTCOMES.has(item.outcome)
    ) {
      continue;
    }
    attempts.push({
      attemptIndex: item.attemptIndex,
      provider: item.provider,
      model: item.model,
      credentialLabel: typeof item.credentialLabel === 'string' ? item.credentialLabel : null,
      statusCode: typeof item.statusCode === 'number' ? item.statusCode : null,
      latencyMs: item.latencyMs,
      ttftMs: typeof item.ttftMs === 'number' ? item.ttftMs : null,
      errorCode: typeof item.errorCode === 'string' ? item.errorCode : null,
      outcome: item.outcome as TraceAttemptOutcome,
    });
  }

  const result: RequestTrace = {
    endpoint: parsed.endpoint as TraceEndpoint,
    attempts,
  };

  if (typeof parsed.protocolMode === 'string' && VALID_PROTOCOL_MODES.has(parsed.protocolMode)) {
    result.protocolMode = parsed.protocolMode as TraceProtocolMode;
  }
  if (typeof parsed.requestedAlias === 'string' && parsed.requestedAlias.length > 0) {
    result.requestedAlias = parsed.requestedAlias;
  }
  if (Array.isArray(parsed.toolNames)) {
    const names = parsed.toolNames.filter((item): item is string => typeof item === 'string');
    if (names.length > 0) {
      result.toolNames = names;
    }
  }
  if (parsed.clientAborted === true) {
    result.clientAborted = true;
  }
  if (
    typeof parsed.rejectionReason === 'string' &&
    VALID_REJECTION_REASONS.has(parsed.rejectionReason)
  ) {
    result.rejectionReason = parsed.rejectionReason as TraceRejectionReason;
  }

  return result;
}

/**
 * Extracts ONLY tool/function names from raw OpenAI, Anthropic, or Responses payloads.
 * Never reads or retains tool schemas, descriptions, or arguments.
 */
export function extractSafeToolNames(rawTools: unknown): string[] | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return undefined;
  }
  const names: string[] = [];
  for (const item of rawTools) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item.name === 'string' && item.name.trim().length > 0) {
      names.push(item.name);
      continue;
    }
    if (isRecord(item.function) && typeof item.function.name === 'string') {
      names.push(item.function.name);
    }
  }
  return sanitizeToolNames(names);
}
