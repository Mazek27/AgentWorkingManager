import { COMMENTS_PAGE_DEFAULT, type CommentsPage } from '@awm/shared';

/** Page param of a paged comment list: the oldest comment loaded so far (absent on the first page) and the size. */
export interface CommentsParam {
  beforeId?: string;
  limit: number;
}

/** First page of a task's comment list. */
export const COMMENTS_FIRST_PAGE: CommentsParam = { limit: COMMENTS_PAGE_DEFAULT };

/** Query string of `GET /api/tasks/:id/comments` for one page. */
export function commentsQuery(param: CommentsParam): string {
  const q = new URLSearchParams({ limit: String(param.limit) });
  if (param.beforeId) q.set('beforeId', param.beforeId);
  return `?${q.toString()}`;
}

/**
 * Next page after the loaded ones (newest first), from the oldest comment loaded. `total` counts only live comments
 * while deleted placeholders are listed too, so the end is a page shorter than `limit`.
 */
export function nextCommentsParam(
  _pages: CommentsPage[],
  last: CommentsPage | undefined,
  limit = COMMENTS_PAGE_DEFAULT,
): CommentsParam | undefined {
  const oldest = last?.comments.at(-1);
  if (!last || !oldest || last.comments.length < limit) return undefined;
  return { beforeId: oldest.id, limit };
}
