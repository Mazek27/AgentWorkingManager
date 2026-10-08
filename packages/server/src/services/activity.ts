import { desc, eq, sql } from 'drizzle-orm';
import type { Activity, ActivityType } from '@awm/shared';
import { activity, agents } from '../db/schema.js';
import { newId, now } from '../util.js';
import type { ServiceContext } from './context.js';

export interface RecordActivityInput {
  projectId: string;
  taskId?: string | null;
  subtaskId?: string | null;
  agentId?: string | null;
  type: ActivityType;
  payload: Record<string, unknown>;
}

export type ActivityService = ReturnType<typeof createActivityService>;

// rowid breaks ties between rows written in the same millisecond.
const newestFirst = [desc(activity.createdAt), desc(sql`rowid`)];

export function createActivityService(ctx: ServiceContext) {
  const { db } = ctx;

  return {
    /**
     * Inserts an activity row and queues `activity.added` (unless `emit: false`, used by bulk paths that emit
     * one project-level event instead). Call it inside the caller's `ctx.mutate` so it shares that transaction.
     */
    record(input: RecordActivityInput, opts: { emit?: boolean } = {}): Activity {
      const agentId = input.agentId ?? null;
      const agentName = agentId
        ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? null)
        : null;
      const row = db
        .insert(activity)
        .values({
          id: newId(),
          projectId: input.projectId,
          taskId: input.taskId ?? null,
          subtaskId: input.subtaskId ?? null,
          agentId,
          agentName,
          type: input.type,
          payload: input.payload,
          createdAt: now(),
        })
        .returning()
        .get();
      if (opts.emit === false) return row;
      ctx.emit({
        type: 'activity.added',
        projectId: row.projectId,
        ...(row.taskId ? { taskId: row.taskId } : {}),
      });
      return row;
    },

    listForTask(taskId: string, limit = 50): Activity[] {
      return db
        .select()
        .from(activity)
        .where(eq(activity.taskId, taskId))
        .orderBy(...newestFirst)
        .limit(limit)
        .all();
    },

    listForProject(projectId: string, limit = 50): Activity[] {
      return db
        .select()
        .from(activity)
        .where(eq(activity.projectId, projectId))
        .orderBy(...newestFirst)
        .limit(limit)
        .all();
    },
  };
}
