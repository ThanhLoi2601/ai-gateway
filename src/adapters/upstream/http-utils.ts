import { GatewayError } from '../../core/errors.js';

export const MAX_ERROR_BODY_BYTES = 16 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeHeaders(
  defaultHeaders: Record<string, string> | undefined,
  requiredHeaders: Record<string, string>,
): Headers {
  const headers = new Headers();
  if (defaultHeaders) {
    for (const [key, value] of Object.entries(defaultHeaders)) {
      headers.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(requiredHeaders)) {
    headers.set(key, value);
  }
  return headers;
}

export async function readTextCapped(
  response: Response,
  maxBytes: number = MAX_ERROR_BODY_BYTES,
): Promise<string> {
  if (!response.body) {
    return await response.text();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalBytes = 0;
  let result = '';

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        result += decoder.decode();
        break;
      }
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      totalBytes += slice.byteLength;
      result += decoder.decode(slice, { stream: true });
      if (value.byteLength >= remaining) {
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on drained error bodies.
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released locks.
    }
  }

  return result;
}

export interface AttemptAbortState {
  controller: AbortController;
  didTimeout: () => boolean;
  clearConnectTimer: () => void;
  cleanup: () => void;
}

export function resolveProviderConnectTimeoutMs(
  providerConfig: { timeoutMs?: number | null },
  serverConfig: { connectTimeoutMs: number },
): number {
  return providerConfig.timeoutMs ?? serverConfig.connectTimeoutMs;
}

export function createAttemptAbortState(
  clientSignal: AbortSignal,
  connectTimeoutMs: number,
  requestTimeoutMs?: number,
): AttemptAbortState {
  const controller = new AbortController();
  let timedOut = false;

  if (clientSignal.aborted) {
    controller.abort(clientSignal.reason);
  }

  const onClientAbort = (): void => {
    controller.abort(clientSignal.reason);
  };
  clientSignal.addEventListener('abort', onClientAbort, { once: true });

  const connectTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Upstream connect timeout after ${connectTimeoutMs}ms`));
  }, connectTimeoutMs);
  connectTimer.unref();

  let requestTimer: ReturnType<typeof setTimeout> | undefined;
  if (requestTimeoutMs !== undefined && requestTimeoutMs > 0) {
    const effectiveRequestTimeoutMs = Math.max(requestTimeoutMs, connectTimeoutMs);
    requestTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Upstream request timeout after ${effectiveRequestTimeoutMs}ms`));
    }, effectiveRequestTimeoutMs);
    requestTimer.unref();
  }

  let connectCleared = false;
  const clearConnectTimer = (): void => {
    if (!connectCleared) {
      connectCleared = true;
      clearTimeout(connectTimer);
    }
  };

  const cleanup = (): void => {
    clearConnectTimer();
    if (requestTimer !== undefined) {
      clearTimeout(requestTimer);
    }
    clientSignal.removeEventListener('abort', onClientAbort);
  };

  return {
    controller,
    didTimeout: () => timedOut,
    clearConnectTimer,
    cleanup,
  };
}

export function normalizeTransportError(
  error: unknown,
  clientSignal: AbortSignal,
  didTimeout: boolean,
  providerId: string,
  model: string,
  credentialLabel: string,
): GatewayError {
  if (error instanceof GatewayError) {
    return error;
  }

  if (clientSignal.aborted) {
    return new GatewayError({
      message: 'Request aborted by client',
      status: 499 as GatewayError['status'],
      type: 'api_error',
      code: 'client_aborted',
      failureKind: 'client_abort',
      providerId,
      model,
      credentialLabel,
      cause: error,
    });
  }

  if (didTimeout) {
    return new GatewayError({
      message: 'Upstream request timed out',
      status: 504,
      type: 'api_error',
      code: 'upstream_timeout',
      failureKind: 'timeout',
      providerId,
      model,
      credentialLabel,
      cause: error,
    });
  }

  const detail =
    error instanceof Error ? error.message : 'Network error communicating with upstream';
  return new GatewayError({
    message: `Upstream network error: ${detail}`,
    status: 502,
    type: 'api_error',
    code: 'upstream_network_error',
    failureKind: 'server_error',
    providerId,
    model,
    credentialLabel,
    cause: error,
  });
}
