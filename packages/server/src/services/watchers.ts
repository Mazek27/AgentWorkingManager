import type { Activity, TaskWatchers, WatchSource } from '@awm/shared';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { tasks, taskWatchers, users } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { logger } from '../log.js';
import { now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { ServiceContext } from './context.js';
import { currentUser } from './request-user.js';

export type WatchersService = ReturnType<typeof createWatchersService>;

/**
 * Task watchers (CONTRACT "Watchers and notifications"). Only named users watch; agents and anonymous requests never
 * do. An explicit Unwatch keeps the row with `unwatched_at` set, so auto-watch never re-adds that user. Watching is a
 * personal setting: no activity rows, only the `watchers.changed` live event.
 */
export function createWatchersService(ctx: ServiceContext, deps: { activity: ActivityService }) {
  const { db } = ctx;

  /** The live (not trashed) task, or NotFoundError. */
  function liveTask(taskId: string): { id: string; projectId: string } {
    const task = db
      .select({ id: tasks.id, projectId: tasks.projectId, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!task || task.deletedAt !== null) throw new NotFoundError('Task', taskId);
    return task;
  }

  function signedInUser() {
    const user = currentUser();
    if (!user) throw new ConflictError('Watching needs a signed-in user');
    return user;
  }

  const changed = (task: { id: string; projectId: string }) =>
    ctx.emit({ type: 'watchers.changed', projectId: task.projectId, taskId: task.id });

  /** Active watchers of the task (unwatched rows and deactivated users excluded), oldest first. */
  function activeRows(taskId: string) {
    return db
      .select({
        userId: taskWatchers.userId,
        userName: users.name,
        source: taskWatchers.source,
        createdAt: taskWatchers.createdAt,
      })
      .from(taskWatchers)
      .innerJoin(users, eq(users.id, taskWatchers.userId))
      .where(and(eq(taskWatchers.taskId, taskId), isNull(taskWatchers.unwatchedAt), isNull(users.deactivatedAt)))
      .orderBy(asc(taskWatchers.createdAt), asc(users.name))
      .all();
  }

  function list(taskId: string): TaskWatchers {
    liveTask(taskId);
    const watchers = activeRows(taskId);
    const me = currentUser();
    return { watchers, count: watchers.length, watching: !!me && watchers.some((w) => w.userId === me.id) };
  }

  /**
   * Adds `userId` as a watcher with `source` unless a row exists already (an explicit Unwatch is never undone).
   * Returns true when a row was inserted. Call it inside `ctx.mutate`.
   */
  function autoWatch(taskId: string, userId: string, source: WatchSource): boolean {
    const task = db.select({ id: tasks.id, projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) return false;
    const active = db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deactivatedAt)))
      .get();
    if (!active) return false;
    const res = db
      .insert(taskWatchers)
      .values({ taskId, userId, projectId: task.projectId, source, createdAt: now(), unwatchedAt: null })
      .onConflictDoNothing()
      .run();
    if (res.changes === 0) return false;
    changed(task);
    return true;
  }

  /**
   * `activity.onRecorded` hook: the creator of a task (a user, not a GitHub import), the user who answers a question
   * and the user a question is addressed to start watching the task. Never fails the recorded write.
   */
  function autoWatchFromActivity(row: Activity): void {
    if (!row.taskId) return;
    try {
      ctx.mutate(() => {
        if (row.type === 'task.created' && row.userId && !row.payload.externalRef)
          autoWatch(row.taskId!, row.userId, 'creator');
        else if (row.type === 'question.answered' && row.userId) autoWatch(row.taskId!, row.userId, 'answer');
        else if (row.type === 'question.asked' && typeof row.payload.toUserId === 'string')
          autoWatch(row.taskId!, row.payload.toUserId, 'asked');
      });
    } catch (err) {
      logger('server').error('auto-watch failed', { err });
    }
  }

  deps.activity.onRecorded(autoWatchFromActivity);

  return {
    list,
    autoWatch,

    /** The signed-in user watches the task (`source: manual`, clears an earlier Unwatch). 409 anonymous, 404 unknown. */
    watch(taskId: string): TaskWatchers {
      const user = signedInUser();
      ctx.mutate(() => {
        const task = liveTask(taskId);
        db.insert(taskWatchers)
          .values({
            taskId,
            userId: user.id,
            projectId: task.projectId,
            source: 'manual',
            createdAt: now(),
            unwatchedAt: null,
          })
          .onConflictDoUpdate({
            target: [taskWatchers.taskId, taskWatchers.userId],
            set: { source: 'manual', unwatchedAt: null },
          })
          .run();
        changed(task);
      });
      return list(taskId);
    },

    /** The signed-in user stops watching; the row is kept with `unwatched_at` so auto-watch never re-adds them. */
    unwatch(taskId: string): TaskWatchers {
      const user = signedInUser();
      ctx.mutate(() => {
        const task = liveTask(taskId);
        const ts = now();
        db.insert(taskWatchers)
          .values({
            taskId,
            userId: user.id,
            projectId: task.projectId,
            source: 'manual',
            createdAt: ts,
            unwatchedAt: ts,
          })
          .onConflictDoUpdate({ target: [taskWatchers.taskId, taskWatchers.userId], set: { unwatchedAt: ts } })
          .run();
        changed(task);
      });
      return list(taskId);
    },

    /** Ids of the task's active watchers (deactivated users excluded); used by the notification router. */
    activeWatcherIds(taskId: string): string[] {
      return activeRows(taskId).map((w) => w.userId);
    },
  };
}
