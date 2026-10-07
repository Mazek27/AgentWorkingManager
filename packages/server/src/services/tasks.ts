import { eq, max } from 'drizzle-orm';
import type {
  AddNoteInput,
  CreateTaskInput,
  Status,
  Task,
  TaskDetail,
  TaskWithCounts,
  UpdateTaskInput,
} from '@awm/shared';
import { subtasks, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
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
