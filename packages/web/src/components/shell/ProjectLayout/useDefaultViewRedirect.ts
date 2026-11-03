import type { SavedView } from '@awm/shared';
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import type { ProjectTab } from '@/lib/nav/nav';
import { defaultViewRedirect } from '@/lib/nav/views';
import { boardGroupRestoreHref, readBoardGroup } from '@/lib/tasks/boardGroupPref';
import { listSortRestoreHref, readListSort } from '@/lib/tasks/listSortPref';

/** True once the views are loaded and this project's entry has not been decided yet (a ref holds the decided id). */
export function shouldDecide(
  decidedFor: string | null,
  projectId: string,
  views: readonly SavedView[] | undefined,
): boolean {
  return views !== undefined && decidedFor !== projectId;
}

/**
 * Entering a project (its id changes, or the first load) onto the Board or List tab with no query string opens the
 * project's default view (URL replaced, so Back does not bounce). Decided once per project entry, as soon as the
 * views are loaded: later tab clicks and shared links with params never redirect (CONTRACT "Saved views").
 * Without a default view, a bare Board entry restores the grouping last chosen in this browser (`?group=`,
 * `boardGroupRestoreHref`), a bare List entry the last List sort (`?sort=`, `listSortRestoreHref`).
 */
export function useDefaultViewRedirect(
  projectId: string,
  views: readonly SavedView[] | undefined,
  where: { tab: ProjectTab | null; search: string },
): void {
  const navigate = useNavigate();
  const decidedFor = useRef<string | null>(null);
  const { tab, search } = where;

  useEffect(() => {
    if (!views || !shouldDecide(decidedFor.current, projectId, views)) return;
    decidedFor.current = projectId;
    const hasDefault = views.some((v) => v.isDefault);
    const href =
      defaultViewRedirect(projectId, views, { tab, search }) ??
      boardGroupRestoreHref(projectId, hasDefault, { tab, search }, readBoardGroup(projectId)) ??
      listSortRestoreHref(projectId, hasDefault, { tab, search }, readListSort(projectId));
    if (href) navigate(href, { replace: true });
  }, [projectId, views, tab, search, navigate]);
}
