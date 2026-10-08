/**
 * The List tab's activity aside (spec 3.10): the feed is fetched a page at a time; "Earlier activity" grows the
 * `limit` of `useProjectActivity` client-side (the route caps it at 500).
 */

/** Page size (the route's default). */
export const ACTIVITY_PAGE = 50;
/** The route's maximum `limit`. */
export const ACTIVITY_MAX = 500;

/** The next limit after "Earlier activity": one more page, capped. */
export function nextActivityLimit(limit: number): number {
  return Math.min(limit + ACTIVITY_PAGE, ACTIVITY_MAX);
}

/** There may be earlier entries: the feed filled its limit and the limit can still grow. */
export function hasEarlierActivity(count: number, limit: number): boolean {
  return count >= limit && limit < ACTIVITY_MAX;
}