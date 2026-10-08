import { useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useMilestones, useTasks, useTrash } from '../api/queries';
import { taskHref } from '../components/TaskCard';
import { TASK_SEARCH_ID, type FilterChange } from '../components/TaskFilterBar';
import { projectTabHref } from '../lib/nav';
import {
  archivableCount,
  countTasks,
  moreFiltersCount,
  navColumns,
  taskIndexOf,
  type TaskView,
} from '../lib/projectTasks';
import { isInteractiveTarget } from '../lib/shortcuts';
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  matchesLocal,
  parseFilters,
  toApiQuery,
  toSearchParams,
} from '../lib/taskFilters';
import { toggleTrashParam, trashCount } from '../lib/trash';
import { useHotkeys } from './useHotkeys';
import { useListSelection } from './useListSelection';

/**
 * Everything the Board and List tabs share (spec 3.1 / 3.10): the filters (URL state), the unfiltered and the
 * server-filtered task queries, the locally narrowed `visible` list, counts, the task index (dependency and
 * question titles), milestone names, the trash view toggle, the keyboard selection and the page hotkeys
 * (j / k [h / l on the board], o / Enter, n, t, `/`, Esc).
 */
export function useProjectTasks({
  projectId,
  view,
  openNewTask,
}: {
  projectId: string;
  view: TaskView;
  /** The "New task" modal of the project layout (`n`). */
  openNewTask: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const board = view === 'board';
  const urlFilters = useMemo(() => parseFilters(searchParams), [searchParams]);
  // On the board the columns are the status filter, so a `status` in the URL is ignored there (and kept for List).
  const filters = useMemo(() => (board ? { ...urlFilters, status: null } : urlFilters), [board, urlFilters]);
  // Unfiltered list (archived ones too while "Show archived" is on): counts, dependency / question titles
  // (taskIndex), "Archive done". Without the toggle it is the query NewTaskForm shares.
  const tasks = useTasks(projectId, filters.archived ? { includeArchived: true } : undefined);
  const apiQuery = useMemo(() => toApiQuery(filters), [filters]);
  // Server-filtered list (the unfiltered query itself when no server-side filter is active).
  const filtered = useTasks(projectId, apiQuery);
  const milestones = useMilestones(projectId);
  const milestoneNames = useMemo(
    () => new Map<string, string>((milestones.data ?? []).map((m) => [m.id, m.name])),
    [milestones.data],
  );
  // Trash view (`?trash=1`): replaces the task list / board; the filters stay in the URL for when it closes.
  const trashQuery = useTrash(projectId);
  const trashOpen = searchParams.get('trash') === '1';
  const toggleTrash = useCallback(() => setSearchParams((prev) => toggleTrashParam(prev)), [setSearchParams]);
  const trash = useMemo(
    () => ({ query: trashQuery, open: trashOpen, toggle: toggleTrash, count: trashCount(trashQuery.data) }),
    [trashQuery, trashOpen, toggleTrash],
  );

  const counts = useMemo(() => countTasks(tasks.data ?? []), [tasks.data]);
  const archivable = archivableCount(counts);

  // Search typing replaces the history entry; the other controls push, so Back undoes them.
  const changeFilters = useCallback<FilterChange>(
    (patch, opts) => setSearchParams((prev) => toSearchParams({ ...parseFilters(prev), ...patch }, prev), opts),
    [setSearchParams],
  );
  const clearFilters = useCallback(
    () => changeFilters({ ...EMPTY_FILTERS, archived: filters.archived }),
    [changeFilters, filters.archived],
  );
  const filtersActive = hasActiveFilters(filters);
  // Reordering works on the project-wide order, so only the full, unfiltered list (archived hidden) is sortable.
  const reorderable = !filtersActive && !filters.archived;
  const moreFilters = moreFiltersCount(filters, trashOpen);

  const taskIndex = useMemo(() => taskIndexOf(tasks.data ?? []), [tasks.data]);
  const visible = useMemo(
    () => (filtered.data ?? []).filter((t) => matchesLocal(t, filters)),
    [filtered.data, filters],
  );

  // Keyboard navigation (see lib/shortcuts): the list is one column, the board one column per status.
  const navigate = useNavigate();
  const columns = useMemo(() => navColumns(view, visible, trashOpen), [view, visible, trashOpen]);
  const selection = useListSelection(columns, `${projectId}|${view}|${searchParams.toString()}`);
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
    '/': () => {
      const search = document.getElementById(TASK_SEARCH_ID);
      if (!(search instanceof HTMLInputElement)) return false;
      search.focus();
      search.select();
    },
    Escape: () => (selection.clear() ? undefined : false),
  });

  return {
    /** The effective filters (the URL's; `status` dropped on the board). */
    filters,
    changeFilters,
    /** Resets every filter but keeps "Show archived". */
    clearFilters,
    filtersActive,
    /** Active filters behind the board's "More filters" disclosure (incl. the trash view). */
    moreFilters,
    reorderable,
    /** Unfiltered project tasks (plus archived ones while "Show archived" is on). */
    tasks,
    /** Server-filtered tasks; `visible` adds the local filters (orphaned, needs input). */
    filtered,
    visible,
    taskIndex,
    counts,
    archivableCount: archivable,
    milestones,
    milestoneNames,
    trash,
    selection,
    selectedTask,
  };
}

export type ProjectTasks = ReturnType<typeof useProjectTasks>;
