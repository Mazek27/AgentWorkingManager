/**
 * Saved views (CONTRACT "Saved views"): pure helpers. A view = a tab + the List / Board URL params, so its URL is
 * the tab's URL with those params; the active view is the one whose normalised params and tab equal the page's.
 */
import { VIEW_QUERY_KEYS, type SavedView, type ViewQuery } from '@awm/shared';
import { projectTabHref, type ProjectTab } from './nav';

/** The stored part of a view (what `viewHref` / `sameView` read). */
export type ViewLike = Pick<SavedView, 'tab' | 'query'>;

/** `sort=position` is the default order, so a URL with and without it is the same view. */
const isDefaultValue = (key: string, value: string) => key === 'sort' && value === 'position';

/**
 * The view query of URL params: only the keys a view may store, non-empty values, in the key order of
 * `VIEW_QUERY_KEYS` (stable), defaults dropped. Other params (`trash`, `at`, ...) are never stored.
 */
export function viewQueryFrom(params: URLSearchParams): ViewQuery {
  const out: ViewQuery = {};
  for (const key of VIEW_QUERY_KEYS) {
    const value = params.get(key)?.trim();
    if (value && !isDefaultValue(key, value)) out[key] = value;
  }
  return out;
}

/** A stored query in the same normal form as `viewQueryFrom` (so older / hand-written rows still match). */
const normalized = (query: ViewQuery): ViewQuery => viewQueryFrom(new URLSearchParams(Object.entries(query) as [string, string][]));

/** `/projects/:id[/list]` + `?params` of a view (no view id in the URL, so it stays shareable). */
export function viewHref(projectId: string, view: ViewLike): string {
  const qs = new URLSearchParams(Object.entries(normalized(view.query)) as [string, string][]).toString();
  return projectTabHref(projectId, view.tab) + (qs ? `?${qs}` : '');
}

/** The view opens exactly this tab with exactly these filter params. */
export function sameView(view: ViewLike, tab: ProjectTab | null, params: URLSearchParams): boolean {
  if (view.tab !== tab) return false;
  return JSON.stringify(Object.entries(normalized(view.query))) === JSON.stringify(Object.entries(viewQueryFrom(params)));
}

/** The first view equal to the page's tab + params, else undefined. */
export function matchingView<V extends ViewLike>(views: readonly V[], tab: ProjectTab | null, params: URLSearchParams): V | undefined {
  return views.find((v) => sameView(v, tab, params));
}

/**
 * Where to go when entering a project: the default view's URL when the user landed on the Board or List tab with no
 * query string and a default exists whose URL differs from the current one; else null.
 */
export function defaultViewRedirect(
  projectId: string,
  views: readonly (ViewLike & Pick<SavedView, 'isDefault'>)[],
  where: { tab: ProjectTab | null; search: string },
): string | null {
  if (where.tab !== 'board' && where.tab !== 'list') return null;
  if (where.search.replace(/^\?/, '') !== '') return null;
  const def = views.find((v) => v.isDefault);
  if (!def) return null;
  const href = viewHref(projectId, def);
  return href === projectTabHref(projectId, where.tab) ? null : href;
}

/** Views whose name contains the text (case-insensitive); an empty text keeps all. */
export function filterViews<V extends Pick<SavedView, 'name'>>(views: readonly V[], text: string): V[] {
  const q = text.trim().toLowerCase();
  return q ? views.filter((v) => v.name.toLowerCase().includes(q)) : [...views];
}

/** ArrowDown / ArrowUp over `length` items, clamped (no wrap); -1 = nothing yet. */
export function moveIndex(index: number, key: 'ArrowDown' | 'ArrowUp', length: number): number {
  if (length === 0) return -1;
  if (key === 'ArrowDown') return Math.min(index + 1, length - 1);
  return Math.max(index - 1, 0);
}

/** The sidebar's `views` prop for the active project (`active` = the page shows exactly that view). */
export interface SidebarViews {
  projectId: string;
  items: { id: string; name: string; href: string; isDefault: boolean; active: boolean }[];
}

export function sidebarViews(
  projectId: string,
  views: readonly SavedView[],
  where: { tab: ProjectTab | null; search: string },
): SidebarViews {
  const current = matchingView(views, where.tab, new URLSearchParams(where.search));
  return {
    projectId,
    items: views.map((v) => ({ id: v.id, name: v.name, href: viewHref(projectId, v), isDefault: v.isDefault, active: v.id === current?.id })),
  };
}

