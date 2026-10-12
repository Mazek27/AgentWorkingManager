/**
 * Activity feeds (List tab aside, task page card) are fetched a page at a time with an id cursor: the next
 * request passes `before` = id of the last (oldest) entry loaded so far; a page shorter than the limit is the end.
 */
import type { Activity } from '@awm/shared';

/** Page size of every activity feed. */
export const ACTIVITY_PAGE = 5;

/** The `before` cursor for the page after `page`, or `undefined` when `page` was the last one (it is not full). */
export function nextActivityCursor(page: Activity[], limit: number = ACTIVITY_PAGE): string | undefined {
  return page.length >= limit ? page[page.length - 1]?.id : undefined;
}

/** The loaded pages as one newest-first list. */
export function flattenActivity(pages: Activity[][] | undefined): Activity[] {
  return pages ? pages.flat() : [];
}

/** Query string of one activity page (`before` omitted for the first); `extra` is appended verbatim (`&k=v`). */
export function activityPageQuery(before: string | undefined, limit: number = ACTIVITY_PAGE, extra = ''): string {
  const q = new URLSearchParams({ limit: String(limit) });
  if (before) q.set('before', before);
  return `?${q.toString()}${extra}`;
}
