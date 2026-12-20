import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { redactString } from '../security/redaction.js';

export type ErrorFailureKind =
  | 'rate_limit'
  | 'server_error'
  | 'timeout'
  | 'auth_error'
  | 'client_error'
  | 'client_abort'
  | 'no_available_keys'
  | 'unknown';

export interface GatewayErrorOptions {
  message: string;
  status: ContentfulStatusCode;
  type: string;
  code: string;
  param?: string | null;
  failureKind: ErrorFailureKind;
  retryAfterMs?: number;
  providerId?: string;
  model?: string;
  credentialLabel?: string;
  upstreamStatus?: number;
  cause?: unknown;
}

export interface OpenAIErrorPayload {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string;
  };
}

export interface RetryDecision {
  retryable: boolean;
  rotateSameProvider: boolean;
  maxSameProviderRetries: number;
  fallbackNextTarget: boolean;
  failureKind: ErrorFailureKind;
}

export class GatewayError extends Error {
  readonly status: ContentfulStatusCode;
  readonly type: string;
  readonly code: string;
  readonly param: string | null;
  readonly failureKind: ErrorFailureKind;
  readonly retryAfterMs?: number;
  readonly providerId?: string;
  readonly model?: string;
  readonly credentialLabel?: string;
  readonly upstreamStatus?: number;

  constructor(options: GatewayErrorOptions) {
    super(
      redactString(options.message),
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'GatewayError';
    this.status = options.status;
    this.type = options.type;
    this.code = options.code;
    this.param = options.param ?? null;
    this.failureKind = options.failureKind;
    this.retryAfterMs = options.retryAfterMs;
    this.providerId = options.providerId;
    this.model = options.model;
    this.credentialLabel = options.credentialLabel;
    this.upstreamStatus = options.upstreamStatus;
  }
}

export function toOpenAIErrorPayload(error: GatewayError): OpenAIErrorPayload {
  return {
    error: {
      message: redactString(error.message),
      type: error.type,
      param: error.param,
      code: error.code,
    },
  };
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return undefined;
    }
    return Math.ceil(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) {
    return undefined;
  }

  const deltaMs = parsedDate - nowMs;
  if (deltaMs <= 0) {
    return undefined;
  }
  return Math.ceil(deltaMs);
}

function isAbortLikeError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if ('name' in error && error.name === 'AbortError') {
    return true;
  }
  return false;
}

export function isClientAbortError(error: unknown, clientSignal?: AbortSignal): boolean {
  if (clientSignal?.aborted) {
    return true;
  }
  if (error instanceof GatewayError && error.failureKind === 'client_abort') {
    return true;
  }
  if (clientSignal === undefined && isAbortLikeError(error)) {
    return true;
  }
  return false;
}

export function classifyRetryability(error: unknown, clientSignal?: AbortSignal): RetryDecision {
  if (isClientAbortError(error, clientSignal)) {
    return {
      retryable: false,
      rotateSameProvider: false,
      maxSameProviderRetries: 0,
      fallbackNextTarget: false,
      failureKind: 'client_abort',
    };
  }

  if (error instanceof GatewayError) {
    switch (error.failureKind) {
      case 'rate_limit':
        return {
          retryable: true,
          rotateSameProvider: true,
          maxSameProviderRetries: Number.POSITIVE_INFINITY,
          fallbackNextTarget: true,
          failureKind: 'rate_limit',
        };
      case 'auth_error':
        return {
          retryable: true,
          rotateSameProvider: true,
          maxSameProviderRetries: Number.POSITIVE_INFINITY,
          fallbackNextTarget: true,
          failureKind: 'auth_error',
        };
      case 'server_error':
      case 'timeout':
        return {
          retryable: true,
          rotateSameProvider: true,
          maxSameProviderRetries: 1,
          fallbackNextTarget: true,
          failureKind: error.failureKind,
        };
      case 'no_available_keys':
        return {
          retryable: true,
          rotateSameProvider: false,
          maxSameProviderRetries: 0,
          fallbackNextTarget: true,
          failureKind: 'no_available_keys',
        };
      case 'client_error':
        return {
          retryable: false,
          rotateSameProvider: false,
          maxSameProviderRetries: 0,
          fallbackNextTarget: false,
          failureKind: 'client_error',
        };
      case 'client_abort':
        return {
          retryable: false,
          rotateSameProvider: false,
          maxSameProviderRetries: 0,
          fallbackNextTarget: false,
          failureKind: 'client_abort',
        };
      case 'unknown':
        return {
          retryable: false,
          rotateSameProvider: false,
          maxSameProviderRetries: 0,
          fallbackNextTarget: false,
          failureKind: 'unknown',
        };
    }
  }

  return {
    retryable: false,
    rotateSameProvider: false,
    maxSameProviderRetries: 0,
    fallbackNextTarget: false,
    failureKind: 'unknown',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ParsedUpstreamErrorBody {
  message?: string;
  code?: string;
  param?: string | null;
}

function parseUpstreamErrorBody(bodyText: string | undefined): ParsedUpstreamErrorBody {
  if (!bodyText) {
    return {};
  }

  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) {
      return { message: trimmed.slice(0, 500) };
    }
    const errObj = isRecord(parsed.error) ? parsed.error : parsed;
    const message = typeof errObj.message === 'string' ? errObj.message : undefined;
    const code = typeof errObj.code === 'string' ? errObj.code : undefined;
    const param =
      typeof errObj.param === 'string' ? errObj.param : errObj.param === null ? null : undefined;
    return { message, code, param };
  } catch {
    return { message: trimmed.slice(0, 500) };
  }
}

export interface MapUpstreamHttpErrorParams {
  status: number;
  bodyText?: string;
  retryAfterHeader?: string | null;
  providerId?: string;
  model?: string;
  credentialLabel?: string;
  nowMs?: number;
}

export function mapUpstreamHttpError(params: MapUpstreamHttpErrorParams): GatewayError {
  const parsed = parseUpstreamErrorBody(params.bodyText);
  const { status, providerId, model, credentialLabel } = params;
  const fallbackMessage = parsed.message ?? `Upstream provider returned HTTP ${status}`;

  if (status === 400) {
    return new GatewayError({
      message: fallbackMessage,
      status: 400,
      type: 'invalid_request_error',
      code: parsed.code ?? 'invalid_request_error',
      param: parsed.param ?? null,
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 413) {
    return new GatewayError({
      message: fallbackMessage,
      status: 413,
      type: 'invalid_request_error',
      code: parsed.code ?? 'payload_too_large',
      param: parsed.param ?? null,
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 422) {
    return new GatewayError({
      message: fallbackMessage,
      status: 422,
      type: 'invalid_request_error',
      code: parsed.code ?? 'unprocessable_entity',
      param: parsed.param ?? null,
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 404) {
    return new GatewayError({
      message: fallbackMessage,
      status: 404,
      type: 'not_found_error',
      code: parsed.code ?? 'upstream_not_found',
      param: parsed.param ?? null,
      failureKind: 'client_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 401) {
    return new GatewayError({
      message: parsed.message ?? 'Upstream authentication failed',
      status: 502,
      type: 'authentication_error',
      code: 'upstream_authentication_error',
      param: parsed.param ?? null,
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 403) {
    return new GatewayError({
      message: parsed.message ?? 'Upstream permission denied',
      status: 502,
      type: 'permission_error',
      code: 'upstream_permission_error',
      param: parsed.param ?? null,
      failureKind: 'auth_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status === 429) {
    return new GatewayError({
      message: parsed.message ?? 'Upstream provider rate limited',
      status: 429,
      type: 'rate_limit_error',
      code: 'upstream_rate_limited',
      param: parsed.param ?? null,
      failureKind: 'rate_limit',
      retryAfterMs: parseRetryAfterMs(params.retryAfterHeader, params.nowMs),
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  if (status >= 500) {
    const gatewayStatus: ContentfulStatusCode = status === 503 ? 503 : status === 504 ? 504 : 502;
    return new GatewayError({
      message: parsed.message ?? `Upstream provider error (HTTP ${status})`,
      status: gatewayStatus,
      type: 'api_error',
      code: 'upstream_server_error',
      param: parsed.param ?? null,
      failureKind: 'server_error',
      providerId,
      model,
      credentialLabel,
      upstreamStatus: status,
    });
  }

  return new GatewayError({
    message: fallbackMessage,
    status: 400,
    type: 'invalid_request_error',
    code: parsed.code ?? 'upstream_client_error',
    param: parsed.param ?? null,
    failureKind: 'client_error',
    providerId,
    model,
    credentialLabel,
    upstreamStatus: status,
  });
}
