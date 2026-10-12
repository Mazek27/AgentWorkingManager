/** Readable text of API / mutation errors (see `ApiError` in api/client.ts). */
import { ApiError } from '@/api/client';

/** `err` is an `ApiError` (with that HTTP `status` when given). */
export function isApiError(err: unknown, status?: number): err is ApiError {
  return err instanceof ApiError && (status === undefined || err.status === status);
}

/** 409: a stale edit (someone else changed it first) or a state conflict. */
export const isConflict = (err: unknown): err is ApiError => isApiError(err, 409);

/** 503: an external service (GitHub, ...) is not configured or unavailable. */
export const isUnavailable = (err: unknown): err is ApiError => isApiError(err, 503);

/**
 * The text to show for an error: `opts.conflict` for a 409 and `opts.unavailable` for a 503 when given, else the
 * error's message (`''` for no error).
 */
export function errorMessage(err: unknown, opts: { conflict?: string; unavailable?: string } = {}): string {
  if (err === null || err === undefined) return '';
  if (opts.conflict !== undefined && isConflict(err)) return opts.conflict;
  if (opts.unavailable !== undefined && isUnavailable(err)) return opts.unavailable;
  return err instanceof Error ? err.message : String(err);
}

/** The zod issues of a server 400 (`details`) as `{ path: 'a.b', message }`; `[]` for anything else. */
export function zodIssues(err: unknown): Array<{ path: string; message: string }> {
  if (!(err instanceof ApiError) || !Array.isArray(err.details)) return [];
  return (err.details as Array<{ path?: unknown; message?: unknown }>).map((i) => ({
    path: Array.isArray(i.path) ? i.path.join('.') : '',
    message: typeof i.message === 'string' ? i.message : '',
  }));
}

/** Server 400 details (zod issues) as readable `path: message` lines, else `[message]`; `[]` for no error. */
export function errorLines(err: unknown): string[] {
  if (!(err instanceof Error)) return [];
  if (err instanceof ApiError && Array.isArray(err.details)) {
    return zodIssues(err).map((i) => [i.path, i.message].filter(Boolean).join(': '));
  }
  return [err.message];
}

/** Shown when answering / dismissing a question that was answered or closed meanwhile (409). */
export const QUESTION_CONFLICT_TEXT = 'Already answered or closed; refreshing.';
