import { desc, eq, sql } from 'drizzle-orm';
import { ACTIVITY_HINT_TEXT_MAX, HINTED_ACTIVITY_TYPES, StatusSchema } from '@awm/shared';
import type { Activity, ActivityHint, ActivityType, HintedActivityType } from '@awm/shared';
import { activity, agents, subtasks, tasks } from '../db/schema.js';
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

export interface RecordActivityOptions {
  /** false: insert only, no `activity.added` (bulk paths emit one project-level event instead). */
  emit?: boolean;
  /** `agent.registered`: whether this registration created the agent (copied into the event hint). */
  isNew?: boolean;
}

const isHinted = (type: ActivityType): type is HintedActivityType =>
  (HINTED_ACTIVITY_TYPES as readonly ActivityType[]).includes(type);

const clip = (text: string, max = ACTIVITY_HINT_TEXT_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export type ActivityService = ReturnType<typeof createActivityService>;

/** Called by `record` right after the insert, inside the caller's transaction (e.g. the webhook outbox). */
export type ActivityRecordedHook = (row: Activity) => void;

// rowid breaks ties between rows written in the same millisecond.
const newestFirst = [desc(activity.createdAt), desc(sql`rowid`)];

export function createActivityService(ctx: ServiceContext) {
  const { db } = ctx;
  const hooks: ActivityRecordedHook[] = [];

  /** The `activity` hint of an `activity.added` event (HINTED_ACTIVITY_TYPES only; 1-2 indexed selects). */
  function hintFor(row: Activity, opts: RecordActivityOptions): ActivityHint | undefined {
    if (!isHinted(row.type)) return undefined;
    const hint: ActivityHint = { id: row.id, type: row.type, agentName: row.agentName };
    const from = StatusSchema.safeParse(row.payload.from);
    const to = StatusSchema.safeParse(row.payload.to);
    if (from.success) hint.from = from.data;
    if (to.success) hint.status = to.data;
    if (row.taskId) {
      const title = db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, row.taskId)).get()?.title;
      if (title !== undefined) hint.title = clip(title);
    }
    if (row.subtaskId) {
      const title = db.select({ title: subtasks.title }).from(subtasks).where(eq(subtasks.id, row.subtaskId)).get()?.title;
      if (title !== undefined) hint.subtaskTitle = clip(title);
    }
    if (row.type === 'question.asked' && typeof row.payload.question === 'string') hint.question = clip(row.payload.question);
    if (row.type === 'agent.registered' && opts.isNew !== undefined) hint.isNew = opts.isNew;
    return hint;
  }

  return {
    /**
     * Registers a hook run by every `record` after the insert, in the same transaction. A hook that must never
     * fail the caller's write has to guard itself (the webhook outbox uses a savepoint + try/catch).
     */
    onRecorded(hook: ActivityRecordedHook): void {
      hooks.push(hook);
    },

    /**
     * Inserts an activity row and queues `activity.added` (unless `emit: false`, used by bulk paths that emit
     * one project-level event instead). The event carries `subtaskId` when the row has one and, for
     * HINTED_ACTIVITY_TYPES, an `activity` hint. Call it inside the caller's `ctx.mutate` so it shares that transaction.
     */
    record(input: RecordActivityInput, opts: RecordActivityOptions = {}): Activity {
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
      for (const hook of hooks) hook(row);
      if (opts.emit === false) return row;
      const hint = hintFor(row, opts);
      ctx.emit({
        type: 'activity.added',
        projectId: row.projectId,
        ...(row.taskId ? { taskId: row.taskId } : {}),
        ...(row.subtaskId ? { subtaskId: row.subtaskId } : {}),
        ...(hint ? { activity: hint } : {}),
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
