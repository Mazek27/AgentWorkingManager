import type { Context } from 'hono';
import { REPLAY_MAX_AGE_MS } from '../services/replay.js';

/** Header the plugin's hook outbox sends on a replayed write (CONTRACT "Original timestamp (hook outbox)"). */
export const ORIGINAL_TIMESTAMP_HEADER = 'x-awm-original-timestamp';

const MAX_FUTURE_MS = 60 * 1000;
// ISO-8601 date-time with an explicit zone (Z or ±hh:mm); a zone-less time would be read in the server's local time.
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The time a replayed write originally happened, from `x-awm-original-timestamp`, as an ISO string; undefined (=
 * now) when the header is missing, not an ISO-8601 date-time with a zone, older than 7 days or more than 60 s in
 * the future. A time up to 60 s ahead clamps to `nowMs`. Never throws.
 */
export function originalTimestamp(c: Context, nowMs = Date.now()): string | undefined {
  const raw = c.req.header(ORIGINAL_TIMESTAMP_HEADER)?.trim();
  if (!raw || !ISO_DATE_TIME.test(raw)) return undefined;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms) || ms < nowMs - REPLAY_MAX_AGE_MS || ms > nowMs + MAX_FUTURE_MS) return undefined;
  return new Date(Math.min(ms, nowMs)).toISOString();
}
