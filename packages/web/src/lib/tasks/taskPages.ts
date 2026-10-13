import type { InfiniteData, QueryKey } from '@tanstack/react-query';
import type { Status, TaskFilter, TaskIndex, TaskPage, TaskPageSort, TaskWithCounts } from '@awm/shared';
import { moveBefore } from './reorder';
import { taskFilterParams } from './taskFilters';

/** Tasks per page of the List tab. */
export const LIST_PAGE = 50;
/** Tasks per page of each Board column. */
export const BOARD_COLUMN_PAGE = 20;

/**
 * The filters of `GET /api/projects/:id/tasks/page` (CONTRACT "Pagination"): the task list filters plus the derived
 * ones and the order (`sort`, absent = board order).
 */
export type TaskPageFilter = TaskFilter & { orphaned?: boolean; needsInput?: boolean; sort?: TaskPageSort };
/** One paged task list: its filters and page size (part of the query key). */
export type TaskPageParams = TaskPageFilter & { limit: number };

/** The List tab's paged query: every filter (status included), `LIST_PAGE` rows a page. */
export function listPageParams(filter: TaskPageFilter): TaskPageParams {
  return { ...filter, limit: LIST_PAGE };
}

/** One Board column's paged query: the filters with the column as the status filter, `BOARD_COLUMN_PAGE` rows a page. */
export function columnPageParams(filter: TaskPageFilter, status: Status): TaskPageParams {
  return { ...filter, status: [status], limit: BOARD_COLUMN_PAGE };
}

/** An expanded milestone row's paged query: its tasks, archived ones included (they count in "Tasks (N)"). */
export function milestoneTaskPageParams(milestoneId: string, limit: number): TaskPageParams {
  return { milestone: milestoneId, includeArchived: true, limit };
}

/** `?status=…&limit=50&cursor=…&orphaned=true` for `GET /api/projects/:id/tasks/page`; no cursor = the first page. */
export function taskPageQueryString(params: TaskPageParams, cursor?: string | null): string {
  const p = taskFilterParams(params);
  if (params.orphaned) p.set('orphaned', 'true');
  if (params.needsInput) p.set('needsInput', 'true');
  if (params.sort && params.sort !== 'position') p.set('sort', params.sort);
  p.set('limit', String(params.limit));
  if (cursor) p.set('cursor', cursor);
  return `?${p.toString()}`;
}

/** `getNextPageParam` of the paged task lists: the page's `nextCursor`, undefined on the last page. */
export function nextTaskPageParam(last: TaskPage): string | undefined {
  return last.nextCursor ?? undefined;
}

/**
 * The loaded pages as one list, in page order. A row seen twice (a reorder across the cursor while paging, see
 * CONTRACT "Pagination") is kept at its first place.
 */
export function flattenTaskPages(pages: readonly TaskPage[] | undefined): TaskWithCounts[] {
  if (!pages) return [];
  const seen = new Set<string>();
  const out: TaskWithCounts[] = [];
  for (const page of pages) {
    for (const t of page.items) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}

/** Tasks matching every filter (all pages); 0 before the first page arrives. */
export function taskPagesTotal(pages: readonly TaskPage[] | undefined): number {
  return pages?.[0]?.total ?? 0;
}

// ---------------------------------------------------------------------------
// Optimistic reorder (useMoveTask) over every cached task list shape of the project (taskRowPrefixes in api/keys)
// ---------------------------------------------------------------------------

export interface TaskMove {
  id: string;
  status?: Status;
  beforeId?: string | null;
}

type TaskPages = InfiniteData<TaskPage, unknown>;

const isTaskPages = (data: unknown): data is TaskPages =>
  !!data && typeof data === 'object' && Array.isArray((data as TaskPages).pages) && Array.isArray((data as TaskPages).pageParams);

const isTaskIndex = (data: unknown): data is TaskIndex =>
  !!data && typeof data === 'object' && Array.isArray((data as TaskIndex).tasks) && !!(data as TaskIndex).counts;

/**
 * The page params of a `keys.taskPages` key (`['task-pages', projectId, params]`); null for other keys (milestone
 * rows: `['milestone-tasks', projectId, milestoneId]`).
 */
function pageParamsOf(key: QueryKey): TaskPageParams | null {
  return key[0] === 'task-pages' && key[2] && typeof key[2] === 'object' ? (key[2] as TaskPageParams) : null;
}

/**
 * A paged list in board order narrowed by status at most, so a task that moves into it can be placed there (a
 * priority- or due-sorted list does not follow the board order).
 */
function onlyStatusFilter(p: TaskPageParams): boolean {
  return (
    !p.q &&
    !p.agent &&
    !p.milestone &&
    !p.priority?.length &&
    !p.label &&
    !p.due &&
    !p.updatedFrom &&
    !p.updatedTo &&
    !p.parent &&
    !p.epic &&
    !p.orphaned &&
    !p.needsInput &&
    !p.deleted &&
    (p.sort ?? 'position') === 'position'
  );
}

/** The task object of `id` in any cached list (arrays or pages), for placing it in a list that did not hold it. */
export function findCachedTask(datas: readonly unknown[], id: string): TaskWithCounts | undefined {
  for (const data of datas) {
    const list = Array.isArray(data) ? (data as TaskWithCounts[]) : isTaskPages(data) ? data.pages.flatMap((p) => p.items) : [];
    const hit = list.find((t) => t.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** `items` cut into pages of the old sizes (the last page takes the difference), keeping cursors and totals. */
function repage(data: TaskPages, items: TaskWithCounts[], totalDelta: number): TaskPages {
  let at = 0;
  const pages = data.pages.map((page, i) => {
    const size = i === data.pages.length - 1 ? items.length - at : page.items.length;
    const slice = items.slice(at, at + Math.max(0, size));
    at += slice.length;
    return { ...page, items: slice, total: Math.max(0, page.total + totalDelta) };
  });
  return { ...data, pages };
}

function movePages(data: TaskPages, params: TaskPageParams | null, move: TaskMove, task: TaskWithCounts | undefined): TaskPages {
  const loaded = data.pages.flatMap((p) => p.items);
  const held = loaded.find((t) => t.id === move.id);
  const current = held ?? task;
  if (!current) return data;
  const moved = move.status ? { ...current, status: move.status } : current;
  const statuses = params?.status;
  const matches = (s: Status) => !statuses?.length || statuses.includes(s);
  // A list that held the task keeps it while its status still matches; another one takes it in only when it
  // filters by nothing but status (other filters could exclude the task).
  const known = !!held || (!!params && onlyStatusFilter(params));
  if (!known) return data;
  const items = loaded.filter((t) => t.id !== move.id);
  if (matches(moved.status)) {
    const at = move.beforeId ? items.findIndex((t) => t.id === move.beforeId) : -1;
    if (at >= 0) items.splice(at, 0, moved);
    // At the end: only when the end is loaded; otherwise it shows up when the last pages load.
    else if (data.pages.at(-1)?.nextCursor === null) items.push(moved);
  }
  const totalDelta = (matches(moved.status) ? 1 : 0) - (matches(current.status) ? 1 : 0);
  if (!held && items.length === loaded.length && totalDelta === 0) return data;
  return repage(data, items, totalDelta);
}

function moveInIndex(data: TaskIndex, move: TaskMove): TaskIndex {
  const entry = data.tasks.find((t) => t.id === move.id);
  if (!entry || !move.status || move.status === entry.status) return data;
  const counts = { ...data.counts, [entry.status]: data.counts[entry.status] - 1, [move.status]: data.counts[move.status] + 1 };
  return { tasks: data.tasks.map((t) => (t.id === move.id ? { ...t, status: move.status! } : t)), counts };
}

/**
 * The optimistic state of one cached query under taskRowPrefixes(projectId) after `move` (CONTRACT "Reordering"):
 * plain lists (`useTasks`) reorder, paged lists (`useTaskPages`, milestone task pages) reorder their loaded rows and
 * drop / take in a task whose status leaves / enters their status filter, the task index updates status and counts.
 * Anything else is returned unchanged. `task` = the moved task from any cache (findCachedTask).
 */
export function applyTaskMove(key: QueryKey, data: unknown, move: TaskMove, task: TaskWithCounts | undefined): unknown {
  if (Array.isArray(data)) {
    return moveBefore(data as TaskWithCounts[], move.id, move.beforeId ?? null).map((t) =>
      t.id === move.id && move.status ? { ...t, status: move.status } : t,
    );
  }
  if (isTaskPages(data)) return movePages(data, pageParamsOf(key), move, task);
  if (isTaskIndex(data)) return moveInIndex(data, move);
  return data;
}
