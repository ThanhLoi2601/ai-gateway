import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { redactString } from '../security/redaction.js';

export interface ErrorPayloadInput {
  message: string;
  type: string;
  code: string;
  param?: string | null;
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
