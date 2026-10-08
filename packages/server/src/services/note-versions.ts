import { and, desc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { NOTE_VERSIONS_PER_TARGET, type NoteVersion } from '@awm/shared';
import { agents, noteVersions, subtasks, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { Actor, ServiceContext } from './context.js';

/** Whose notes a version belongs to: the task's own (`subtaskId` omitted) or one of its subtasks. */
export interface NoteTarget {
  taskId: string;
  subtaskId?: string;
}

export type NoteVersionsService = ReturnType<typeof createNoteVersionsService>;

// rowid breaks ties between versions written in the same millisecond.
const newestFirst = [desc(noteVersions.createdAt), desc(sql`rowid`)];

const targetWhere = (target: NoteTarget) =>
  and(
    eq(noteVersions.taskId, target.taskId),
    target.subtaskId === undefined ? isNull(noteVersions.subtaskId) : eq(noteVersions.subtaskId, target.subtaskId),
  );

/**
 * Notes history (CONTRACT "Notes history"): the previous text of task / subtask notes, saved by `tasks.update` /
 * `subtasks.update` when notes are replaced or cleared. `add_note` appends are never versioned. No activity, no events:
 * the caller's `task.changed` / `subtask.changed` is the invalidation signal.
 */
export function createNoteVersionsService(ctx: ServiceContext) {
  const { db } = ctx;

  return {
    /**
     * Saves `previous` as a version of `target`'s notes and prunes the target to the newest
     * NOTE_VERSIONS_PER_TARGET rows. No-op when `previous` is null or blank. Must run inside the caller's
     * `ctx.mutate` (same transaction as the notes write, so a failing update rolls the snapshot back).
     */
    snapshot(target: NoteTarget, previous: string | null, actor: Actor): void {
      if (previous === null || previous.trim() === '') return;
      const agentId = actor?.agentId ?? null;
      const agentName = agentId
        ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? null)
        : null;
      db.insert(noteVersions)
        .values({
          id: newId(),
          taskId: target.taskId,
          subtaskId: target.subtaskId ?? null,
          body: previous,
          agentId,
          agentName,
          createdAt: now(),
        })
        .run();
      const keep = db
        .select({ id: noteVersions.id })
        .from(noteVersions)
        .where(targetWhere(target))
        .orderBy(...newestFirst)
        .limit(NOTE_VERSIONS_PER_TARGET);
      db.delete(noteVersions).where(and(targetWhere(target), notInArray(noteVersions.id, keep))).run();
    },

    /**
     * Versions of the task's own notes (no `subtaskId`) or of one subtask's notes, newest first.
     * NotFoundError for an unknown task, or a subtask that is missing or belongs to another task.
     */
    list(taskId: string, subtaskId?: string, limit: number = NOTE_VERSIONS_PER_TARGET): NoteVersion[] {
      const task = db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) throw new NotFoundError('Task', taskId);
      if (subtaskId !== undefined) {
        const sub = db.select({ taskId: subtasks.taskId }).from(subtasks).where(eq(subtasks.id, subtaskId)).get();
        if (!sub || sub.taskId !== taskId) throw new NotFoundError('Subtask', subtaskId);
      }
      return db
        .select()
        .from(noteVersions)
        .where(targetWhere({ taskId, subtaskId }))
        .orderBy(...newestFirst)
        .limit(limit)
        .all();
    },
  };
}
