import { type BoardGrouping, BoardGroupingSchema } from '@awm/shared';
import { type ProjectTab, projectTabHref } from '@/lib/nav/nav';

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type GroupStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const boardGroupKey = (projectId: string) => `awm.boardGroup.${projectId}`;

/** The Board grouping last chosen in this browser for a project (a built-in group or `field:<fieldId>`; `'none'` is stored explicitly); null when nothing valid is stored or storage fails. */
export function readBoardGroup(projectId: string, storage?: GroupStorage): BoardGrouping | null {
  try {
    const parsed = BoardGroupingSchema.safeParse((storage ?? localStorage).getItem(boardGroupKey(projectId)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Where entering a project should go to restore the Board grouping remembered in this browser: only onto the Board
 * with no query string, only when the project has no default view (a default view wins, `useDefaultViewRedirect`)
 * and only for a saved grouping other than `none`. Null = stay.
 */
export function boardGroupRestoreHref(
  projectId: string,
  hasDefaultView: boolean,
  where: { tab: ProjectTab | null; search: string },
  saved: BoardGrouping | null,
): string | null {
  if (where.tab !== 'board' || hasDefaultView) return null;
  if (where.search.replace(/^\?/, '') !== '') return null;
  if (!saved || saved === 'none') return null;
  return `${projectTabHref(projectId, 'board')}?group=${saved}`;
}

/** Remembers the grouping; returns false when storage failed. */
export function writeBoardGroup(projectId: string, group: BoardGrouping, storage?: GroupStorage): boolean {
  try {
    (storage ?? localStorage).setItem(boardGroupKey(projectId), group);
    return true;
  } catch {
    return false;
  }
}
