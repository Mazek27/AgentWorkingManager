import type { ServerEvent, Status } from '@awm/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { tasks } from '../db/schema.js';
import type { ServiceContext } from './context.js';

/** The task's status (trashed rows included); undefined for a missing row. One primary-key select. */
export const taskStatusOf = (db: Db, taskId: string): Status | undefined =>
  db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).get()?.status;

/**
 * Queues `task.changed` for one task with its status (CONTRACT "Events": the web refetches only the Board columns of
 * `status` and `from`). `status` omitted = read from the row (none when the row is gone, the event is then "unknown");
 * `from` = the status before, sent only when it differs. Every service that emits a task-scoped `task.changed` goes
 * through this, so the event carries the status after the change.
 */
export const emitTaskChanged = (
  ctx: ServiceContext,
  projectId: string,
  taskId: string,
  status?: Status,
  from?: Status,
): void => {
  const current = status ?? taskStatusOf(ctx.db, taskId);
  ctx.emit({
    type: 'task.changed',
    projectId,
    taskId,
    ...(current ? { status: current } : {}),
    ...(current && from && from !== current ? { from } : {}),
  });
};

/**
 * Merges two `task.changed` events of the same task queued in one transaction (`later` queued after `earlier`): the
 * merged event has the latest status and, as `from`, the status before the first move (the first one's `from`, else
 * its `status` when that differs from the latest, else the later one's `from`), so the columns the task left and
 * entered both refetch. Either one without `status` (unknown) makes the merged one
 * unknown too. Intermediate statuses inside the transaction were never visible, so they need no refetch.
 */
export const mergeTaskChanged = (earlier: ServerEvent, later: ServerEvent): ServerEvent => {
  if (!earlier.status || !later.status) {
    const { status: _s, from: _f, ...rest } = earlier;
    return rest;
  }
  // `earlier` without `from` may already carry the new status (queued before the status-change event): then the
  // status before is the later one's `from`.
  const before = earlier.from ?? (earlier.status !== later.status ? earlier.status : later.from);
  const { from: _f, ...rest } = earlier;
  return { ...rest, status: later.status, ...(before && before !== later.status ? { from: before } : {}) };
};
