import { NOT_ORPHANABLE_STATUSES } from '@awm/shared';
import { and, asc, count, eq, isNotNull, isNull, notInArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { agents, tasks } from '../db/schema.js';

export interface OrphanedTask {
  taskId: string;
  title: string;
  agentName: string;
  staleSince: string;
}

/**
 * Live (not archived, not deleted) tasks of the project held by a stale agent, longest stale first: `total` counts
 * all, `items` holds at most `limit`. A done task or one in review is never orphaned (CONTRACT "Review gate").
 * Shared by the project digest and the board review.
 */
export function orphanedTasks(db: Db, projectId: string, limit: number): { total: number; items: OrphanedTask[] } {
  const stale = and(
    eq(tasks.projectId, projectId),
    isNull(tasks.deletedAt),
    isNull(tasks.archivedAt),
    notInArray(tasks.status, [...NOT_ORPHANABLE_STATUSES]),
    isNotNull(agents.staleAt),
  );
  return {
    total:
      db.select({ n: count() }).from(tasks).innerJoin(agents, eq(agents.id, tasks.assignedAgentId)).where(stale).get()
        ?.n ?? 0,
    items: db
      .select({ taskId: tasks.id, title: tasks.title, agentName: agents.name, staleSince: agents.staleAt })
      .from(tasks)
      .innerJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(stale)
      .orderBy(asc(agents.staleAt), asc(tasks.id))
      .limit(limit)
      .all()
      .map((o) => ({ ...o, staleSince: o.staleSince! })),
  };
}
