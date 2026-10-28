import { BUDGET_WARN_THRESHOLDS, type TaskBudget } from '@awm/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { activity, projects, tasks } from '../db/schema.js';
import type { ActivityService } from './activity.js';
import type { Actor } from './context.js';
import { effortTotals, subtasksOf } from './task-queries.js';
import type { TasksService } from './tasks.js';

/**
 * Budgets (CONTRACT "Budgets"): the effective budget of a task is its own `budgetUsd`, else its project's; spent is
 * the USD cost of its live subtasks' measured effort, computed exactly like TaskDetail `effort.costUsd`
 * (`effortTotals`, 4 decimals). Budgets only warn: never a pause, a question or a status change.
 */

/** The effective budget in USD of a task; null when neither the task nor its project has one. */
export function effectiveBudgetUsd(
  db: Db,
  task: { projectId: string; budgetUsd?: number | null | undefined },
): number | null {
  if (task.budgetUsd != null) return task.budgetUsd;
  return db.select({ b: projects.budgetUsd }).from(projects).where(eq(projects.id, task.projectId)).get()?.b ?? null;
}

/** The budget block for `limit` and `spent` (USD): pct rounded down, so it never reads 100 before the 100% warning. */
export function budgetBlock(limit: number, spent: number): TaskBudget {
  return { limit, spent, pct: Math.max(0, Math.floor((spent * 100) / limit + 1e-9)) };
}

/** `budget` of a task (TaskDetail, MCP results); null when no budget applies. `costUsd` = the task's effort cost. */
export function taskBudgetOf(
  db: Db,
  task: { projectId: string; budgetUsd?: number | null | undefined },
  costUsd: number | null | undefined,
): TaskBudget | null {
  const limit = effectiveBudgetUsd(db, task);
  return limit === null ? null : budgetBlock(limit, costUsd ?? 0);
}

/** `budget` of a task by id (cost computed from its live subtasks); null without a budget or for an unknown task. */
export function taskBudgetById(db: Db, taskId: string): TaskBudget | null {
  const task = db
    .select({ projectId: tasks.projectId, budgetUsd: tasks.budgetUsd })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!task) return null;
  const limit = effectiveBudgetUsd(db, task);
  if (limit === null) return null;
  return budgetBlock(limit, effortTotals(subtasksOf(db, taskId))?.costUsd ?? 0);
}

/** The note text of a budget warning (indexed for recall like any note entry). */
export const budgetNoteText = (b: TaskBudget, threshold: number): string =>
  `budget: ${b.pct}% of $${b.limit.toFixed(2)} used ($${b.spent.toFixed(2)} spent, ${threshold}% threshold reached)`;

/** Whether the task already has its `task.budget_warned` row for `threshold` (the durable once-per-task marker). */
const alreadyWarned = (db: Db, taskId: string, threshold: number): boolean =>
  db
    .select({ id: activity.id })
    .from(activity)
    .where(
      and(
        eq(activity.taskId, taskId),
        eq(activity.type, 'task.budget_warned'),
        sql`json_extract(${activity.payload}, '$.threshold') = ${threshold}`,
      ),
    )
    .get() !== undefined;

/**
 * Evaluates the task's budget after its effort changed; must run inside `ctx.mutate`. For every threshold in
 * BUDGET_WARN_THRESHOLDS (ascending) that spent has reached and that was never warned for this task: a task-level note
 * entry (`budgetNoteText`, through `tasks.addNoteEntry`: `note.added`, `task.changed`) and a `task.budget_warned
 * {pct, spentUsd, budgetUsd, threshold}` activity row. A jump past 100% writes both, 80 first. Once a threshold has
 * its row it never fires again for the task, even after the budget is raised and spent falls below it.
 * Returns the thresholds that fired.
 */
export function evaluateTaskBudget(
  db: Db,
  deps: { activity: ActivityService; tasks: Pick<TasksService, 'addNoteEntry'> },
  taskId: string,
  actor?: Actor,
): number[] {
  const task = db
    .select({ projectId: tasks.projectId, budgetUsd: tasks.budgetUsd })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!task) return [];
  const limit = effectiveBudgetUsd(db, task);
  if (limit === null) return [];
  const spent = effortTotals(subtasksOf(db, taskId))?.costUsd ?? 0;
  const block = budgetBlock(limit, spent);
  const fired: number[] = [];
  for (const threshold of BUDGET_WARN_THRESHOLDS) {
    // Integer-friendly comparison (spent / limit >= threshold%), no float division.
    if (spent * 100 < limit * threshold) break;
    if (alreadyWarned(db, taskId, threshold)) continue;
    deps.tasks.addNoteEntry(taskId, { text: budgetNoteText(block, threshold) }, actor);
    deps.activity.record({
      projectId: task.projectId,
      taskId,
      agentId: actor?.agentId,
      type: 'task.budget_warned',
      payload: { pct: block.pct, spentUsd: spent, budgetUsd: limit, threshold },
    });
    fired.push(threshold);
  }
  return fired;
}
