import {
  type AddCriteriaInput,
  type Criterion,
  MAX_CRITERIA_PER_TASK,
  type MoveCriterionInput,
  type Task,
  type UpdateCriterionInput,
} from '@awm/shared';
import { and, asc, eq, max } from 'drizzle-orm';
import { taskCriteria, tasks } from '../db/schema.js';
import { ConflictError, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { beforeIndex, planMove, renumber } from './ordering.js';
import { emitTaskChanged } from './task-events.js';
import { criteriaOf } from './task-queries.js';

export type CriteriaService = ReturnType<typeof createCriteriaService>;

/**
 * Acceptance criteria of a task (CONTRACT "Acceptance criteria"): a checklist of observable conditions for done.
 * Writes bump the task's `updatedAt` and emit `task.changed`; they never change the task status and are allowed on
 * done / in_review / archived tasks. Removal is a hard delete (the activity row keeps the text).
 */
export function createCriteriaService(ctx: ServiceContext, deps: { activity: ActivityService; agents: AgentsService }) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId && !actor.replayed) deps.agents.touch(actor.agentId);
  };

  /** The live task; a deleted one is NotFound with the restore hint (CONTRACT "Soft delete"). */
  const mustGetTask = (id: string): Task => {
    const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!t) throw new NotFoundError('Task', id);
    if (t.deletedAt) throw new NotFoundError('Task', id, DELETED_TASK_HINT);
    return t;
  };

  /** A criterion of a live task (a deleted task reports the task's NotFoundError). */
  const mustGetWithTask = (id: string): { criterion: Criterion; task: Task } => {
    const criterion = db.select().from(taskCriteria).where(eq(taskCriteria.id, id)).get();
    if (!criterion) throw new NotFoundError('Criterion', id);
    return { criterion, task: mustGetTask(criterion.taskId) };
  };

  const bumpTask = (task: Task, ts: string) => {
    db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, task.id)).run();
    emitTaskChanged(ctx, task.projectId, task.id, task.status);
  };

  return {
    /** The task's criteria in checklist order (whether the task is live is up to the caller). */
    listOf: (taskId: string): Criterion[] => criteriaOf(db, taskId),

    /** One criterion of a live task (NotFound when unknown or its task is deleted). */
    get: (id: string): Criterion => mustGetWithTask(id).criterion,

    /** Appends unticked criteria after the last one; over MAX_CRITERIA_PER_TASK -> ConflictError (nothing written). */
    add(taskId: string, input: AddCriteriaInput, actor?: Actor): Criterion[] {
      const created = ctx.mutate(() => {
        const task = mustGetTask(taskId);
        const existing = criteriaOf(db, taskId).length;
        if (existing + input.texts.length > MAX_CRITERIA_PER_TASK) {
          throw new ConflictError(
            `Too many acceptance criteria: max ${MAX_CRITERIA_PER_TASK} per task (the task has ${existing})`,
          );
        }
        const ts = now();
        const maxPos =
          db
            .select({ m: max(taskCriteria.position) })
            .from(taskCriteria)
            .where(eq(taskCriteria.taskId, taskId))
            .get()?.m ?? 0;
        const rows = input.texts.map((text, i) => {
          const row = db
            .insert(taskCriteria)
            .values({ id: newId(), taskId, text, done: false, position: maxPos + i + 1, createdAt: ts, updatedAt: ts })
            .returning()
            .get();
          deps.activity.record({
            projectId: task.projectId,
            taskId,
            agentId: actor?.agentId,
            type: 'criterion.added',
            payload: { criterionId: row.id, text },
          });
          return row;
        });
        bumpTask(task, ts);
        return rows;
      });
      touch(actor);
      return created;
    },

    /** Ticks / unticks a criterion or edits its text; an unchanged value records nothing. */
    update(id: string, input: UpdateCriterionInput, actor?: Actor): Criterion {
      const result = ctx.mutate(() => {
        const { criterion, task } = mustGetWithTask(id);
        const changed: ('text' | 'done')[] = [];
        const before: { text?: string; done?: boolean } = {};
        if (input.text !== undefined && input.text !== criterion.text) {
          changed.push('text');
          before.text = criterion.text;
        }
        if (input.done !== undefined && input.done !== criterion.done) {
          changed.push('done');
          before.done = criterion.done;
        }
        if (changed.length === 0) return criterion;
        const ts = now();
        const row = db
          .update(taskCriteria)
          .set({
            ...(changed.includes('text') ? { text: input.text } : {}),
            ...(changed.includes('done') ? { done: input.done } : {}),
            updatedAt: ts,
          })
          .where(eq(taskCriteria.id, id))
          .returning()
          .get();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: actor?.agentId,
          type: 'criterion.updated',
          payload: { criterionId: id, text: row.text, changed, done: row.done, before },
        });
        bumpTask(task, ts);
        return row;
      });
      touch(actor);
      return result;
    },

    /**
     * Moves the criterion in front of sibling `beforeId` (CONTRACT "Reordering"); null/omitted or stale (unknown, itself,
     * another task) -> end. Renumbers the task's criteria 1..N in one transaction and records
     * `criterion.updated {changed: ['position'], from, to}` (1-based). A no-op move writes and emits nothing.
     */
    move(id: string, input: MoveCriterionInput, actor?: Actor): Criterion {
      const result = ctx.mutate(() => {
        const { criterion, task } = mustGetWithTask(id);
        const rows = db
          .select({ id: taskCriteria.id, position: taskCriteria.position })
          .from(taskCriteria)
          .where(eq(taskCriteria.taskId, task.id))
          .orderBy(asc(taskCriteria.position), asc(taskCriteria.createdAt), asc(taskCriteria.id))
          .all();
        const plan = planMove(rows, id, (rest) => beforeIndex(rest, input.beforeId))!;
        if (plan.to === plan.from) return criterion;
        const ts = now();
        renumber(plan.next, (rowId, position) => {
          db.update(taskCriteria).set({ position }).where(eq(taskCriteria.id, rowId)).run();
        });
        const row = db.update(taskCriteria).set({ updatedAt: ts }).where(eq(taskCriteria.id, id)).returning().get();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: actor?.agentId,
          type: 'criterion.updated',
          payload: { criterionId: id, text: row.text, changed: ['position'], from: plan.from + 1, to: plan.to + 1 },
        });
        bumpTask(task, ts);
        return row;
      });
      touch(actor);
      return result;
    },

    /** Deletes the criterion for good (no trash); records `criterion.removed` with its text. */
    remove(id: string, actor?: Actor): void {
      ctx.mutate(() => {
        const { criterion, task } = mustGetWithTask(id);
        db.delete(taskCriteria)
          .where(and(eq(taskCriteria.id, id), eq(taskCriteria.taskId, task.id)))
          .run();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          agentId: actor?.agentId,
          type: 'criterion.removed',
          payload: { criterionId: id, text: criterion.text, done: criterion.done },
        });
        bumpTask(task, now());
      });
      touch(actor);
    },
  };
}
