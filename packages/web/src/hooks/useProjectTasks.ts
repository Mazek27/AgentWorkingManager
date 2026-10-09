import { useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { Status } from '@awm/shared';
import { useLabels, useMilestones, useTaskIndex, useTaskPages, useTrash, type PagedTasks } from '@/api/queries';
import { taskHref } from '@/lib/hrefs';
import { projectTabHref } from '@/lib/nav';
import { STATUS_ORDER, showReviewColumn } from '@/lib/status';
import {
  NO_COUNTS,
  archivableCount,
  moreFiltersCount,
  navColumns,
  taskIndexOf,
  type TaskView,
} from '@/lib/projectTasks';
import { isInteractiveTarget } from '@/lib/shortcuts';
import {
  TASK_SEARCH_ID,
  applyFilterPatch,
  clearFiltersPatch,
  hasActiveFilters,
  parseFilters,
  toPageFilter,
  type FilterChange,
} from '@/lib/taskFilters';
import { columnPageParams, listPageParams } from '@/lib/taskPages';
import { toggleTrashParam, trashCount } from '@/lib/trash';
import { useHotkeys } from './useHotkeys';
import { useListSelection } from './useListSelection';

/** The state of the tab's task list as a whole (the List query, or every Board column together). */
export interface TaskFeed {
  /** Every query of the tab has rows to show. */
  loaded: boolean;
  isPending: boolean;
  error: Error | null;
  isPlaceholderData: boolean;
  /** Tasks matching the filters (all pages; the sum of the columns on the board). */
  total: number;
}

/**
 * Everything the Board and List tabs share (spec 3.1 / 3.10): the filters (URL state), the paged task queries
 * (List: one; Board: one per status column, CONTRACT "Pagination"), the loaded `visible` rows, counts and the task
 * index (dependency and question titles) from `GET /tasks/index`, milestone names, the trash view toggle, the
 * keyboard selection and the page hotkeys (j / k [h / l on the board], o / Enter, n, t, g, `/`, Esc).
 */
export function useProjectTasks({
  projectId,
  view,
  openNewTask,
  reviewRequired = false,
}: {
  projectId: string;
  view: TaskView;
  /** The project's review gate: fetch the In review column even while it is empty. */
  reviewRequired?: boolean;
  /** The "New task" modal of the project layout (`n`). */
  openNewTask: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const board = view === 'board';
  const urlFilters = useMemo(() => parseFilters(searchParams), [searchParams]);
  // On the board the columns are the status filter and the columns keep board order (drag and drop), so a `status`
  // or `sort` in the URL is ignored there (and kept for List).
  const filters = useMemo(
    () => (board ? { ...urlFilters, status: null, sort: 'position' as const } : urlFilters),
    [board, urlFilters],
  );
  // Counts, "Archive done" and dependency / question titles over the whole project (archived ones too while
  // "Show archived" is on).
  const index = useTaskIndex(projectId, filters.archived);
  const pageFilter = useMemo(() => toPageFilter(filters), [filters]);
  const trashOpen = searchParams.get('trash') === '1';
  const list = useTaskPages(projectId, listPageParams(pageFilter), { enabled: !board && !trashOpen });
  const boardOn = { enabled: board && !trashOpen };
  const counts = index.data?.counts ?? NO_COUNTS;
  // The In review column is fetched only with the review gate or while tasks are in review (CONTRACT "Review gate").
  const reviewColumn = showReviewColumn(reviewRequired, counts.in_review);
  const columns: Record<Status, PagedTasks> = {
    todo: useTaskPages(projectId, columnPageParams(pageFilter, 'todo'), boardOn),
    in_progress: useTaskPages(projectId, columnPageParams(pageFilter, 'in_progress'), boardOn),
    in_review: useTaskPages(projectId, columnPageParams(pageFilter, 'in_review'), { enabled: boardOn.enabled && reviewColumn }),
    blocked: useTaskPages(projectId, columnPageParams(pageFilter, 'blocked'), boardOn),
    done: useTaskPages(projectId, columnPageParams(pageFilter, 'done'), boardOn),
  };
  const milestones = useMilestones(projectId);
  const labels = useLabels(projectId);
  const milestoneNames = useMemo(
    () => new Map<string, string>((milestones.data ?? []).map((m) => [m.id, m.name])),
    [milestones.data],
  );
  // Trash view (`?trash=1`): replaces the task list / board; the filters stay in the URL for when it closes.
  const trashQuery = useTrash(projectId);
  const toggleTrash = useCallback(() => setSearchParams((prev) => toggleTrashParam(prev)), [setSearchParams]);
  const trash = useMemo(
    () => ({ query: trashQuery, open: trashOpen, toggle: toggleTrash, count: trashCount(trashQuery.data) }),
    [trashQuery, trashOpen, toggleTrash],
  );

  const archivable = archivableCount(counts);

  // Search typing replaces the history entry; the other controls push, so Back undoes them.
  const changeFilters = useCallback<FilterChange>(
    (patch, opts) => setSearchParams((prev) => applyFilterPatch(prev, patch), opts),
    [setSearchParams],
  );
  const clearFilters = useCallback(() => changeFilters(clearFiltersPatch()), [changeFilters]);
  const filtersActive = hasActiveFilters(filters);
  // Reordering works on the project-wide order, so only the full, unfiltered list in board order (archived hidden) is
  // sortable.
  const reorderable = !filtersActive && !filters.archived && filters.sort === 'position';
  const moreFilters = moreFiltersCount(filters, trashOpen);

  const taskIndex = useMemo(() => taskIndexOf(index.data?.tasks ?? []), [index.data]);
  // A disabled (not fetched) In review column never loads, so it does not count for the feed.
  const columnLists = STATUS_ORDER.filter((st) => st !== 'in_review' || reviewColumn).map((st) => columns[st]);
  // The loaded rows: the List query's, or every column's in board order (each column is one status).
  const [todo, inProgress, blocked, inReview, done] = [
    columns.todo.items,
    columns.in_progress.items,
    columns.blocked.items,
    columns.in_review.items,
    columns.done.items,
  ];
  const boardItems = useMemo(
    () => [...todo, ...inProgress, ...blocked, ...inReview, ...done],
    [todo, inProgress, blocked, inReview, done],
  );
  const visible = board ? boardItems : list.items;
  const feed: TaskFeed = board
    ? {
        loaded: columnLists.every((c) => c.loaded),
        isPending: columnLists.some((c) => c.isPending),
        error: columnLists.find((c) => c.error)?.error ?? null,
        isPlaceholderData: columnLists.some((c) => c.isPlaceholderData),
        total: columnLists.reduce((n, c) => n + c.total, 0),
      }
    : { loaded: list.loaded, isPending: list.isPending, error: list.error, isPlaceholderData: list.isPlaceholderData, total: list.total };

  // Keyboard navigation (see lib/shortcuts): the list is one column, the board one column per status.
  const navigate = useNavigate();
  const navCols = useMemo(() => navColumns(view, visible, trashOpen), [view, visible, trashOpen]);
  const selection = useListSelection(navCols, `${projectId}|${view}|${searchParams.toString()}`);
  const selectedTask = useMemo(
    () => (selection.selectedId ? (visible.find((t) => t.id === selection.selectedId) ?? null) : null),
    [visible, selection.selectedId],
  );
  const openSelected = (e: KeyboardEvent) => {
    // Enter on a focused link / button keeps its own meaning.
    if (e.key === 'Enter' && isInteractiveTarget(e.target)) return false;
    if (!selectedTask) return false;
    navigate(taskHref(selectedTask));
  };
  useHotkeys({
    j: () => void selection.move('down'),
    k: () => void selection.move('up'),
    ...(board ? { h: () => void selection.move('left'), l: () => void selection.move('right') } : {}),
    o: openSelected,
    Enter: openSelected,
    n: openNewTask,
    t: () => void navigate(projectTabHref(projectId, 'timeline')),
    g: () => void navigate(projectTabHref(projectId, 'graph')),
    '/': () => {
      const search = document.getElementById(TASK_SEARCH_ID);
      if (!(search instanceof HTMLInputElement)) return false;
      search.focus();
      search.select();
    },
    Escape: () => (selection.clear() ? undefined : false),
  });

  return {
    /** The effective filters (the URL's; `status` and `sort` dropped on the board). */
    filters,
    changeFilters,
    /** Resets every filter but keeps the view options ("Show archived", the List sort). */
    clearFilters,
    filtersActive,
    /** Active filters behind the board's "More filters" disclosure (incl. the trash view). */
    moreFilters,
    reorderable,
    /** The task list as a whole (loading, error, placeholder while new filters load, filtered total). */
    feed,
    /** The List tab's paged query (infinite scroll). */
    list,
    /** The Board's paged query per status column (infinite scroll; `total` = the column count). */
    columns,
    /** Loaded rows of the tab (the List's, or the columns' in board order). */
    visible,
    /** `GET /tasks/index` (counts, titles). */
    index,
    taskIndex,
    counts,
    archivableCount: archivable,
    milestones,
    milestoneNames,
    /** The project's labels (the "Labels" filter). */
    labels,
    trash,
    selection,
    selectedTask,
  };
}

export type ProjectTasks = ReturnType<typeof useProjectTasks>;
