import {
  type Estimate,
  estimateMinutes,
  PRIORITIES,
  type Priority,
  type SprintWithStats,
  type Status,
} from '@awm/shared';

/** The backlog panel lists open work only: everything but `done` (archived tasks are excluded by the server). */
export const BACKLOG_STATUSES: readonly Status[] = ['todo', 'in_progress', 'in_review', 'blocked'];

/** The two planning panels; a drop on the other panel moves the task. */
export type PlanningPanelId = 'backlog' | 'sprint';

export interface PlanningTask {
  id: string;
  title: string;
  priority: Priority;
  position: number;
  estimate: Estimate | null;
}

/** Priority first (p0 .. p3), then board position. Returns a new array. */
export function sortPlanningTasks<T extends Pick<PlanningTask, 'priority' | 'position'>>(tasks: readonly T[]): T[] {
  return [...tasks].sort(
    (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.position - b.position,
  );
}

/** Tasks whose title contains `query` (case-insensitive, trimmed); everything for an empty query. */
export function filterPlanningTasks<T extends Pick<PlanningTask, 'title'>>(tasks: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? tasks.filter((t) => t.title.toLowerCase().includes(q)) : [...tasks];
}

/** Sprints a task can be planned into: the active one first, then the planned ones by start date. */
export function selectableSprints(sprints: readonly SprintWithStats[]): SprintWithStats[] {
  const active = sprints.filter((s) => s.state === 'active');
  const planned = sprints.filter((s) => s.state === 'planned').sort((a, b) => a.startDate.localeCompare(b.startDate));
  return [...active, ...planned];
}

/** The target sprint: `requested` (the URL value) when selectable, else the active sprint, else the first planned; '' = none. */
export function pickPlanningSprint(sprints: readonly SprintWithStats[], requested: string | null): string {
  const options = selectableSprints(sprints);
  return options.find((s) => s.id === requested)?.id ?? options[0]?.id ?? '';
}

export interface PlanningLoad {
  count: number;
  estimatedMinutes: number;
  unestimated: number;
}

/** Task count and estimate sum of a panel (sizes through ESTIMATE_SIZE_MINUTES); follows the task list live. */
export function planningLoad(tasks: readonly Pick<PlanningTask, 'estimate'>[]): PlanningLoad {
  let estimatedMinutes = 0;
  let unestimated = 0;
  for (const t of tasks) {
    if (t.estimate === null || t.estimate === undefined) unestimated += 1;
    else estimatedMinutes += estimateMinutes(t.estimate);
  }
  return { count: tasks.length, estimatedMinutes, unestimated };
}

/** The selection with `id` toggled. */
export function toggleSelected(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (!next.delete(id)) next.add(id);
  return next;
}

/** The selected ids that are still listed, in list order (a moved task leaves the selection). */
export function selectedIds(selected: ReadonlySet<string>, tasks: readonly Pick<PlanningTask, 'id'>[]): string[] {
  return tasks.filter((t) => selected.has(t.id)).map((t) => t.id);
}

/** `sprintId` a task gets when sent to `panel`: the target sprint for `sprint`, null (backlog) for `backlog`. */
export function sprintIdForPanel(panel: PlanningPanelId, sprintId: string): string | null {
  return panel === 'sprint' ? sprintId : null;
}

/** The move a drop makes: null when it landed outside a panel, on the panel the task came from, or without a target sprint. */
export function dropMove(
  from: PlanningPanelId,
  over: string | null | undefined,
  sprintId: string,
): { to: PlanningPanelId; sprintId: string | null } | null {
  if ((over !== 'backlog' && over !== 'sprint') || over === from) return null;
  if (over === 'sprint' && !sprintId) return null;
  return { to: over, sprintId: sprintIdForPanel(over, sprintId) };
}
