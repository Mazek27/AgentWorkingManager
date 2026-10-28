import {
  normalizePathPattern,
  type PathConflictWarning,
  type PathReservation,
  pathPatternsOverlap,
  type ReleasePathsInput,
  type ReservePathsInput,
  type ReservePathsResult,
} from '@awm/shared';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { taskPathReservations, tasks } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import type { NoteEntriesService } from './note-entries.js';
import { emitTaskChanged } from './task-events.js';
import { mustGetLiveTaskRef, taskKeySql } from './task-queries.js';

export type PathReservationsService = ReturnType<typeof createPathReservationsService>;

/**
 * Advisory path reservations (reserve_paths / release_paths): a task's agent announces the paths or globs it will
 * touch. An overlap with another open task's reservation is only a warning (result entry, a note on both tasks,
 * `task.path_conflict` activity); nothing blocks and no status changes. Rows vanish when the task is done, released
 * or trashed (`clearForTask`), and with the task (FK cascade).
 */
export function createPathReservationsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; noteEntries: NoteEntriesService },
) {
  const { db } = ctx;

  const taskKey = (taskId: string): string | null =>
    db.select({ key: taskKeySql }).from(tasks).where(eq(tasks.id, taskId)).get()?.key ?? null;

  /** Reservations of open (not done, not archived, not trashed) tasks of the project. */
  const openRows = (projectId: string, excludeTaskId?: string): PathReservation[] =>
    db
      .select({
        id: taskPathReservations.id,
        taskId: taskPathReservations.taskId,
        taskKey: taskKeySql,
        projectId: taskPathReservations.projectId,
        agentId: taskPathReservations.agentId,
        pattern: taskPathReservations.pattern,
        createdAt: taskPathReservations.createdAt,
      })
      .from(taskPathReservations)
      .innerJoin(tasks, eq(tasks.id, taskPathReservations.taskId))
      .where(
        and(
          eq(taskPathReservations.projectId, projectId),
          isNull(tasks.deletedAt),
          isNull(tasks.archivedAt),
          ne(tasks.status, 'done'),
          excludeTaskId ? ne(taskPathReservations.taskId, excludeTaskId) : undefined,
        ),
      )
      .orderBy(asc(taskPathReservations.createdAt), asc(taskPathReservations.pattern))
      .all();

  const noteOn = (taskId: string, projectId: string, text: string, actor: Actor) => {
    const entry = deps.noteEntries.add(taskId, { text }, actor);
    deps.activity.record({
      projectId,
      taskId,
      agentId: actor?.agentId,
      type: 'note.added',
      payload: { text, subtaskId: null, entryId: entry.id },
    });
    emitTaskChanged(ctx, projectId, taskId);
  };

  return {
    /** Reservations of a live task (empty once it is done). */
    listForTask(taskId: string): PathReservation[] {
      const { projectId } = mustGetLiveTaskRef(db, taskId);
      return openRows(projectId).filter((r) => r.taskId === taskId);
    },

    /** Reservations of every open task of the project (`excludeTaskId` leaves one task out). */
    listForProject(projectId: string, opts: { excludeTaskId?: string } = {}): PathReservation[] {
      return openRows(projectId, opts.excludeTaskId);
    },

    /**
     * Adds the patterns (normalised, idempotent per task+pattern) and checks them against the reservations of the
     * project's other open tasks. Overlaps never throw: each yields a warning, a note on both tasks and
     * `task.path_conflict`. A done task -> ConflictError.
     */
    reserve(taskId: string, input: ReservePathsInput, actor: Actor): ReservePathsResult {
      return ctx.mutate(() => {
        const { projectId } = mustGetLiveTaskRef(db, taskId);
        const task = db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).get();
        if (task?.status === 'done') throw new ConflictError('Task is done');
        const patterns = [...new Set(input.paths.map(normalizePathPattern).filter((p) => p !== ''))];
        const existing = new Set(
          db
            .select({ pattern: taskPathReservations.pattern })
            .from(taskPathReservations)
            .where(eq(taskPathReservations.taskId, taskId))
            .all()
            .map((r) => r.pattern),
        );
        const fresh = patterns.filter((p) => !existing.has(p));
        const ts = now();
        for (const pattern of fresh) {
          db.insert(taskPathReservations)
            .values({ id: newId(), taskId, projectId, agentId: actor?.agentId ?? null, pattern, createdAt: ts })
            .run();
        }
        if (fresh.length > 0) {
          deps.activity.record({
            projectId,
            taskId,
            agentId: actor?.agentId,
            type: 'task.paths_reserved',
            payload: { patterns: fresh },
          });
          emitTaskChanged(ctx, projectId, taskId);
        }

        const key = taskKey(taskId);
        const others = openRows(projectId, taskId);
        const warnings: PathConflictWarning[] = [];
        for (const pattern of patterns) {
          for (const o of others) {
            if (!pathPatternsOverlap(pattern, o.pattern)) continue;
            const otherLabel = o.taskKey ?? o.taskId;
            const message = `path ${pattern} reserved by ${otherLabel}${o.pattern === pattern ? '' : ` (${o.pattern})`}`;
            warnings.push({
              pattern,
              otherTaskId: o.taskId,
              otherTaskKey: o.taskKey ?? null,
              otherPattern: o.pattern,
              message,
            });
            // Notes and activity only for a pattern that is new to this task: a repeated call stays quiet.
            if (!fresh.includes(pattern)) continue;
            noteOn(taskId, projectId, `warn: ${message}`, actor);
            noteOn(
              o.taskId,
              projectId,
              `warn: path ${o.pattern} overlaps ${pattern} reserved by ${key ?? taskId}`,
              actor,
            );
            deps.activity.record({
              projectId,
              taskId,
              agentId: actor?.agentId,
              type: 'task.path_conflict',
              payload: { pattern, otherTaskId: o.taskId, otherTaskKey: o.taskKey ?? null, otherPattern: o.pattern },
            });
          }
        }
        return { reservations: openRows(projectId).filter((r) => r.taskId === taskId), warnings };
      });
    },

    /** Deletes the given patterns (all when omitted) of the task; returns how many went. */
    release(taskId: string, input: ReleasePathsInput, actor: Actor): { released: number } {
      return ctx.mutate(() => {
        const { projectId } = mustGetLiveTaskRef(db, taskId);
        const patterns = input.paths ? [...new Set(input.paths.map(normalizePathPattern))] : null;
        const where = patterns
          ? and(eq(taskPathReservations.taskId, taskId), inArray(taskPathReservations.pattern, patterns))
          : eq(taskPathReservations.taskId, taskId);
        const rows = db.delete(taskPathReservations).where(where).returning().all();
        if (rows.length > 0) {
          deps.activity.record({
            projectId,
            taskId,
            agentId: actor?.agentId,
            type: 'task.paths_released',
            payload: { patterns: rows.map((r) => r.pattern) },
          });
          emitTaskChanged(ctx, projectId, taskId);
        }
        return { released: rows.length };
      });
    },

    /** Drops every reservation of a task that is done, released or trashed; call inside the caller's `ctx.mutate`. */
    clearForTask(
      task: { id: string; projectId: string },
      reason: 'task_done' | 'task_released' | 'task_deleted',
      actor: Actor,
    ): number {
      const rows = db.delete(taskPathReservations).where(eq(taskPathReservations.taskId, task.id)).returning().all();
      if (rows.length === 0) return 0;
      deps.activity.record({
        projectId: task.projectId,
        taskId: task.id,
        agentId: actor?.agentId,
        type: 'task.paths_released',
        payload: { patterns: rows.map((r) => r.pattern), reason },
      });
      return rows.length;
    },
  };
}
