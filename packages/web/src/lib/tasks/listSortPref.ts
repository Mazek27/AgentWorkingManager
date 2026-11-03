import { TaskPageSortSchema } from '@awm/shared';
import { type ProjectTab, projectTabHref } from '@/lib/nav/nav';
import { readViewPref, type ViewPrefStorage, writeViewPref } from '@/lib/nav/viewPrefs';

/** View-pref scope of a project's List sort (`awm.view.list.<projectId>.sort`): field sorts only make sense per project. */
export const listSortScope = (projectId: string) => `list.${projectId}`;

/** The List sort last chosen in this browser for a project (`position` is stored explicitly); null when nothing valid is stored. */
export function readListSort(projectId: string, storage?: ViewPrefStorage): string | null {
  const parsed = TaskPageSortSchema.safeParse(readViewPref(listSortScope(projectId), 'sort', storage));
  return parsed.success ? parsed.data : null;
}

/** Remembers the List sort; returns false when storage failed (kept in memory then). */
export function writeListSort(projectId: string, sort: string, storage?: ViewPrefStorage): boolean {
  return writeViewPref(listSortScope(projectId), 'sort', sort, storage);
}

/**
 * Where entering a project should go to restore the List sort remembered in this browser: only onto the List with
 * no query string, only when the project has no default view (a default view wins) and only for a saved sort other
 * than `position`. Null = stay. Mirrors `boardGroupRestoreHref`.
 */
export function listSortRestoreHref(
  projectId: string,
  hasDefaultView: boolean,
  where: { tab: ProjectTab | null; search: string },
  saved: string | null,
): string | null {
  if (where.tab !== 'list' || hasDefaultView) return null;
  if (where.search.replace(/^\?/, '') !== '') return null;
  if (!saved || saved === 'position') return null;
  return `${projectTabHref(projectId, 'list')}?sort=${encodeURIComponent(saved)}`;
}
