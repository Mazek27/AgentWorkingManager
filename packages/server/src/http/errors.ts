import type { ErrorHandler, NotFoundHandler } from 'hono';
import { logger } from '../log.js';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError, RateLimitedError, UpstreamError } from '../errors.js';

/** Request body/query failed validation; rendered as 400 `{ error: 'Validation failed', details }`. */
export class ValidationError extends Error {
  readonly status = 400;
  constructor(readonly details: unknown) {
    super('Validation failed');
    this.name = 'ValidationError';
  }
}

/** Request body is not JSON; rendered as 415. */
export class UnsupportedMediaTypeError extends Error {
  readonly status = 415;
  constructor() {
    super('Expected application/json');
    this.name = 'UnsupportedMediaTypeError';
  }
}

/** Hono `onError` handler: maps domain errors to `{ error, details? }` JSON responses. */
export const onError: ErrorHandler = (err, c) => {
  if (err instanceof UnsupportedMediaTypeError) return c.json({ error: err.message }, 415);
  if (err instanceof ValidationError) return c.json({ error: err.message, details: err.details }, 400);
  if (err instanceof InvalidInputError) return c.json({ error: err.message }, 400);
  if (err instanceof ForbiddenError) return c.json({ error: err.message }, 403);
  if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
  if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
  if (err instanceof UpstreamError) return c.json({ error: err.message }, err.status);
  if (err instanceof RateLimitedError) {
    c.header('Retry-After', String(err.retryAfterSec));
    return c.json({ error: err.message }, 429);
  }
  logger('http').error('unhandled error', { err, method: c.req.method, path: c.req.path, requestId: c.get('requestId') as string | undefined });
  return c.json({ error: 'Internal server error' }, 500);
};

export const apiNotFound: NotFoundHandler = (c) => c.json({ error: 'Not found' }, 404);
