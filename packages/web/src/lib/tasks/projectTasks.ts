import type { TaskIndexCounts, TaskRef, TaskWithCounts } from '@awm/shared';
import { hasLabelFilter, type UiFilters } from './taskFilters';

/** Board (`/projects/:id`) or List (`/projects/:id/list`): the route decides the view. */
export type TaskView = 'board' | 'list';

/**
 * Project totals for the filter bar (never narrowed by the other filters): the task index counts (`GET /tasks/index`).
 * `archived`: archived tasks, counted only while "Show archived" is on.
 */
export type TaskCounts = TaskIndexCounts;

/** All zeros: the counts until the task index arrives. */
export const NO_COUNTS: TaskCounts = {
  all: 0,
  todo: 0,
  in_progress: 0,
  in_review: 0,
  blocked: 0,
  done: 0,
  orphaned: 0,
  needsInput: 0,
  archived: 0,
};

/** Done tasks that "Archive done" would archive now (the archived ones are already hidden). */
export function archivableCount(counts: Pick<TaskCounts, 'done' | 'archived'>): number {
  return Math.max(0, counts.done - counts.archived);
}

/** Dependency / question titles by task id, from the task index (or any unfiltered list). */
export function taskIndexOf(
  tasks: ReadonlyArray<Pick<TaskWithCounts, 'id' | 'title' | 'status'>>,
): Map<string, TaskRef> {
  return new Map(tasks.map((t) => [t.id, { id: t.id, title: t.title, status: t.status }]));
}

/** An epic for the "Epic" filter and the bulk "Set epic" select. */
export interface EpicOption {
  id: string;
  title: string;
}

/**
 * The project's epics (CONTRACT "Parent tasks (epics)"): the live tasks of the task index that are the effective parent
 * of another indexed task, in index (board) order.
 */
export function epicsOf(tasks: ReadonlyArray<{ id: string; title: string; parentId?: string | null }>): EpicOption[] {
  const parents = new Set(tasks.map((t) => t.parentId).filter((id): id is string => !!id));
  return tasks.filter((t) => parents.has(t.id)).map((t) => ({ id: t.id, title: t.title }));
}

/**
 * The List footer's hint while reordering is off: what to undo (filters, "Show archived", the priority / due sort) to get
 * the full list in board order back, e.g. "Clear the filters and sort by board order to reorder".
 */
export function reorderHint(filters: Pick<UiFilters, 'archived' | 'sort'>, filtersActive: boolean): string {
  const steps = [
    filtersActive ? 'clear the filters' : null,
    filters.archived ? 'hide archived tasks' : null,
    filters.sort !== 'position' ? 'sort by board order' : null,
  ].filter((step) => step !== null);
  const text = `${steps.length > 0 ? steps.join(' and ') : 'clear the filters'} to reorder`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * How many of the filters behind the board's "More filters" disclosure are active (milestone, sprint, epic / epics only, priority,
 * labels, role, due, date range, custom fields, orphaned, needs input, show archived, trash): the disclosure opens by itself
 * when any is set by the URL.
 */
export function moreFiltersCount(
  filters: Pick<
    UiFilters,
    | 'milestone'
    | 'sprint'
    | 'parent'
    | 'epic'
    | 'priority'
    | 'label'
    | 'role'
    | 'due'
    | 'from'
    | 'to'
    | 'fields'
    | 'orphaned'
    | 'needsInput'
    | 'archived'
  >,
  trashOpen = false,
): number {
  let n = 0;
  if (filters.milestone) n += 1;
  if (filters.sprint) n += 1;
  if (filters.parent) n += 1;
  if (filters.epic) n += 1;
  if (filters.priority.length > 0) n += 1;
  if (hasLabelFilter(filters.label)) n += 1;
  if (filters.role) n += 1;
  if (filters.due) n += 1;
  if (filters.from || filters.to) n += 1;
  if (filters.fields.length > 0) n += 1;
  if (filters.orphaned) n += 1;
  if (filters.needsInput) n += 1;
  if (filters.archived) n += 1;
  if (trashOpen) n += 1;
  return n;
}
