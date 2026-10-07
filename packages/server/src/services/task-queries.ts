import { and, asc, count, eq, inArray, type SQL } from 'drizzle-orm';
import type { Status, Subtask, TaskWithCounts } from '@awm/shared';
import type { Db } from '../db/index.js';
import { agents, subtasks, tasks } from '../db/schema.js';
import { emptyCounts, type StatusCounts } from '../util.js';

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

/** Tasks (with subtask counts and assigned agent) matching `where`, ordered by position, createdAt. */
export function queryTasks(db: Db, where: SQL | undefined): TaskWithCounts[] {
  const rows = db
    .select({ task: tasks, agent: agents })
    .from(tasks)
    .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
    .where(where)
    .orderBy(asc(tasks.position), asc(tasks.createdAt))
    .all();
  if (rows.length === 0) return [];
  const counts = subtaskCounts(db, where ?? inArray(tasks.id, rows.map((r) => r.task.id)));
  return rows.map(({ task, agent }) => ({
    ...task,
    subtaskCounts: counts.get(task.id) ?? emptyCounts(),
    assignedAgent: agent,
  }));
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
