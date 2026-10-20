import {
  addDays,
  DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS,
  DUE_SOON_DAYS,
  type DueNotifyState,
  daysBetween,
  utcDay,
} from '@awm/shared';
import { and, asc, gte, isNull, lte, ne, sql } from 'drizzle-orm';
import { taskDueNotifications, tasks } from '../db/schema.js';
import { now as isoNow } from '../util.js';
import type { ActivityService } from './activity.js';
import type { ServiceContext } from './context.js';

export type DueNotificationsService = ReturnType<typeof createDueNotificationsService>;

export interface DueNotificationsConfig {
  /** Clock (default `new Date()`); injectable for tests. */
  clock?: () => Date;
}

/** Tasks handled per state and run; the rest follows on the next tick. */
export const DUE_SCAN_LIMIT = 200;

/**
 * Due-soon / overdue scanner (CONTRACT "Due dates", Notifications). One activity row per (task, state, dueDate), recorded by
 * the server itself (`agentId` null); the notification router and the webhook outbox pick the rows up through
 * `activity.onRecorded`.
 */
export function createDueNotificationsService(
  ctx: ServiceContext,
  deps: { activity: ActivityService },
  config: DueNotificationsConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  return {
    /** Records `task.due_soon` / `task.overdue` for open tasks not yet notified for their current due date; returns the task ids. */
    runDue(at: Date = clock()): { soon: string[]; overdue: string[] } {
      const today = utcDay(at.getTime());
      const windows: Record<DueNotifyState, { from: string; to: string }> = {
        soon: { from: today, to: addDays(today, DUE_SOON_DAYS) },
        overdue: { from: addDays(today, -DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS), to: addDays(today, -1) },
      };
      return ctx.mutate(() => {
        const out: { soon: string[]; overdue: string[] } = { soon: [], overdue: [] };
        for (const state of ['soon', 'overdue'] as const) {
          const w = windows[state];
          const rows = db
            .select({ id: tasks.id, projectId: tasks.projectId, dueDate: tasks.dueDate })
            .from(tasks)
            .where(
              and(
                isNull(tasks.deletedAt),
                isNull(tasks.archivedAt),
                ne(tasks.status, 'done'),
                gte(tasks.dueDate, w.from),
                lte(tasks.dueDate, w.to),
                sql`NOT EXISTS (SELECT 1 FROM task_due_notifications d WHERE d.task_id = ${tasks.id} AND d.state = ${state} AND d.due_date = ${tasks.dueDate})`,
              ),
            )
            .orderBy(asc(tasks.dueDate), asc(tasks.id))
            .limit(DUE_SCAN_LIMIT)
            .all();
          for (const r of rows) {
            const dueDate = r.dueDate!;
            const inserted = db
              .insert(taskDueNotifications)
              .values({ taskId: r.id, state, dueDate, notifiedAt: isoNow() })
              .onConflictDoNothing()
              .run();
            if (inserted.changes === 0) continue;
            deps.activity.record({
              projectId: r.projectId,
              taskId: r.id,
              agentId: null,
              type: state === 'soon' ? 'task.due_soon' : 'task.overdue',
              payload:
                state === 'soon'
                  ? { dueDate, daysLeft: daysBetween(today, dueDate) }
                  : { dueDate, daysOverdue: daysBetween(dueDate, today) },
            });
            out[state].push(r.id);
          }
        }
        return out;
      });
    },
  };
}
