import { formatTaskKey, type OverlapWarning, type Status, type TaskOverlapRef } from '@awm/shared';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { activity, projects, subtasks, tasks } from '../db/schema.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import type { NoteEntriesService } from './note-entries.js';
import { emitTaskChanged } from './task-events.js';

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

/** `packages/x.ts also linked by AWM-123 (in_progress)`: the warning message (the note entry prefixes `warn: `). */
export const overlapMessage = (files: readonly string[], key: string, status: string): string =>
  `${files.join(', ')} also linked by ${key} (${status})`;

/** `findFileOverlaps` in the `OverlapWarning` shape (all files of the task); read-only, writes no notes or activity. */
export function currentOverlapWarnings(db: Db, task: { id: string; projectId: string }): OverlapWarning[] {
  return findFileOverlaps(db, { projectId: task.projectId, taskId: task.id }).map((o) => ({
    kind: 'file_overlap' as const,
    otherTaskId: o.otherTaskId,
    otherKey: o.otherKey,
    otherTitle: o.otherTitle,
    otherStatus: o.otherStatus as Status,
    files: o.files,
    message: overlapMessage(o.files, o.otherKey, o.otherStatus),
  }));
}

/** The files already warned about for the unordered pair (a, b): the union of the pair's `task.overlap_warned` rows. */
function warnedFiles(db: Db, a: string, b: string): Set<string> {
  const other = sql`json_extract(${activity.payload}, '$.otherTaskId')`;
  const rows = db
    .select({ payload: activity.payload })
    .from(activity)
    .where(
      and(
        eq(activity.type, 'task.overlap_warned'),
        or(and(eq(activity.taskId, a), sql`${other} = ${b}`), and(eq(activity.taskId, b), sql`${other} = ${a}`)),
      ),
    )
    .all();
  const out = new Set<string>();
  for (const r of rows) {
    const files = r.payload.files;
    if (Array.isArray(files)) for (const f of files) if (typeof f === 'string') out.add(f);
  }
  return out;
}

export interface WarnFileOverlapsInput {
  task: { id: string; projectId: string; number: number | null; status: Status };
  /** Only these files (the ones just linked); default: every file of the task (claim). */
  files?: string[];
  actor?: Actor;
  /** false: only compute the warnings, write nothing (a repeat claim that changes nothing). Default true. */
  write?: boolean;
}

/**
 * File-overlap warnings of `task` against the other open tasks of its project (AWM-578); call inside `ctx.mutate`.
 * Returns one warning per overlapping task for EVERY current overlap of the checked files, also those warned before.
 * Writes, per overlapping task, only the files not yet warned for that unordered pair (dedupe = the union of the
 * `files` of the pair's `task.overlap_warned` rows, so no extra table or migration): one note entry on EACH of the two
 * tasks (`warn: <files> also linked by <key> (<status>)`, author = the linking actor, `note.added`; note entries are
 * indexed for `recall` by the search triggers) and one `task.overlap_warned {taskId, otherTaskId, otherKey, files}`
 * row on each task (so a task's own activity is enough to show the overlap), then `task.changed` for both.
 * Never asks a human, pauses an agent or changes a status; `updatedAt` is left alone.
 *
 * Eligibility: the linking task warns unless it is done (or archived / trashed). Agents link while in_progress, but a
 * todo / blocked / in_review task that links files is just as likely to collide, so it is not required to be
 * in_progress. The OTHER side is only an open (in_progress / in_review) task, see `findFileOverlaps`.
 */
export function warnFileOverlaps(
  ctx: ServiceContext,
  deps: { activity: ActivityService; noteEntries: NoteEntriesService },
  input: WarnFileOverlapsInput,
): OverlapWarning[] {
  const { db } = ctx;
  const { task, actor } = input;
  if (task.status === 'done') return [];
  if (input.files && input.files.length === 0) return [];
  const live = db
    .select({ archivedAt: tasks.archivedAt, deletedAt: tasks.deletedAt })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .get();
  if (!live || live.archivedAt || live.deletedAt) return [];
  const overlaps = findFileOverlaps(db, { projectId: task.projectId, taskId: task.id, files: input.files });
  if (overlaps.length === 0) return [];

  const projectKey = db.select({ key: projects.key }).from(projects).where(eq(projects.id, task.projectId)).get()?.key;
  const selfKey = projectKey && task.number != null ? formatTaskKey(projectKey, task.number) : task.id;

  const warnings: OverlapWarning[] = [];
  let wrote = false;
  for (const o of overlaps) {
    warnings.push({
      kind: 'file_overlap',
      otherTaskId: o.otherTaskId,
      otherKey: o.otherKey,
      otherTitle: o.otherTitle,
      otherStatus: o.otherStatus as Status,
      files: o.files,
      message: overlapMessage(o.files, o.otherKey, o.otherStatus),
    });
    if (input.write === false) continue;
    const warned = warnedFiles(db, task.id, o.otherTaskId);
    const fresh = o.files.filter((f) => !warned.has(f));
    if (fresh.length === 0) continue;
    const sides = [
      { taskId: task.id, otherTaskId: o.otherTaskId, otherKey: o.otherKey, otherStatus: o.otherStatus },
      { taskId: o.otherTaskId, otherTaskId: task.id, otherKey: selfKey, otherStatus: task.status as string },
    ];
    for (const side of sides) {
      const text = `warn: ${overlapMessage(fresh, side.otherKey, side.otherStatus)}`;
      const entry = deps.noteEntries.add(side.taskId, { text }, actor);
      const base = { projectId: task.projectId, taskId: side.taskId, agentId: actor?.agentId };
      deps.activity.record({ ...base, type: 'note.added', payload: { text, subtaskId: null, entryId: entry.id } });
      deps.activity.record({
        ...base,
        type: 'task.overlap_warned',
        payload: { taskId: side.taskId, otherTaskId: side.otherTaskId, otherKey: side.otherKey, files: fresh },
      });
    }
    emitTaskChanged(ctx, task.projectId, o.otherTaskId);
    wrote = true;
  }
  if (wrote) emitTaskChanged(ctx, task.projectId, task.id);
  return warnings;
}

/**
 * Current file overlaps for list items (AWM-586): per open task among `rows` (in_progress / in_review), the other open
 * tasks of its project that share a linked file (own files plus live subtasks' files). Read-only; three queries per
 * project that has an open row, regardless of the project size. Tasks without overlaps are absent from the map.
 */
export function overlapRefsFor(
  db: Db,
  rows: readonly { id: string; projectId: string; status: string }[],
): Map<string, TaskOverlapRef[]> {
  const out = new Map<string, TaskOverlapRef[]>();
  const wanted = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!(OVERLAP_STATUSES as readonly string[]).includes(r.status)) continue;
    const set = wanted.get(r.projectId) ?? new Set<string>();
    set.add(r.id);
    wanted.set(r.projectId, set);
  }
  for (const [projectId, ids] of wanted) {
    const openWhere = and(
      eq(tasks.projectId, projectId),
      inArray(tasks.status, [...OVERLAP_STATUSES]),
      isNull(tasks.deletedAt),
      isNull(tasks.archivedAt),
    );
    const open = db
      .select({ id: tasks.id, number: tasks.number, status: tasks.status, files: tasks.files })
      .from(tasks)
      .where(openWhere)
      .orderBy(asc(tasks.number), asc(tasks.id))
      .all();
    if (open.length < 2) continue;
    const filesOf = new Map<string, Set<string>>(open.map((t) => [t.id, new Set(t.files)]));
    const subRows = db
      .select({ taskId: subtasks.taskId, files: subtasks.files })
      .from(subtasks)
      .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
      .where(and(openWhere, isNull(subtasks.deletedAt)))
      .all();
    for (const s of subRows) for (const f of s.files) filesOf.get(s.taskId)?.add(f);
    const owners = new Map<string, string[]>();
    for (const [id, files] of filesOf) {
      for (const f of files) {
        const list = owners.get(f);
        if (list) list.push(id);
        else owners.set(f, [id]);
      }
    }
    const projectKey = db.select({ key: projects.key }).from(projects).where(eq(projects.id, projectId)).get()?.key;
    const byId = new Map(open.map((t) => [t.id, t]));
    for (const id of ids) {
      const files = filesOf.get(id);
      if (!files || files.size === 0) continue;
      const others = new Set<string>();
      for (const f of files) for (const o of owners.get(f) ?? []) if (o !== id) others.add(o);
      if (others.size === 0) continue;
      out.set(
        id,
        open
          .filter((t) => others.has(t.id))
          .map((t) => ({
            otherTaskId: t.id,
            otherKey:
              projectKey && byId.get(t.id)?.number != null ? formatTaskKey(projectKey, t.number as number) : t.id,
            otherStatus: t.status as Status,
          })),
      );
    }
  }
  return out;
}
