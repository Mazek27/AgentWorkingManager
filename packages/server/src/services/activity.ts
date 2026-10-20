import type { Activity, ActivityHint, ActivityType, HintedActivityType } from '@awm/shared';
import { ACTIVITY_HINT_TEXT_MAX, COMMENT_EXCERPT_MAX, HINTED_ACTIVITY_TYPES, StatusSchema } from '@awm/shared';
import { and, desc, eq, lt, or, type SQL, sql } from 'drizzle-orm';
import { activity, agents, projects, subtasks, tasks } from '../db/schema.js';
import { InvalidInputError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ServiceContext } from './context.js';
import { humanUserColumns } from './request-user.js';

export interface RecordActivityInput {
  projectId: string;
  taskId?: string | null;
  subtaskId?: string | null;
  agentId?: string | null;
  type: ActivityType;
  payload: Record<string, unknown>;
  /** ISO time of the row; default now (a replayed hook write passes its original time, see http/original-time.ts). */
  createdAt?: string;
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

/**
 * `payload` without the time-travel undo data (CONTRACT "Time travel": `before` = replaced values, `positions` = old
 * positions of a move, `notesVersionId` = the note version holding replaced notes). MCP results and webhook envelopes
 * never carry it: agents and receivers do not need it, and it can be long.
 */
export function withoutUndoData(payload: Record<string, unknown>): Record<string, unknown> {
  if (!('before' in payload) && !('positions' in payload) && !('notesVersionId' in payload)) return payload;
  const { before: _before, positions: _positions, notesVersionId: _notesVersionId, ...rest } = payload;
  return rest;
}

export type ActivityService = ReturnType<typeof createActivityService>;

/**
 * Called by `record` right after the insert, inside the caller's transaction (e.g. the webhook outbox, auto-watch,
 * the notification router), in registration order. `opts` are the options of that `record` call (`isNew`).
 */
export type ActivityRecordedHook = (row: Activity, opts: RecordActivityOptions) => void;

// rowid breaks ties between rows written in the same millisecond.
const rowid = sql<number>`${activity}.rowid`;
const newestFirst = [desc(activity.createdAt), desc(rowid)];

export function createActivityService(ctx: ServiceContext) {
  const { db } = ctx;
  const hooks: ActivityRecordedHook[] = [];

  /**
   * Keyset for the `before` cursor (CONTRACT "Pagination"): rows strictly older than activity `before` in newestFirst
   * order. InvalidInputError (400) when `before` is not an activity row within `scope`.
   */
  function olderThan(scope: SQL, before: string): SQL {
    const ref = db
      .select({ createdAt: activity.createdAt, rowid: rowid })
      .from(activity)
      .where(and(scope, eq(activity.id, before)))
      .get();
    if (!ref) throw new InvalidInputError(`Unknown activity id for before: ${before}`);
    return or(lt(activity.createdAt, ref.createdAt), and(eq(activity.createdAt, ref.createdAt), lt(rowid, ref.rowid)))!;
  }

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
      const title = db
        .select({ title: subtasks.title })
        .from(subtasks)
        .where(eq(subtasks.id, row.subtaskId))
        .get()?.title;
      if (title !== undefined) hint.subtaskTitle = clip(title);
    }
    if (row.type === 'question.asked' && typeof row.payload.question === 'string')
      hint.question = clip(row.payload.question);
    if (row.type === 'agent.registered' && opts.isNew !== undefined) hint.isNew = opts.isNew;
    if (row.type === 'comment.mentioned') {
      if (typeof row.payload.excerpt === 'string') hint.comment = clip(row.payload.excerpt, COMMENT_EXCERPT_MAX);
      const mentions = Array.isArray(row.payload.mentions)
        ? (row.payload.mentions as { kind?: unknown; id?: unknown }[])
        : [];
      hint.mentionedUserIds = mentions
        .filter((m) => m?.kind === 'user' && typeof m.id === 'string')
        .map((m) => m.id as string);
    }
    return hint;
  }

  return {
    /**
     * Records one system row (no task, agent or user) of `type` in every project, in one transaction with `emit: false`
     * per row, then one `activity.added {projectId}` per project after the commit. Returns the number of projects.
     */
    recordInAllProjects(type: ActivityType, payload: Record<string, unknown>): number {
      return ctx.mutate(() => {
        const ids = db.select({ id: projects.id }).from(projects).all();
        for (const { id } of ids) this.record({ projectId: id, type, payload }, { emit: false });
        for (const { id } of ids) ctx.emit({ type: 'activity.added', projectId: id });
        return ids.length;
      });
    },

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
          ...humanUserColumns(agentId),
          type: input.type,
          payload: input.payload,
          createdAt: input.createdAt ?? now(),
        })
        .returning()
        .get();
      for (const hook of hooks) hook(row, opts);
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

    /** The task's activity (its subtasks' rows carry the taskId too), newest first; `before`: only older rows (olderThan). */
    listForTask(taskId: string, limit = 50, before?: string): Activity[] {
      const scope = eq(activity.taskId, taskId);
      return db
        .select()
        .from(activity)
        .where(and(scope, before === undefined ? undefined : olderThan(scope, before)))
        .orderBy(...newestFirst)
        .limit(limit)
        .all();
    },

    /** The project's activity, newest first; `before`: only older rows (olderThan). */
    listForProject(projectId: string, limit = 50, before?: string): Activity[] {
      const scope = eq(activity.projectId, projectId);
      return db
        .select()
        .from(activity)
        .where(and(scope, before === undefined ? undefined : olderThan(scope, before)))
        .orderBy(...newestFirst)
        .limit(limit)
        .all();
    },
  };
}
