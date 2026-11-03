const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Server limit of `GET /changes?since=` (`CHANGES_LIMITS.maxDays`), kept a minute inside it. */
const MAX_BACK_MS = 30 * DAY_MS - 60_000;
/** A last visit closer than this is no window worth showing (it is the visit being made now): use the default. */
export const MIN_WINDOW_MS = HOUR_MS;
export const DEFAULT_WINDOW_MS = 24 * HOUR_MS;
export const VISIT_KEY = 'awm.lastVisit';

const iso = (ms: number) => new Date(ms).toISOString();
const floorMinute = (ms: number) => Math.floor(ms / 60_000) * 60_000;

/**
 * The start of the "what changed" window: the last visit (the signed-in user's `lastSeenAt`, else the browser's
 * stored one), at most 30 days back; a first visit, an unreadable value or a visit less than an hour ago gives the
 * last 24 hours. Rounded down to the minute so the query key is stable while the page is open.
 */
export function resolveSince(
  lastVisit: string | null | undefined,
  now: number,
): { since: string; firstVisit: boolean } {
  const t = lastVisit ? Date.parse(lastVisit) : Number.NaN;
  if (Number.isNaN(t)) return { since: iso(floorMinute(now - DEFAULT_WINDOW_MS)), firstVisit: true };
  if (now - t < MIN_WINDOW_MS) return { since: iso(floorMinute(now - DEFAULT_WINDOW_MS)), firstVisit: false };
  return { since: iso(floorMinute(Math.max(t, now - MAX_BACK_MS))), firstVisit: false };
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** The browser's stored last visit; null without storage or a value. */
export function readVisit(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): string | null {
  try {
    return storage?.getItem(VISIT_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Stores `now` as the last visit; silently does nothing without storage. */
export function writeVisit(now: number, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
  try {
    storage?.setItem(VISIT_KEY, iso(now));
  } catch {
    // Private window, blocked or full storage: the card falls back to the default window.
  }
}
