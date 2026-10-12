import { and, count, desc, eq, getTableColumns, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import {
  NOTE_ENTRIES_IN_DETAIL,
  NOTE_ENTRIES_PAGE_DEFAULT,
  type ListNoteEntriesQuery,
  type NoteEntriesPage,
  type NoteEntry,
} from '@awm/shared';
import { noteEntries, subtasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { Actor, ServiceContext } from './context.js';
import { humanUserColumns } from './request-user.js';
import { assertLiveSubtaskOf, authorOf, mustGetLiveTaskRef } from './task-queries.js';

export type NoteEntriesService = ReturnType<typeof createNoteEntriesService>;

// rowid breaks ties between entries written in the same millisecond (qualified: the queries join subtasks).
const newestFirst = [desc(noteEntries.createdAt), desc(sql`${noteEntries}.rowid`)];

/**
 * Visible entries of a task (with a `LEFT JOIN subtasks`): the task's own and those of its live subtasks; a trashed
 * subtask hides its entries. `subtaskId` narrows to one subtask.
 */
const visible = (taskId: string, subtaskId?: string): SQL =>
  and(
    eq(noteEntries.taskId, taskId),
    subtaskId === undefined ? undefined : eq(noteEntries.subtaskId, subtaskId),
    isNull(subtasks.deletedAt),
  )!;

/**
 * Note entries (CONTRACT "Note entries"): one row per add_note / release_task note. Writes record no activity and
 * emit nothing themselves: `tasks.addNote` / `tasks.release` record `note.added` and emit `task.changed` in the
 * same `ctx.mutate`.
 */
export function createNoteEntriesService(ctx: ServiceContext) {
  const { db } = ctx;

  const page = (where: SQL, limit: number): NoteEntry[] =>
    db
      .select(getTableColumns(noteEntries))
      .from(noteEntries)
      .leftJoin(subtasks, eq(subtasks.id, noteEntries.subtaskId))
      .where(where)
      .orderBy(...newestFirst)
      .limit(limit)
      .all();

  const total = (where: SQL): number =>
    db
      .select({ n: count() })
      .from(noteEntries)
      .leftJoin(subtasks, eq(subtasks.id, noteEntries.subtaskId))
      .where(where)
      .get()?.n ?? 0;

  /** Entries after `entryId` in newest-first order (the `beforeId` cursor); the cursor must be an entry of the task. */
  const olderThan = (taskId: string, entryId: string): SQL => {
    const cursor = db
      .select({ createdAt: noteEntries.createdAt, rowid: sql<number>`${noteEntries}.rowid` })
      .from(noteEntries)
      .where(and(eq(noteEntries.id, entryId), eq(noteEntries.taskId, taskId)))
      .get();
    if (!cursor) throw new NotFoundError('Note entry', entryId);
    return or(
      lt(noteEntries.createdAt, cursor.createdAt),
      and(eq(noteEntries.createdAt, cursor.createdAt), lt(sql`${noteEntries}.rowid`, cursor.rowid)),
    )!;
  };

  return {
    /**
     * Inserts one entry, created `at` (ISO; default now). The task must be live and `subtaskId` a live subtask of it
     * (NotFoundError with the restore hint otherwise). Call it inside the caller's `ctx.mutate`.
     */
    add(taskId: string, input: { text: string; subtaskId?: string }, actor?: Actor, at?: string): NoteEntry {
      mustGetLiveTaskRef(db, taskId);
      if (input.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, input.subtaskId);
      return db
        .insert(noteEntries)
        .values({
          id: newId(),
          taskId,
          subtaskId: input.subtaskId ?? null,
          body: input.text,
          ...authorOf(db, actor),
          ...humanUserColumns(actor?.agentId),
          createdAt: at ?? now(),
        })
        .returning()
        .get();
    },

    /**
     * Entries of a live task, newest first; `before` (exclusive) pages back, `subtaskId` limits to one live subtask.
     * `total` counts every visible entry of the filter, ignoring `before`. Read-only.
     */
    list(taskId: string, query: Partial<ListNoteEntriesQuery> = {}): NoteEntriesPage {
      mustGetLiveTaskRef(db, taskId);
      if (query.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, query.subtaskId);
      const where = visible(taskId, query.subtaskId);
      const entries = page(
        and(
          where,
          query.before ? lt(noteEntries.createdAt, query.before) : undefined,
          query.beforeId !== undefined ? olderThan(taskId, query.beforeId) : undefined,
        )!,
        query.limit ?? NOTE_ENTRIES_PAGE_DEFAULT,
      );
      return { entries, total: total(where) };
    },

    /**
     * TaskDetail fields: the newest NOTE_ENTRIES_IN_DETAIL visible entries (oldest first) and the count of all.
     * No liveness check: the trash view (`get(id, {includeDeleted})`) shows a deleted task's entries.
     */
    forDetail(taskId: string): { noteEntries: NoteEntry[]; noteEntriesTotal: number } {
      const where = visible(taskId);
      return { noteEntries: page(where, NOTE_ENTRIES_IN_DETAIL).reverse(), noteEntriesTotal: total(where) };
    },
  };
}
