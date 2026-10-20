import { and, count, eq, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import { activity, projects, subtasks, tasks } from '../db/schema.js';
import type { ActivityService } from './activity.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';

/** Ids per `IN (...)` list of the purge (well below SQLite's bound-parameter limit). */
export const PURGE_CHUNK = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeOptions {
  /** Only rows deleted at least this many days ago; omitted = every deleted row (`--all`). */
  olderThanDays?: number;
  /** Limit to one project (NotFoundError when unknown). */
  projectId?: string;
  /** Count only; nothing is written. */
  dryRun?: boolean;
  /** Clock for tests (ms). */
  nowMs?: number;
}

export interface PurgeProjectResult {
  projectId: string;
  projectName: string;
  /** Deleted tasks removed. */
  tasks: number;
  /** Subtasks removed: deleted subtasks of live tasks plus every subtask of the removed tasks. */
  subtasks: number;
}

export interface PurgeResult {
  dryRun: boolean;
  /** Affected projects by name; empty when the trash had nothing old enough. */
  projects: PurgeProjectResult[];
}

export type TrashService = ReturnType<typeof createTrashService>;

const chunks = <T>(list: T[], size = PURGE_CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/**
 * Hard delete of soft-deleted rows (CONTRACT "Soft delete", `awm purge`). The only path that removes tasks or
 * subtasks for good; not exposed over REST or MCP.
 */
export function createTrashService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; projects: ProjectsService },
) {
  const { db } = ctx;

  /**
   * Removes deleted tasks (with all their subtasks, questions, note versions and dependency edges, by FK cascade) and
   * deleted subtasks of live tasks, whose `deletedAt` is at least `olderThanDays` old (all with no age). Activity rows
   * are kept but detached (`task_id` / `subtask_id` set to NULL), so the feed keeps the history as plain text and no
   * row points at a missing task. Records one `trash.purged {tasks, subtasks, olderThanDays}` per affected project
   * (no task, no agent) and emits `task.changed {projectId}` for it. One IMMEDIATE transaction; `dryRun` only counts.
   */
  function purge(opts: PurgeOptions = {}): PurgeResult {
    if (opts.projectId) deps.projects.mustGet(opts.projectId);
    const dryRun = opts.dryRun === true;
    const nowMs = opts.nowMs ?? Date.now();
    const cutoff =
      opts.olderThanDays === undefined ? undefined : new Date(nowMs - opts.olderThanDays * DAY_MS).toISOString();
    const run = () => {
      const projectScope = opts.projectId ? eq(tasks.projectId, opts.projectId) : undefined;
      const trashedTasks = db
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(and(projectScope, isNotNull(tasks.deletedAt), cutoff ? lte(tasks.deletedAt, cutoff) : undefined))
        .all();
      const trashedSubtasks = db
        .select({ id: subtasks.id, projectId: tasks.projectId })
        .from(subtasks)
        .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
        .where(
          and(
            projectScope,
            isNull(tasks.deletedAt),
            isNotNull(subtasks.deletedAt),
            cutoff ? lte(subtasks.deletedAt, cutoff) : undefined,
          ),
        )
        .all();

      const perProject = new Map<string, { tasks: number; subtasks: number }>();
      const bump = (projectId: string, key: 'tasks' | 'subtasks', n: number) => {
        const c = perProject.get(projectId) ?? { tasks: 0, subtasks: 0 };
        c[key] += n;
        perProject.set(projectId, c);
      };
      for (const t of trashedTasks) bump(t.projectId, 'tasks', 1);
      for (const s of trashedSubtasks) bump(s.projectId, 'subtasks', 1);
      const taskIds = trashedTasks.map((t) => t.id);
      for (const ids of chunks(taskIds)) {
        const rows = db
          .select({ projectId: tasks.projectId, n: count() })
          .from(subtasks)
          .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
          .where(inArray(subtasks.taskId, ids))
          .groupBy(tasks.projectId)
          .all();
        for (const r of rows) bump(r.projectId, 'subtasks', r.n);
      }

      if (!dryRun) {
        const subtaskIds = trashedSubtasks.map((s) => s.id);
        for (const ids of chunks(taskIds)) {
          db.update(activity).set({ taskId: null, subtaskId: null }).where(inArray(activity.taskId, ids)).run();
        }
        for (const ids of chunks(subtaskIds)) {
          db.update(activity).set({ subtaskId: null }).where(inArray(activity.subtaskId, ids)).run();
        }
        for (const ids of chunks(subtaskIds)) db.delete(subtasks).where(inArray(subtasks.id, ids)).run();
        for (const ids of chunks(taskIds)) db.delete(tasks).where(inArray(tasks.id, ids)).run();
        for (const [projectId, c] of perProject) {
          deps.activity.record({
            projectId,
            type: 'trash.purged',
            payload: { tasks: c.tasks, subtasks: c.subtasks, olderThanDays: opts.olderThanDays ?? null },
          });
          ctx.emit({ type: 'task.changed', projectId });
        }
      }

      const names = new Map(
        db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .all()
          .map((p) => [p.id, p.name]),
      );
      return [...perProject]
        .map(([projectId, c]) => ({ projectId, projectName: names.get(projectId) ?? projectId, ...c }))
        .sort((a, b) => a.projectName.localeCompare(b.projectName));
    };
    // A dry run only reads (one read transaction for a consistent count); a purge writes in one IMMEDIATE transaction.
    const result = dryRun ? db.$client.transaction(run)() : ctx.mutate(run);
    return { dryRun, projects: result };
  }

  return { purge };
}
