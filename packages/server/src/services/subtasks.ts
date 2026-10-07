import { eq, max } from 'drizzle-orm';
import type { AddSubtasksInput, Subtask, Task, UpdateSubtaskInput } from '@awm/shared';
import { subtasks, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';

type SubtaskPatch = Partial<Pick<Subtask, 'title' | 'notes' | 'position'>>;
const PATCHABLE = ['title', 'notes', 'position'] as const;

export type SubtasksService = ReturnType<typeof createSubtasksService>;

export function createSubtasksService(ctx: ServiceContext, deps: { activity: ActivityService; agents: AgentsService }) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const get = (id: string): Subtask | null => db.select().from(subtasks).where(eq(subtasks.id, id)).get() ?? null;

  const mustGetTask = (id: string): Task => {
    const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!t) throw new NotFoundError('Task', id);
    return t;
  };

  const mustGetWithTask = (id: string): { sub: Subtask; task: Task } => {
    const sub = get(id);
    if (!sub) throw new NotFoundError('Subtask', id);
    return { sub, task: mustGetTask(sub.taskId) };
  };

  return {
    get,

    /** Appends after the current last subtask; returns the created rows. */
    add(taskId: string, input: AddSubtasksInput, actor?: Actor): Subtask[] {
      const created = ctx.mutate(() => {
        const task = mustGetTask(taskId);
        const ts = now();
        const maxPos = db.select({ m: max(subtasks.position) }).from(subtasks).where(eq(subtasks.taskId, taskId)).get()?.m ?? 0;
        return input.titles.map((title, i) => {
          const sub = db
            .insert(subtasks)
            .values({ id: newId(), taskId, title, status: 'todo', notes: null, position: maxPos + i + 1, createdAt: ts, updatedAt: ts })
            .returning()
            .get();
          deps.activity.record({
            projectId: task.projectId,
            taskId,
            subtaskId: sub.id,
            agentId: actor?.agentId,
            type: 'subtask.created',
            payload: { title },
          });
          ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId, subtaskId: sub.id });
          return sub;
        });
      });
      touch(actor);
      return created;
    },

    /** A status change promotes a `todo` parent task to `in_progress` (CONTRACT status rules). */
    update(id: string, input: UpdateSubtaskInput, actor?: Actor): Subtask {
      const result = ctx.mutate(() => {
        const { sub, task } = mustGetWithTask(id);
        const patch: SubtaskPatch = {};
        for (const key of PATCHABLE) {
          const value = input[key];
          if (value !== undefined && value !== sub[key]) Object.assign(patch, { [key]: value });
        }
        const changed = Object.keys(patch);
        const statusChanged = input.status !== undefined && input.status !== sub.status;
        if (changed.length === 0 && !statusChanged) return sub;

        const ts = now();
        const updated = db
          .update(subtasks)
          .set({ ...patch, ...(statusChanged ? { status: input.status } : {}), updatedAt: ts })
          .where(eq(subtasks.id, id))
          .returning()
          .get();
        const base = { projectId: task.projectId, taskId: task.id, subtaskId: id, agentId: actor?.agentId };
        if (statusChanged) {
          deps.activity.record({ ...base, type: 'subtask.status_changed', payload: { from: sub.status, to: input.status } });
        }
        if (changed.length > 0) deps.activity.record({ ...base, type: 'subtask.updated', payload: { changed } });
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });

        if (statusChanged && task.status === 'todo') {
          db.update(tasks).set({ status: 'in_progress', updatedAt: ts }).where(eq(tasks.id, task.id)).run();
          deps.activity.record({
            projectId: task.projectId,
            taskId: task.id,
            agentId: actor?.agentId,
            type: 'task.status_changed',
            payload: { from: 'todo', to: 'in_progress' },
          });
          ctx.emit({ type: 'task.changed', projectId: task.projectId, taskId: task.id });
        }
        return updated;
      });
      touch(actor);
      return result;
    },

    delete(id: string, actor?: Actor): void {
      ctx.mutate(() => {
        const { sub, task } = mustGetWithTask(id);
        db.delete(subtasks).where(eq(subtasks.id, id)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId: task.id,
          subtaskId: id,
          agentId: actor?.agentId,
          type: 'subtask.deleted',
          payload: { title: sub.title },
        });
        ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: task.id, subtaskId: id });
      });
      touch(actor);
    },
  };
}
