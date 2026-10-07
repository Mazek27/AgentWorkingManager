import { eq, max } from 'drizzle-orm';
import {
  isAgentStale,
  type AddNoteInput,
  type CreateTaskInput,
  type Status,
  type Task,
  type TaskDetail,
  type TaskWithCounts,
  type UpdateTaskInput,
} from '@awm/shared';
import { subtasks, tasks } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { queryTasks, subtasksOf, tasksInProject } from './task-queries.js';

export const TASK_DETAIL_ACTIVITY_LIMIT = 50;

/** Appends a timestamped paragraph per CONTRACT: `[2026-10-07T20:15:00Z] text`. */
export function appendNote(existing: string | null, text: string): string {
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const entry = `[${stamp}] ${text}`;
  return existing ? `${existing}\n\n${entry}` : entry;
}

type TaskPatch = Partial<Pick<Task, 'title' | 'description' | 'notes' | 'assignedAgentId' | 'position'>>;
const PATCHABLE = ['title', 'description', 'notes', 'assignedAgentId', 'position'] as const;

export type TasksService = ReturnType<typeof createTasksService>;

export function createTasksService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const mustGetTask = (id: string): Task => {
    const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!t) throw new NotFoundError('Task', id);
    return t;
  };

  function get(id: string): TaskDetail | null {
    const [task] = queryTasks(db, eq(tasks.id, id));
    if (!task) return null;
    return {
      ...task,
      subtasks: subtasksOf(db, id),
      activity: deps.activity.listForTask(id, TASK_DETAIL_ACTIVITY_LIMIT),
    };
  }

  const mustGetDetail = (id: string): TaskDetail => {
    const d = get(id);
    if (!d) throw new NotFoundError('Task', id);
    return d;
  };

  /** The task's current assignee when it is another agent that is still live (not stale), else null. */
  const liveOtherHolder = (task: Task, agentId: string, nowMs: number) => {
    if (!task.assignedAgentId || task.assignedAgentId === agentId) return null;
    const holder = deps.agents.get(task.assignedAgentId);
    return holder && !isAgentStale(holder, nowMs) ? holder : null;
  };

  return {
    /** Throws NotFoundError for an unknown project. */
    list(projectId: string, status?: Status): TaskWithCounts[] {
      deps.projects.mustGet(projectId);
      return tasksInProject(db, projectId, status ? [status] : undefined);
    },

    get,

    create(input: CreateTaskInput, actor?: Actor): TaskDetail {
      const actorId = actor?.agentId ?? input.agentId;
      const id = ctx.mutate(() => {
        deps.projects.mustGet(input.projectId);
        if (input.agentId) deps.agents.mustGet(input.agentId);
        const ts = now();
        const maxPos =
          db.select({ m: max(tasks.position) }).from(tasks).where(eq(tasks.projectId, input.projectId)).get()?.m ?? 0;
        const task = db
          .insert(tasks)
          .values({
            id: newId(),
            projectId: input.projectId,
            title: input.title,
            description: input.description ?? null,
            status: input.status ?? 'todo',
            assignedAgentId: input.agentId ?? null,
            notes: null,
            position: maxPos + 1,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get();
        const titles = input.subtasks ?? [];
        const base = { projectId: task.projectId, taskId: task.id, agentId: actorId };
        deps.activity.record({ ...base, type: 'task.created', payload: { title: task.title, subtaskCount: titles.length } });
        titles.forEach((title, i) => {
          const sub = db
            .insert(subtasks)
            .values({ id: newId(), taskId: task.id, title, status: 'todo', notes: null, position: i + 1, createdAt: ts, updatedAt: ts })
            .returning()
            .get();
          deps.activity.record({ ...base, subtaskId: sub.id, type: 'subtask.created', payload: { title } });
        });
        ctx.emit({ type: 'task.changed', projectId: task.projectId, taskId: task.id });
        return task.id;
      });
      if (actorId) deps.agents.touch(actorId);
      return mustGetDetail(id);
    },

    /** Records `task.status_changed` for a status change and `task.updated {changed}` for other fields. */
    update(id: string, input: UpdateTaskInput, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        const cur = mustGetTask(id);
        const patch: TaskPatch = {};
        for (const key of PATCHABLE) {
          const value = input[key];
          if (value !== undefined && value !== cur[key]) Object.assign(patch, { [key]: value });
        }
        if (patch.assignedAgentId) deps.agents.mustGet(patch.assignedAgentId);
        if (actor?.agentId && patch.assignedAgentId !== undefined) {
          // Agents must not take a task from a live other agent this way (CONTRACT "Claiming"); the UI may.
          const holder = liveOtherHolder(cur, actor.agentId, Date.now());
          if (holder) throw new ConflictError(`Task is held by ${holder.name}; use claim_task`);
        }
        const changed = Object.keys(patch);
        const statusChanged = input.status !== undefined && input.status !== cur.status;
        if (changed.length === 0 && !statusChanged) return;

        db.update(tasks)
          .set({ ...patch, ...(statusChanged ? { status: input.status } : {}), updatedAt: now() })
          .where(eq(tasks.id, id))
          .run();
        const base = { projectId: cur.projectId, taskId: id, agentId: actor?.agentId };
        if (statusChanged) {
          deps.activity.record({ ...base, type: 'task.status_changed', payload: { from: cur.status, to: input.status } });
        }
        if (changed.length > 0) deps.activity.record({ ...base, type: 'task.updated', payload: { changed } });
        ctx.emit({ type: 'task.changed', projectId: cur.projectId, taskId: id });
      });
      touch(actor);
      return mustGetDetail(id);
    },

    /**
     * Atomically takes a todo/in_progress task for `agentId` (CONTRACT "Claiming"): allowed when it is
     * unassigned, already yours, or held by a stale agent; sets the assignee and `in_progress`.
     * A repeat claim that changes nothing records no activity and emits no events.
     */
    claim(id: string, agentId: string): TaskDetail {
      ctx.mutate(() => {
        const cur = mustGetTask(id);
        const agent = deps.agents.mustGet(agentId);
        if (agent.projectId !== cur.projectId) throw new ConflictError('Agent belongs to another project');
        if (cur.status === 'done') throw new ConflictError('Task is done');
        if (cur.status === 'blocked') throw new ConflictError('Task is blocked; set it to todo or in_progress first');
        const holder = liveOtherHolder(cur, agentId, Date.now());
        if (holder) throw new ConflictError(`Task is held by ${holder.name} (last seen ${holder.lastSeenAt})`);

        const assigneeChanged = cur.assignedAgentId !== agentId;
        const statusChanged = cur.status !== 'in_progress';
        if (!assigneeChanged && !statusChanged) return;
        db.update(tasks).set({ assignedAgentId: agentId, status: 'in_progress', updatedAt: now() }).where(eq(tasks.id, id)).run();
        const base = { projectId: cur.projectId, taskId: id, agentId };
        if (assigneeChanged) {
          // Reaching here with another assignee means liveOtherHolder found it stale.
          const previousAgentId = cur.assignedAgentId;
          deps.activity.record({ ...base, type: 'task.claimed', payload: { previousAgentId, stale: previousAgentId !== null } });
        }
        if (statusChanged) {
          deps.activity.record({ ...base, type: 'task.status_changed', payload: { from: cur.status, to: 'in_progress' } });
        }
        ctx.emit({ type: 'task.changed', projectId: cur.projectId, taskId: id });
      });
      deps.agents.touch(agentId);
      return mustGetDetail(id);
    },

    /**
     * Gives your task back: unassigns it and moves `in_progress` back to `todo` (`blocked`/`todo` stay).
     * With `note`, appends it to the task notes. Subtasks are left untouched.
     */
    release(id: string, agentId: string, note?: string): { taskId: string; status: Status } {
      const status = ctx.mutate(() => {
        const cur = mustGetTask(id);
        deps.agents.mustGet(agentId);
        if (cur.status === 'done') throw new ConflictError('Task is done');
        if (cur.assignedAgentId !== agentId) throw new ConflictError('Task is not assigned to you');
        const to: Status = cur.status === 'in_progress' ? 'todo' : cur.status;
        db.update(tasks)
          .set({
            assignedAgentId: null,
            status: to,
            ...(note ? { notes: appendNote(cur.notes, note) } : {}),
            updatedAt: now(),
          })
          .where(eq(tasks.id, id))
          .run();
        const base = { projectId: cur.projectId, taskId: id, agentId };
        deps.activity.record({ ...base, type: 'task.released', payload: { statusFrom: cur.status, statusTo: to } });
        if (to !== cur.status) {
          deps.activity.record({ ...base, type: 'task.status_changed', payload: { from: cur.status, to } });
        }
        if (note) deps.activity.record({ ...base, type: 'note.added', payload: { text: note, subtaskId: null } });
        ctx.emit({ type: 'task.changed', projectId: cur.projectId, taskId: id });
        return to;
      });
      deps.agents.touch(agentId);
      return { taskId: id, status };
    },

    /** Subtasks are removed by ON DELETE CASCADE; activity rows are kept. */
    delete(id: string, actor?: Actor): void {
      ctx.mutate(() => {
        const cur = mustGetTask(id);
        db.delete(tasks).where(eq(tasks.id, id)).run();
        deps.activity.record({
          projectId: cur.projectId,
          taskId: id,
          agentId: actor?.agentId,
          type: 'task.deleted',
          payload: { title: cur.title },
        });
        ctx.emit({ type: 'task.changed', projectId: cur.projectId, taskId: id });
      });
      touch(actor);
    },

    /** Appends to task.notes, or to the subtask's notes when `subtaskId` is given (must belong to the task). */
    addNote(id: string, input: AddNoteInput, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        const task = mustGetTask(id);
        const ts = now();
        if (input.subtaskId) {
          const sub = db.select().from(subtasks).where(eq(subtasks.id, input.subtaskId)).get();
          if (!sub || sub.taskId !== id) throw new NotFoundError('Subtask', input.subtaskId);
          db.update(subtasks)
            .set({ notes: appendNote(sub.notes, input.text), updatedAt: ts })
            .where(eq(subtasks.id, sub.id))
            .run();
          db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, id)).run();
          ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: id, subtaskId: sub.id });
        } else {
          db.update(tasks).set({ notes: appendNote(task.notes, input.text), updatedAt: ts }).where(eq(tasks.id, id)).run();
        }
        deps.activity.record({
          projectId: task.projectId,
          taskId: id,
          subtaskId: input.subtaskId ?? null,
          agentId: actor?.agentId,
          type: 'note.added',
          payload: { text: input.text, subtaskId: input.subtaskId ?? null },
        });
        ctx.emit({ type: 'task.changed', projectId: task.projectId, taskId: id });
      });
      touch(actor);
      return mustGetDetail(id);
    },
  };
}
