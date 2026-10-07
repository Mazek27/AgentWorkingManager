import type { Context } from 'hono';
import type { ZodType, z } from 'zod';
import { UnsupportedMediaTypeError, ValidationError } from './errors.js';

/** Parses the JSON body with `schema`; throws a 400 ValidationError on malformed JSON or schema violations. */
export async function parseBody<S extends ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) throw new UnsupportedMediaTypeError();
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ValidationError([{ code: 'custom', path: [], message: 'Request body must be valid JSON' }]);
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new ValidationError(result.error.issues);
  return result.data;
}

/** Parses the query string (`?a=1&b=2`) with `schema`. */
export function parseQuery<S extends ZodType>(c: Context, schema: S): z.infer<S> {
  const result = schema.safeParse(c.req.query());
  if (!result.success) throw new ValidationError(result.error.issues);
  return result.data;
}
