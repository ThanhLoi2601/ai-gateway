import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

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
        message: error.message,
        type: error.type,
        param: error.param ?? null,
        code: error.code,
      },
    },
    status,
  );
}
