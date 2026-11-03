import {
  HANDOFF_FEEDBACK_REASONS,
  type HandoffFeedback,
  type HandoffFeedbackKind,
  type HandoffFeedbackReason,
  type HandoffFeedbackStats,
  type SetHandoffFeedbackInput,
} from '@awm/shared';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { handoffFeedback, tasks } from '../db/schema.js';
import { ConflictError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ServiceContext } from './context.js';
import { currentUser } from './request-user.js';
import { emitTaskChanged } from './task-events.js';
import { mustGetLiveTaskRef, summaryOf } from './task-queries.js';

export type HandoffFeedbackService = ReturnType<typeof createHandoffFeedbackService>;

type Row = typeof handoffFeedback.$inferSelect;

const isReason = (r: string | null): r is HandoffFeedbackReason =>
  r !== null && (HANDOFF_FEEDBACK_REASONS as readonly string[]).includes(r);

const toFeedback = (r: Row): HandoffFeedback => ({
  taskId: r.taskId,
  handoffCreatedAt: r.handoffCreatedAt,
  kind: r.kind as HandoffFeedbackKind,
  reason: isReason(r.reason) ? r.reason : null,
  comment: r.comment,
  userId: r.userId,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const raterClause = (userId: string | null) =>
  userId === null ? sql`${handoffFeedback.userId} IS NULL` : eq(handoffFeedback.userId, userId);

export function currentHandoffFeedback(db: Db, taskId: string, userId: string | null): HandoffFeedback | null {
  const summary = summaryOf(db, taskId);
  if (!summary) return null;
  const row = db
    .select()
    .from(handoffFeedback)
    .where(
      and(
        eq(handoffFeedback.taskId, taskId),
        eq(handoffFeedback.handoffCreatedAt, summary.createdAt),
        raterClause(userId),
      ),
    )
    .get();
  return row ? toFeedback(row) : null;
}

/**
 * The caller's rating of the latest handoff of a task (CONTRACT "Handoff feedback"): one row per (task, handoff
 * `createdAt`, rater), so a new handoff starts unrated and an old rating stays in the aggregate. No activity row (a
 * rating is not task history); `task.changed` refreshes the task page and the metrics.
 */
export function createHandoffFeedbackService(ctx: ServiceContext) {
  const { db } = ctx;
  const raterId = (): string | null => currentUser()?.id ?? null;

  return {
    /** The caller's rating of the task's latest handoff; null without a handoff or a rating. */
    forTask(taskId: string): HandoffFeedback | null {
      return currentHandoffFeedback(db, taskId, raterId());
    },

    /** Sets (replaces) the caller's rating of the latest handoff; no handoff -> ConflictError. */
    set(taskId: string, input: SetHandoffFeedbackInput): HandoffFeedback {
      return ctx.mutate(() => {
        const { projectId } = mustGetLiveTaskRef(db, taskId);
        const summary = summaryOf(db, taskId);
        if (!summary) throw new ConflictError('Task has no handoff to rate');
        const userId = raterId();
        const down = input.kind === 'down';
        const values = {
          kind: input.kind,
          reason: down ? (input.reason ?? null) : null,
          comment: down ? input.comment || null : null,
          updatedAt: now(),
        };
        const existing = db
          .select({ id: handoffFeedback.id })
          .from(handoffFeedback)
          .where(
            and(
              eq(handoffFeedback.taskId, taskId),
              eq(handoffFeedback.handoffCreatedAt, summary.createdAt),
              raterClause(userId),
            ),
          )
          .get();
        if (existing) db.update(handoffFeedback).set(values).where(eq(handoffFeedback.id, existing.id)).run();
        else {
          db.insert(handoffFeedback)
            .values({
              id: newId(),
              taskId,
              projectId,
              handoffCreatedAt: summary.createdAt,
              userId,
              createdAt: values.updatedAt,
              ...values,
            })
            .run();
        }
        emitTaskChanged(ctx, projectId, taskId);
        return currentHandoffFeedback(db, taskId, userId) as HandoffFeedback;
      });
    },

    /** Removes the caller's rating of the latest handoff (idempotent). */
    clear(taskId: string): void {
      ctx.mutate(() => {
        const { projectId } = mustGetLiveTaskRef(db, taskId);
        const summary = summaryOf(db, taskId);
        if (!summary) return;
        const removed = db
          .delete(handoffFeedback)
          .where(
            and(
              eq(handoffFeedback.taskId, taskId),
              eq(handoffFeedback.handoffCreatedAt, summary.createdAt),
              raterClause(raterId()),
            ),
          )
          .run();
        if (removed.changes > 0) emitTaskChanged(ctx, projectId, taskId);
      });
    },
  };
}

/** Aggregate of the ratings updated in `[fromIso, toIso]` on live tasks of the project (`ProjectMetrics.handoffFeedback`). */
export function handoffFeedbackStats(db: Db, projectId: string, fromIso: string, toIso: string): HandoffFeedbackStats {
  const rows = db
    .select({ kind: handoffFeedback.kind, reason: handoffFeedback.reason })
    .from(handoffFeedback)
    .innerJoin(tasks, eq(tasks.id, handoffFeedback.taskId))
    .where(
      and(
        eq(handoffFeedback.projectId, projectId),
        sql`${tasks.deletedAt} IS NULL`,
        gte(handoffFeedback.updatedAt, fromIso),
        lte(handoffFeedback.updatedAt, toIso),
      ),
    )
    .all();
  let up = 0;
  let down = 0;
  const reasons = new Map<HandoffFeedbackReason, number>();
  for (const r of rows) {
    if (r.kind === 'up') up++;
    else if (r.kind === 'down') {
      down++;
      if (isReason(r.reason)) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
    }
  }
  const topReasons = [...reasons.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  return { up, down, topReasons };
}
