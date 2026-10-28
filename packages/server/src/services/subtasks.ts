import type {
  AddSubtasksInput,
  Effort,
  MoveSubtaskInput,
  Subtask,
  SyncSubtasksInput,
  Task,
  TaskDetail,
  UpdateSubtaskInput,
} from '@awm/shared';
import { subtaskSpecOf } from '@awm/shared';
import { and, asc, eq, max } from 'drizzle-orm';
import { activity, subtasks, tasks } from '../db/schema.js';
import { ConflictError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import { evaluateTaskBudget } from './budget.js';
import type { Actor, ServiceContext } from './context.js';
import { diffLinks, isEmptyLinks, normalizeLinks, rootPathOf } from './links.js';
import { type NoteVersionsService, undoData } from './note-versions.js';
import { beforeIndex, planMove, renumber } from './ordering.js';
import { isStaleReplay, subtaskStamp } from './replay.js';
import { emitTaskChanged } from './task-events.js';
import { assertReady, subtasksOf } from './task-queries.js';
import type { TasksService } from './tasks.js';

type SubtaskPatch = Partial<Pick<Subtask, 'title' | 'notes' | 'position' | 'estimate' | 'model'>>;
const PATCHABLE = ['title', 'notes', 'position', 'estimate', 'model'] as const;

export type SubtasksService = ReturnType<typeof createSubtasksService>;

export function createSubtasksService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; tasks: TasksService; noteVersions: NoteVersionsService },
) {
  const { db } = ctx;

  // A replayed hook write (actor.replayed) must not make its agent look live.
  const touch = (actor: Actor) => {
    if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
  };

  /** The subtask row, deleted ones included (callers check `deletedAt`). */
  const get = (id: string): Subtask | null => db.select().from(subtasks).where(eq(subtasks.id, id)).get() ?? null;

  /**
   * When the subtask's status last changed: its newest `subtask.status_changed` row (a replayed one is dated by its
   * original time), else its `createdAt`. The replay status guard compares against this, not `updatedAt`, so a live
   * write to another field (a note, links) does not drop a queued status (CONTRACT "Original timestamp").
   */
  const lastStatusChangeAt = (sub: Subtask): string => {
    const row = db
      .select({ m: max(activity.createdAt) })
      .from(activity)
      .where(
        and(
          eq(activity.taskId, sub.taskId),
          eq(activity.subtaskId, sub.id),
          eq(activity.type, 'subtask.status_changed'),
        ),
      )
      .get();
    return row?.m && Date.parse(row.m) > Date.parse(sub.createdAt) ? row.m : sub.createdAt;
  };

  /** A replayed status (original time `at`) older than the subtask's last status change; false for a live write. */
  const isStaleStatus = (sub: Subtask, at: string | undefined): boolean =>
    at !== undefined && isStaleReplay(lastStatusChangeAt(sub), at);

  /** A replayed `subtask.status_changed` row is dated by its original time and carries `recordedAt` (like links). */
  const statusRowDate = (at: string | undefined, ts: string) =>
    at !== undefined ? { createdAt: at, recordedAt: ts } : { createdAt: undefined, recordedAt: undefined };

  /** The live task; a deleted one is NotFound with the restore hint (CONTRACT "Soft delete"). */
  const mustGetTask = (id: string): Task => {
    const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!t) throw new NotFoundError('Task', id);
    if (t.deletedAt) throw new NotFoundError('Task', id, DELETED_TASK_HINT);
    return t;
  };

  /** A live subtask of a live task (a deleted parent reports the task's NotFoundError). */
  const mustGetWithTask = (id: string): { sub: Subtask; task: Task } => {
    const sub = get(id);
    if (!sub) throw new NotFoundError('Subtask', id);
    const task = mustGetTask(sub.taskId);
    if (sub.deletedAt) throw new NotFoundError('Subtask', id, DELETED_SUBTASK_HINT);
    return { sub, task };
  };

  /**
   * CONTRACT status rule: a subtask status change on a `todo` parent promotes it to `in_progress`.
   * An agent actor on a not-ready task gets ConflictError, rolling back the caller's transaction.
   * Must run inside `ctx.mutate`. Returns true when the task was promoted.
   */
  const promoteParent = (task: Task, actor: Actor, ts: string): boolean => {
    if (task.status !== 'todo') return false;
    assertReady(db, task, actor);
    db.update(tasks).set({ status: 'in_progress', updatedAt: ts }).where(eq(tasks.id, task.id)).run();
    deps.activity.record({
      projectId: task.projectId,
      taskId: task.id,
      agentId: actor?.agentId,
      type: 'task.status_changed',
      payload: { from: 'todo', to: 'in_progress' },
    });
    emitTaskChanged(ctx, task.projectId, task.id, 'in_progress', 'todo');
    return true;
  };

  return {
    get,

    /** Appends after the current last subtask; returns the created rows. */
    add(taskId: string, input: AddSubtasksInput, actor?: Actor): Subtask[] {
      const created = ctx.mutate(() => {
        const task = mustGetTask(taskId);
        const ts = now();
        const maxPos =
          db
            .select({ m: max(subtasks.position) })
            .from(subtasks)
            .where(eq(subtasks.taskId, taskId))
            .get()?.m ?? 0;
        return input.titles.map(subtaskSpecOf).map(({ title, estimate, model }, i) => {
          const sub = db
            .insert(subtasks)
            .values({
              id: newId(),
              taskId,
              title,
              status: 'todo',
              notes: null,
              position: maxPos + i + 1,
              createdAt: ts,
              updatedAt: ts,
              estimate,
              model,
            })
            .returning()
            .get();
          deps.activity.record({
            projectId: task.projectId,
            taskId,
            subtaskId: sub.id,
            agentId: actor?.agentId,
            type: 'subtask.created',
            payload: {
              title,
              status: sub.status,
              ...(estimate !== null ? { estimate } : {}),
              ...(model !== null ? { model } : {}),
            },
          });
          ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId, subtaskId: sub.id });
          return sub;
        });
      });
      touch(actor);
      return created;
    },

    /**
     * A status change promotes a `todo` parent task to `in_progress` (CONTRACT status rules).
     * `files` / `commits` REPLACE the subtask's links (`links.changed`; bumps the task, never promotes it).
     * `effort` REPLACES the measured effort, stamped with `measuredAt` = now and the actor's agent (null clears; CONTRACT
     * "Subtask effort"): its own `subtask.updated {changed: ['effort'], effort}` row; never a status change or promotion.
     * A new measurement evaluates the task's budget (`evaluateTaskBudget`, CONTRACT "Budgets").
     * `opts.at` (ISO; a replayed hook write, CONTRACT "Original timestamp (hook outbox)"): a status change is skipped
     * (nothing recorded) when the subtask's status changed after that time (other writes do not count); the other
     * fields still apply; an applied status row is dated `at`; `updatedAt` becomes `at` (never earlier than before).
     */
    update(id: string, input: UpdateSubtaskInput, actor?: Actor, opts: { at?: string } = {}): Subtask {
      const result = ctx.mutate(() => {
        const { sub, task } = mustGetWithTask(id);
        const patch: SubtaskPatch = {};
        for (const key of PATCHABLE) {
          const value = input[key];
          if (value !== undefined && value !== sub[key]) Object.assign(patch, { [key]: value });
        }
        const changed = Object.keys(patch);
        // A replayed status older than the subtask's last status change would roll back newer live state.
        const statusChanged = input.status !== undefined && input.status !== sub.status && !isStaleStatus(sub, opts.at);
        const prevLinks = { files: sub.files, commits: sub.commits };
        let nextLinks = prevLinks;
        if (input.files !== undefined || input.commits !== undefined) {
          const replaced = normalizeLinks(
            { files: input.files, commits: input.commits },
            rootPathOf(db, task.projectId),
          );
          nextLinks = { files: replaced.files ?? sub.files, commits: replaced.commits ?? sub.commits };
        }
        const linkDiff = diffLinks(prevLinks, nextLinks);
        const linksChanged = !isEmptyLinks(linkDiff.added) || !isEmptyLinks(linkDiff.removed);
        // A measurement always replaces (a new measuredAt); clearing an unmeasured subtask is a no-op.
        const effortChanged = input.effort !== undefined && (input.effort !== null || sub.effort !== null);
        if (changed.length === 0 && !statusChanged && !linksChanged && !effortChanged) return sub;
        // Notes history: keep the text being replaced or cleared (no-op when it was empty).
        const notesVersionId =
          patch.notes !== undefined
            ? deps.noteVersions.snapshot({ taskId: task.id, subtaskId: id }, sub.notes, actor)
            : null;

        const ts = now();
        const effort: Effort | null = input.effort
          ? { ...input.effort, measuredAt: ts, agentId: actor?.agentId ?? null }
          : null;
        const updated = db
          .update(subtasks)
          .set({
            ...patch,
            ...(statusChanged ? { status: input.status } : {}),
            ...(linksChanged ? nextLinks : {}),
            ...(effortChanged ? { effort } : {}),
            updatedAt: subtaskStamp(sub.updatedAt, opts.at, ts),
          })
          .where(eq(subtasks.id, id))
          .returning()
          .get();
        const base = { projectId: task.projectId, taskId: task.id, subtaskId: id, agentId: actor?.agentId };
        if (statusChanged) {
          const { createdAt, recordedAt } = statusRowDate(opts.at, ts);
          deps.activity.record({
            ...base,
            type: 'subtask.status_changed',
            payload: { from: sub.status, to: input.status, ...(recordedAt ? { recordedAt } : {}) },
            createdAt,
          });
        }
        if (linksChanged) {
          deps.activity.record({
            ...base,
            type: 'links.changed',
            payload: { subtaskId: id, ...linkDiff, before: prevLinks },
          });
          db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, task.id)).run();
          emitTaskChanged(ctx, task.projectId, task.id);
        }
        if (changed.length > 0) {
          // Time travel undoes the row with the replaced values (`undoData`).
          deps.activity.record({
            ...base,
            type: 'subtask.updated',
            payload: { changed, ...undoData(sub, changed, notesVersionId) },
          });
        }
        // Measurement metadata: not tracked by time travel, so no undo data (CONTRACT "Time travel").
        if (effortChanged)
          deps.activity.record({ ...base, type: 'subtask.updated', payload: { changed: ['effort'], effort } });
        // Budget warnings (CONTRACT "Budgets"): only notes + activity, never a pause, question or status change.
        if (effortChanged && effort)
          evaluateTaskBudget(db, { activity: deps.activity, tasks: deps.tasks }, task.id, actor);
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });

        if (statusChanged) promoteParent(task, actor, ts);
        return updated;
      });
      touch(actor);
      return result;
    },

    /**
     * Moves the subtask in front of sibling `beforeId` (CONTRACT "Reordering"); null/omitted or stale (unknown, itself,
     * another task) -> end. Renumbers the task's subtasks 1..N in one IMMEDIATE transaction and records
     * `subtask.updated {changed: ['position'], from, to}` (1-based). Never changes a status or promotes the parent.
     */
    move(id: string, input: MoveSubtaskInput, actor?: Actor): Subtask {
      const result = ctx.mutate(() => {
        const { sub, task } = mustGetWithTask(id);
        const rows = db
          .select({ id: subtasks.id, position: subtasks.position })
          .from(subtasks)
          .where(eq(subtasks.taskId, task.id))
          .orderBy(asc(subtasks.position), asc(subtasks.createdAt), asc(subtasks.id))
          .all();
        const plan = planMove(rows, id, (rest) => beforeIndex(rest, input.beforeId))!;
        if (plan.to === plan.from) return sub;
        // Old positions of every renumbered row (siblings included): time travel undoes the move with them.
        const positions = renumber(plan.next, (rowId, position) => {
          db.update(subtasks).set({ position }).where(eq(subtasks.id, rowId)).run();
        });
        db.update(subtasks).set({ updatedAt: now() }).where(eq(subtasks.id, id)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          subtaskId: id,
          agentId: actor?.agentId,
          type: 'subtask.updated',
          payload: { changed: ['position'], from: plan.from + 1, to: plan.to + 1, positions },
        });
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });
        return get(id)!;
      });
      touch(actor);
      return result;
    },

    /**
     * Moves the subtask to the trash (CONTRACT "Soft delete"): sets `deletedAt`, bumps the task's `updatedAt`,
     * records `subtask.deleted {title}`. Never a status change (no parent promotion).
     */
    delete(id: string, actor?: Actor): void {
      ctx.mutate(() => {
        const { sub, task } = mustGetWithTask(id);
        const ts = now();
        db.update(subtasks).set({ deletedAt: ts }).where(eq(subtasks.id, id)).run();
        db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, task.id)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          subtaskId: id,
          agentId: actor?.agentId,
          type: 'subtask.deleted',
          payload: { title: sub.title },
        });
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });
        emitTaskChanged(ctx, task.projectId, task.id);
      });
      touch(actor);
    },

    /**
     * Brings a deleted subtask back (same position, status and notes). Missing / purged -> NotFoundError; parent
     * task deleted -> ConflictError (restore the task first); not deleted -> ConflictError. Records
     * `subtask.restored {title}`; never promotes the parent.
     */
    restore(id: string, actor?: Actor): Subtask {
      const result = ctx.mutate(() => {
        const sub = get(id);
        if (!sub) throw new NotFoundError('Subtask', id);
        const task = db.select().from(tasks).where(eq(tasks.id, sub.taskId)).get();
        if (!task) throw new NotFoundError('Task', sub.taskId);
        if (task.deletedAt) throw new ConflictError('Parent task is deleted; restore the task first');
        if (!sub.deletedAt) throw new ConflictError('Subtask is not deleted');
        const ts = now();
        db.update(subtasks).set({ deletedAt: null }).where(eq(subtasks.id, id)).run();
        db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, task.id)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          subtaskId: id,
          agentId: actor?.agentId,
          type: 'subtask.restored',
          payload: { title: sub.title },
        });
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });
        emitTaskChanged(ctx, task.projectId, task.id);
        return get(id)!;
      });
      touch(actor);
      return result;
    },

    /**
     * Mirrors a todo list onto the task's subtasks in one transaction (CONTRACT "Subtask sync"):
     * items match existing subtasks by trimmed, case-sensitive title in order (each subtask matches at most once);
     * matched rows get their status updated, unmatched items are appended in item order, and unmatched
     * subtasks are moved to the trash only with `prune`. Only live subtasks are matched (a trashed one is never
     * resurrected; a matching item creates a new row). A no-op sync writes nothing and emits nothing.
     * `opts.at` (a replayed hook write): per matched subtask, a status change is skipped when that subtask's status
     * changed after `at` (a `model` change when the subtask changed at all after `at`); status rows are dated `at`; written and created rows get `updatedAt` = `at` (never earlier than before) instead of now.
     */
    sync(taskId: string, input: SyncSubtasksInput, actor?: Actor, opts: { at?: string } = {}): TaskDetail {
      ctx.mutate(() => {
        const task = mustGetTask(taskId);
        const base = { projectId: task.projectId, taskId, agentId: actor?.agentId };
        const emitSub = (subtaskId: string) =>
          ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId, subtaskId });
        const ts = now();
        const existing = subtasksOf(db, taskId);
        const unmatched = new Set(existing);
        const toCreate: SyncSubtasksInput['items'] = [];
        let changedRows = 0;
        let statusChanged = false;

        for (const item of input.items) {
          const title = item.title.trim();
          if (!title) continue;
          const match = existing.find((sub) => unmatched.has(sub) && sub.title.trim() === title);
          if (!match) {
            toCreate.push({ title, status: item.status, model: item.model });
            continue;
          }
          unmatched.delete(match);
          // A model given for a matched step is applied (never cleared by omission).
          if (item.model !== undefined && item.model !== match.model && !isStaleReplay(match.updatedAt, opts.at)) {
            db.update(subtasks)
              .set({ model: item.model, updatedAt: subtaskStamp(match.updatedAt, opts.at, ts) })
              .where(eq(subtasks.id, match.id))
              .run();
            deps.activity.record({
              ...base,
              subtaskId: match.id,
              type: 'subtask.updated',
              payload: { changed: ['model'], ...undoData(match, ['model'], null) },
            });
            emitSub(match.id);
            changedRows++;
          }
          // Same status, or a replayed status older than the subtask's last status change: nothing to write.
          if (match.status === item.status || isStaleStatus(match, opts.at)) continue;
          db.update(subtasks)
            .set({ status: item.status, updatedAt: subtaskStamp(match.updatedAt, opts.at, ts) })
            .where(eq(subtasks.id, match.id))
            .run();
          const { createdAt, recordedAt } = statusRowDate(opts.at, ts);
          deps.activity.record({
            ...base,
            subtaskId: match.id,
            type: 'subtask.status_changed',
            payload: { from: match.status, to: item.status, ...(recordedAt ? { recordedAt } : {}) },
            createdAt,
          });
          emitSub(match.id);
          changedRows++;
          statusChanged = true;
        }

        // Trashed subtasks keep their slot: new rows go after every row, deleted ones included.
        const maxPos =
          db
            .select({ m: max(subtasks.position) })
            .from(subtasks)
            .where(eq(subtasks.taskId, taskId))
            .get()?.m ?? 0;
        // A replayed sync dates the rows it creates by its original time (a later replayed status for them applies).
        const created = opts.at ?? ts;
        toCreate.forEach(({ title, status, model }, i) => {
          const sub = db
            .insert(subtasks)
            .values({
              id: newId(),
              taskId,
              title,
              status,
              notes: null,
              position: maxPos + i + 1,
              createdAt: created,
              updatedAt: created,
              model: model ?? null,
            })
            .returning()
            .get();
          deps.activity.record({
            ...base,
            subtaskId: sub.id,
            type: 'subtask.created',
            payload: { title, status: sub.status, ...(model ? { model } : {}) },
          });
          emitSub(sub.id);
          changedRows++;
          // Creating a subtask directly in a non-todo state counts as a status change for the parent rule.
          if (status !== 'todo') statusChanged = true;
        });

        if (input.prune) {
          for (const sub of unmatched) {
            db.update(subtasks).set({ deletedAt: ts }).where(eq(subtasks.id, sub.id)).run();
            deps.activity.record({
              ...base,
              subtaskId: sub.id,
              type: 'subtask.deleted',
              payload: { title: sub.title },
            });
            emitSub(sub.id);
            changedRows++;
          }
        }

        if (statusChanged) promoteParent(task, actor, ts);
        if (changedRows > 0) emitTaskChanged(ctx, task.projectId, taskId);
      });
      touch(actor);
      return deps.tasks.mustGet(taskId);
    },
  };
}
