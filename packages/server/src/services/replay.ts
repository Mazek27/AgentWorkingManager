// Writes replayed from the plugin's hook outbox carry their original time (`x-awm-original-timestamp`, parsed by
// `originalTimestamp()` in http/original-time.ts). CONTRACT "Original timestamp (hook outbox)".

/** How far back an original time is accepted (older = dated now): 7 days. Bounds how far a row can be backdated. */
export const REPLAY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * True when a replayed write (original time `at`) is older than the subtask's last change (`updatedAt`): a status it
 * carries must not roll back that newer state. Always false for a live write (`at` undefined).
 */
export function isStaleReplay(updatedAt: string, at: string | undefined): boolean {
  return at !== undefined && Date.parse(updatedAt) > Date.parse(at);
}

/**
 * The subtask's `updatedAt` after a write: `ts` (now) for a live write; for a replayed one its original time, but
 * never earlier than the current value. So the writes of one outage, replayed in order, compare against each
 * other's original times rather than the replay time (a queued note followed by a queued `done` still applies).
 */
export function subtaskStamp(updatedAt: string, at: string | undefined, ts: string): string {
  if (at === undefined) return ts;
  return isStaleReplay(updatedAt, at) ? updatedAt : at;
}
