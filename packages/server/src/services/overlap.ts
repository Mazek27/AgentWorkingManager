import { formatTaskKey } from '@awm/shared';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { projects, subtasks, tasks } from '../db/schema.js';

/** Statuses of "open" tasks that are compared for file overlaps (todo and done never are). */
export const OVERLAP_STATUSES = ['in_progress', 'in_review'] as const;

export interface FileOverlap {
  otherTaskId: string;
  /** `AWM-123`; the task id when the project or the task has no key / number yet. */
  otherKey: string;
  otherTitle: string;
  otherStatus: string;
  /** The shared files, sorted. */
  files: string[];
}

export interface FindFileOverlapsInput {
  projectId: string;
  taskId: string;
  /** Only these files are checked (e.g. the ones just linked); default: every file of the task. */
  files?: string[];
}

/**
 * Open tasks (in_progress / in_review, live, not archived) of the project that share linked files with `taskId`.
 * The files of a task are its own `files` plus those of its live subtasks (stored paths are already normalised, so
 * they are compared exactly). Commit metadata holds no file list, so commits are not a source. Sorted by the other
 * task's number, then id; files sorted. At most four queries regardless of the project size.
 */
export function findFileOverlaps(db: Db, input: FindFileOverlapsInput): FileOverlap[] {
  const { projectId, taskId } = input;

  const mine = new Set<string>();
  if (input.files) {
    for (const f of input.files) mine.add(f);
  } else {
    const own = db.select({ files: tasks.files }).from(tasks).where(eq(tasks.id, taskId)).get();
    for (const f of own?.files ?? []) mine.add(f);
    const subs = db
      .select({ files: subtasks.files })
      .from(subtasks)
      .where(and(eq(subtasks.taskId, taskId), isNull(subtasks.deletedAt)))
      .all();
    for (const s of subs) for (const f of s.files) mine.add(f);
  }
  if (mine.size === 0) return [];

  const openWhere = and(
    eq(tasks.projectId, projectId),
    ne(tasks.id, taskId),
    inArray(tasks.status, [...OVERLAP_STATUSES]),
    isNull(tasks.deletedAt),
    isNull(tasks.archivedAt),
  );
  const open = db
    .select({ id: tasks.id, number: tasks.number, title: tasks.title, status: tasks.status, files: tasks.files })
    .from(tasks)
    .where(openWhere)
    .orderBy(asc(tasks.number), asc(tasks.id))
    .all();
  if (open.length === 0) return [];

  const subRows = db
    .select({ taskId: subtasks.taskId, files: subtasks.files })
    .from(subtasks)
    .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
    .where(and(openWhere, isNull(subtasks.deletedAt)))
    .all();
  const subFiles = new Map<string, string[][]>();
  for (const s of subRows) {
    const list = subFiles.get(s.taskId);
    if (list) list.push(s.files);
    else subFiles.set(s.taskId, [s.files]);
  }

  const projectKey = db.select({ key: projects.key }).from(projects).where(eq(projects.id, projectId)).get()?.key;

  const out: FileOverlap[] = [];
  for (const t of open) {
    const shared = new Set<string>();
    for (const f of t.files) if (mine.has(f)) shared.add(f);
    for (const files of subFiles.get(t.id) ?? []) for (const f of files) if (mine.has(f)) shared.add(f);
    if (shared.size === 0) continue;
    out.push({
      otherTaskId: t.id,
      otherKey: projectKey && t.number != null ? formatTaskKey(projectKey, t.number) : t.id,
      otherTitle: t.title,
      otherStatus: t.status,
      files: [...shared].sort(),
    });
  }
  return out;
}
