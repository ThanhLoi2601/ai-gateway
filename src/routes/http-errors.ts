import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { redactString } from '../security/redaction.js';

export type AnthropicErrorType =
  | 'authentication_error'
  | 'permission_error'
  | 'invalid_request_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'api_error'
  | 'overloaded_error';

const VALID_ANTHROPIC_ERROR_TYPES: ReadonlySet<string> = new Set<AnthropicErrorType>([
  'authentication_error',
  'permission_error',
  'invalid_request_error',
  'not_found_error',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
]);

export interface ErrorPayloadInput {
  message: string;
  type: string;
  code: string;
  param?: string | null;
}

export interface AnthropicErrorInput {
  message: string;
  type?: string;
  code?: string;
}

export interface AnthropicErrorPayload {
  type: 'error';
  error: {
    type: AnthropicErrorType;
    message: string;
  };
}

export function isAnthropicMessagesPath(pathname: string): boolean {
  return (
    pathname === '/v1/messages' ||
    pathname.startsWith('/v1/messages/') ||
    pathname === '/messages' ||
    pathname.startsWith('/messages/')
  );
}

export function toAnthropicErrorType(
  status: number,
  type?: string,
  code?: string,
): AnthropicErrorType {
  if (
    status === 529 ||
    type === 'overloaded_error' ||
    code === 'upstream_overloaded' ||
    status === 503
  ) {
    return 'overloaded_error';
  }
  if (status === 401) {
    return 'authentication_error';
  }
  if (status === 403) {
    return 'permission_error';
  }
  if (status === 404) {
    return 'not_found_error';
  }
  if (status === 429) {
    return 'rate_limit_error';
  }
  if (status === 400 || status === 413 || status === 422) {
    return 'invalid_request_error';
  }
  if (status >= 500) {
    return 'api_error';
  }
  if (type && VALID_ANTHROPIC_ERROR_TYPES.has(type)) {
    return type as AnthropicErrorType;
  }
  return 'api_error';
}

export function buildAnthropicErrorPayload(
  status: number,
  error: AnthropicErrorInput,
): AnthropicErrorPayload {
  return {
    type: 'error',
    error: {
      type: toAnthropicErrorType(status, error.type, error.code),
      message: redactString(error.message),
    },
  };
}

export function sendAnthropicErrorResponse(
  c: Context,
  status: ContentfulStatusCode,
  error: AnthropicErrorInput,
): Response {
  return c.json(buildAnthropicErrorPayload(status, error), status);
}

export function sendErrorResponse(
  c: Context,
  status: ContentfulStatusCode,
  error: ErrorPayloadInput,
): Response {
  return c.json(
    {
      error: {
        message: redactString(error.message),
        type: error.type,
        param: error.param ?? null,
        code: error.code,
      },
    },
    status,
  );
}
