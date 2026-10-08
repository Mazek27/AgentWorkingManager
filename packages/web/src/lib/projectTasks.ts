import type { Status, TaskRef, TaskWithCounts } from '@awm/shared';
import { BOARD_STATUSES } from './format';
import { groupByStatus } from './board';
import type { UiFilters } from './taskFilters';

/** Board (`/projects/:id`) or List (`/projects/:id/list`): the route decides the view. */
export type TaskView = 'board' | 'list';

/**
 * Project totals for the filter bar (never narrowed by the other filters). `archived`: archived tasks in the
 * fetched list (only fetched while "Show archived" is on).
 */
export type TaskCounts = Record<'all' | Status, number> & { orphaned: number; needsInput: number; archived: number };

export function countTasks(
  tasks: ReadonlyArray<Pick<TaskWithCounts, 'status' | 'orphaned' | 'openQuestions' | 'archivedAt'>>,
): TaskCounts {
  const c: TaskCounts = { all: 0, todo: 0, in_progress: 0, blocked: 0, done: 0, orphaned: 0, needsInput: 0, archived: 0 };
  for (const t of tasks) {
    c.all += 1;
    c[t.status] += 1;
    if (t.orphaned) c.orphaned += 1;
    if (t.openQuestions > 0) c.needsInput += 1;
    if (t.archivedAt) c.archived += 1;
  }
  return c;
}

/** Done tasks that "Archive done" would archive now (the archived ones are already hidden). */
export function archivableCount(counts: Pick<TaskCounts, 'done' | 'archived'>): number {
  return Math.max(0, counts.done - counts.archived);
}

/** Dependency / question titles by task id, from the unfiltered list. */
export function taskIndexOf(tasks: ReadonlyArray<Pick<TaskWithCounts, 'id' | 'title' | 'status'>>): Map<string, TaskRef> {
  return new Map(tasks.map((t) => [t.id, { id: t.id, title: t.title, status: t.status }]));
}

/**
 * Columns for the keyboard selection (j / k, h / l): the list is one column, the board one column per status
 * (board order); nothing is selectable while the trash is open.
 */
export function navColumns(
  view: TaskView,
  visible: ReadonlyArray<{ id: string; status: Status }>,
  trashOpen: boolean,
): string[][] {
  if (trashOpen) return [[]];
  if (view === 'list') return [visible.map((t) => t.id)];
  const cols = groupByStatus([...visible]);
  return BOARD_STATUSES.map((s) => cols[s]);
}

/**
 * How many of the filters behind the board's "More filters" disclosure are active (milestone, date range,
 * orphaned, needs input, show archived, trash): the disclosure opens by itself when any is set by the URL.
 */
export function moreFiltersCount(
  filters: Pick<UiFilters, 'milestone' | 'from' | 'to' | 'orphaned' | 'needsInput' | 'archived'>,
  trashOpen = false,
): number {
  let n = 0;
  if (filters.milestone) n += 1;
  if (filters.from || filters.to) n += 1;
  if (filters.orphaned) n += 1;
  if (filters.needsInput) n += 1;
  if (filters.archived) n += 1;
  if (trashOpen) n += 1;
  return n;
}
