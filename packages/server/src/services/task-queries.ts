import { and, asc, count, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { isTaskOrphaned, type Status, type Subtask, type Task, type TaskRef, type TaskWithCounts } from '@awm/shared';
import type { Db } from '../db/index.js';
import { agents, subtasks, taskDependencies, tasks } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { emptyCounts, type StatusCounts } from '../util.js';
import type { Actor } from './context.js';

// Read helpers shared by the tasks and agents services (avoids a service dependency cycle).

function subtaskCounts(db: Db, where: SQL): Map<string, StatusCounts> {
  const rows = db
    .select({ taskId: subtasks.taskId, status: subtasks.status, n: count() })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(where)
    .groupBy(subtasks.taskId, subtasks.status)
    .all();
  const map = new Map<string, StatusCounts>();
  for (const r of rows) {
    const c = map.get(r.taskId) ?? emptyCounts();
    c[r.status] += r.n;
    c.total += r.n;
    map.set(r.taskId, c);
  }
  return map;
}

const prereq = alias(tasks, 'prereq');
// Insertion order of edges (created_at ties broken by rowid).
const edgeOrder = [asc(taskDependencies.createdAt), asc(sql`${taskDependencies}.rowid`)];

/** Prerequisite ids and readiness per dependent task matching `where` (a condition on `tasks`). */
function dependencyState(db: Db, where: SQL): Map<string, { blockedBy: string[]; isReady: boolean }> {
  const rows = db
    .select({ taskId: taskDependencies.taskId, depId: prereq.id, depStatus: prereq.status })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .innerJoin(prereq, eq(prereq.id, taskDependencies.dependsOnTaskId))
    .where(where)
    .orderBy(...edgeOrder)
    .all();
  const map = new Map<string, { blockedBy: string[]; isReady: boolean }>();
  for (const r of rows) {
    const d = map.get(r.taskId) ?? { blockedBy: [], isReady: true };
    d.blockedBy.push(r.depId);
    if (r.depStatus !== 'done') d.isReady = false;
    map.set(r.taskId, d);
  }
  return map;
}

/**
 * Tasks (with subtask counts, assigned agent, blockedBy, isReady and orphaned) matching `where`,
 * ordered by position, createdAt.
 */
export function queryTasks(db: Db, where: SQL | undefined): TaskWithCounts[] {
  const rows = db
    .select({ task: tasks, agent: agents })
    .from(tasks)
    .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
    .where(where)
    .orderBy(asc(tasks.position), asc(tasks.createdAt))
    .all();
  if (rows.length === 0) return [];
  const scope = where ?? inArray(tasks.id, rows.map((r) => r.task.id));
  const counts = subtaskCounts(db, scope);
  const deps = dependencyState(db, scope);
  return rows.map(({ task, agent }) => ({
    ...task,
    subtaskCounts: counts.get(task.id) ?? emptyCounts(),
    assignedAgent: agent,
    blockedBy: deps.get(task.id)?.blockedBy ?? [],
    isReady: deps.get(task.id)?.isReady ?? true,
    orphaned: isTaskOrphaned({ status: task.status, assignedAgent: agent }),
  }));
}

const refColumns = { id: tasks.id, title: tasks.title, status: tasks.status };

/** Prerequisites (`blockedByTasks`, insertion order) and dependents (`blocks`) of a task, for TaskDetail. */
export function dependencyRefs(db: Db, taskId: string): { blockedByTasks: TaskRef[]; blocks: TaskRef[] } {
  const blockedByTasks = db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(eq(taskDependencies.taskId, taskId))
    .orderBy(...edgeOrder)
    .all();
  const blocks = db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
    .where(eq(taskDependencies.dependsOnTaskId, taskId))
    .orderBy(asc(tasks.position), asc(tasks.createdAt))
    .all();
  return { blockedByTasks, blocks };
}

/** Prerequisites of `taskId` that are not `done` (insertion order). */
export function unmetDependencies(db: Db, taskId: string): TaskRef[] {
  return db
    .select(refColumns)
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(and(eq(taskDependencies.taskId, taskId), ne(tasks.status, 'done')))
    .orderBy(...edgeOrder)
    .all();
}

/** Ids of the tasks that wait on `taskId` (reverse lookup for event fan-out). */
export function dependentIds(db: Db, taskId: string): string[] {
  return db
    .select({ id: taskDependencies.taskId })
    .from(taskDependencies)
    .where(eq(taskDependencies.dependsOnTaskId, taskId))
    .all()
    .map((r) => r.id);
}

/**
 * Readiness gate (CONTRACT "Dependencies"): an agent actor may not start a task whose prerequisites
 * are not all done. The UI (no agentId) is never gated.
 */
export function assertReady(db: Db, task: Pick<Task, 'id'>, actor: Actor): void {
  if (!actor?.agentId) return;
  const unmet = unmetDependencies(db, task.id);
  if (unmet.length === 0) return;
  const list = unmet.map((t) => `#${t.id} '${t.title}' (${t.status})`).join(', ');
  throw new ConflictError(
    `Task #${task.id} is waiting on: ${list}; finish those first or pick a task with isReady: true`,
  );
}

export function tasksInProject(db: Db, projectId: string, statuses?: Status[]): TaskWithCounts[] {
  return queryTasks(
    db,
    and(eq(tasks.projectId, projectId), statuses ? inArray(tasks.status, statuses) : undefined),
  );
}

export function subtasksOf(db: Db, taskId: string): Subtask[] {
  return db
    .select()
    .from(subtasks)
    .where(eq(subtasks.taskId, taskId))
    .orderBy(asc(subtasks.position), asc(subtasks.createdAt))
    .all();
}
