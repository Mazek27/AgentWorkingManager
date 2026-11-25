import type { Status, TaskCard } from '@awm/shared';
import { isFieldRef } from '@awm/shared';
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import {
  type PagedTasks,
  useAppTypes,
  useFields,
  useLabels,
  useMilestones,
  useProjectCounts,
  useTaskIndex,
  useTaskPages,
  useTrash,
} from '@/api/queries';
import {
  archivableCount,
  epicsOf,
  moreFiltersCount,
  NO_COUNTS,
  type TaskView,
  taskIndexOf,
} from '@/lib/tasks/projectTasks';
import { STATUS_ORDER, showReviewColumn } from '@/lib/tasks/status';
import {
  applyFilterPatch,
  clearFiltersPatch,
  effectiveGroup,
  effectiveSort,
  type FilterChange,
  hasActiveFilters,
  parseFilters,
  toPageFilter,
} from '@/lib/tasks/taskFilters';
import { columnPageParams, listPageParams } from '@/lib/tasks/taskPages';
import { toggleTrashParam } from '@/lib/tasks/trash';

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
 * index (dependency and question titles) from `GET /tasks/index`, milestone names and the trash view toggle.
 */
export function useProjectTasks({
  projectId,
  view,
  reviewRequired = false,
}: {
  projectId: string;
  view: TaskView;
  /** The project's review gate: fetch the In review column even while it is empty. */
  reviewRequired?: boolean;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const board = view === 'board';
  const urlFilters = useMemo(() => parseFilters(searchParams), [searchParams]);
  // On the board the columns are the status filter and the columns keep board order (drag and drop), so a `status`
  // or `sort` in the URL is ignored there (and kept for List).
  const fields = useFields(projectId);
  // A field sort naming an unknown / archived / unsortable field is ignored (board order); the request waits for the
  // field definitions so it never carries a field the server would reject.
  const fieldSortPending = !board && isFieldRef(urlFilters.sort) && fields.data === undefined && !fields.isError;
  // Likewise a field grouping (Board swimlanes) naming an unknown / archived / non choice-boolean field is no grouping;
  // until the definitions load it is kept and `fieldGroupPending` (the Board waits).
  const fieldGroupPending = board && isFieldRef(urlFilters.group) && fields.data === undefined && !fields.isError;
  const filters = useMemo(
    () =>
      board
        ? {
            ...urlFilters,
            status: null,
            sort: 'position' as const,
            group: effectiveGroup(urlFilters.group, fields.isError ? [] : fields.data),
          }
        : { ...urlFilters, sort: effectiveSort(urlFilters.sort, fields.isError ? [] : fields.data) },
    [board, urlFilters, fields.data, fields.isError],
  );
  // Counts, "Archive done" and dependency / question titles over the whole project (archived ones too while
  // "Show archived" is on).
  const index = useTaskIndex(projectId, filters.archived);
  const pageFilter = useMemo(() => toPageFilter(filters), [filters]);
  const trashOpen = searchParams.get('trash') === '1';
  const list = useTaskPages(projectId, listPageParams(pageFilter, 'card'), {
    enabled: !board && !trashOpen && !fieldSortPending,
  });
  const boardOn = { enabled: board && !trashOpen };
  const counts = index.data?.counts ?? NO_COUNTS;
  // The In review column is fetched only with the review gate or while tasks are in review (CONTRACT "Review gate").
  const reviewColumn = showReviewColumn(reviewRequired, counts.in_review);
  const columns: Record<Status, PagedTasks<TaskCard>> = {
    todo: useTaskPages(projectId, columnPageParams(pageFilter, 'todo', 'card'), boardOn),
    in_progress: useTaskPages(projectId, columnPageParams(pageFilter, 'in_progress', 'card'), boardOn),
    in_review: useTaskPages(projectId, columnPageParams(pageFilter, 'in_review', 'card'), {
      enabled: boardOn.enabled && reviewColumn,
    }),
    blocked: useTaskPages(projectId, columnPageParams(pageFilter, 'blocked', 'card'), boardOn),
    done: useTaskPages(projectId, columnPageParams(pageFilter, 'done', 'card'), boardOn),
  };
  const milestones = useMilestones(projectId);
  const labels = useLabels(projectId);
  const appTypes = useAppTypes(projectId);
  const milestoneNames = useMemo(
    () => new Map<string, string>((milestones.data ?? []).map((m) => [m.id, m.name])),
    [milestones.data],
  );
  // Trash view (`?trash=1`): replaces the task list / board; the filters stay in the URL for when it closes.
  const trashQuery = useTrash(projectId, trashOpen);
  const trashCounts = useProjectCounts(projectId);
  const toggleTrash = useCallback(() => setSearchParams((prev) => toggleTrashParam(prev)), [setSearchParams]);
  const trash = useMemo(
    () => ({
      query: trashQuery,
      open: trashOpen,
      toggle: toggleTrash,
      count: trashCounts.data ? trashCounts.data.trash.tasks + trashCounts.data.trash.subtasks : 0,
    }),
    [trashQuery, trashOpen, toggleTrash, trashCounts.data],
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
  const epics = useMemo(() => epicsOf(index.data?.tasks ?? []), [index.data]);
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
    : {
        loaded: list.loaded,
        isPending: list.isPending,
        error: list.error,
        isPlaceholderData: list.isPlaceholderData,
        total: list.total,
      };

  return {
    /** The effective filters (the URL's; `status` and `sort` dropped on the board, `group` per `effectiveGroup`). */
    filters,
    /** The Board's `group` names a field while the field definitions load (render the grouped board after). */
    fieldGroupPending,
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
    /** The project's epics (tasks with child tasks in the index): the "Epic" filter and bulk "Set epic". */
    epics,
    counts,
    archivableCount: archivable,
    milestones,
    milestoneNames,
    /** The project's custom field definitions (card / row chips via `FieldDefsContext`). */
    fields,
    /** The project's labels (the "Labels" filter). */
    labels,
    /** The project's app types (the "App type" filter and the card / row colour). */
    appTypes,
    trash,
  };
}

export type ProjectTasks = ReturnType<typeof useProjectTasks>;
