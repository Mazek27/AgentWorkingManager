import {
  canonicalTimeZone,
  DEFAULT_REVIEW_CRON,
  DEFAULT_REVIEW_THRESHOLDS,
  DEFAULT_SCHEDULE_TIMEZONE,
  formatTaskKey,
  REVIEW_FINDING_KINDS,
  REVIEW_LIMITS,
  type ReviewFinding,
  type ReviewFindingKind,
  type ReviewReport,
  type ReviewSettings,
  type ReviewThresholds,
  type RunReviewResult,
  SCHEDULE_AUTO_DISABLE_AFTER,
  type SetReviewSettingsInput,
} from '@awm/shared';
import { and, asc, count, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { activity, agents, milestones, projectReviews, questions, tasks } from '../db/schema.js';
import { now as isoNow } from '../util.js';
import type { ActivityService } from './activity.js';
import { truncateSummary } from './changelog.js';
import type { Actor, ServiceContext } from './context.js';
import { nextCronRunIso } from './cron-due.js';
import type { MessagesService } from './messages.js';
import { orphanedTasks } from './orphaned.js';
import type { ProjectsService } from './projects.js';
import { findDuplicates } from './review-heuristics.js';
import { reviewCountsText } from './review-markdown.js';
import { scheduleRetryDelayMs } from './schedules.js';

export type ReviewService = ReturnType<typeof createReviewService>;

export interface ReviewConfig {
  /** Clock (default `new Date()`); injectable for tests. */
  clock?: () => Date;
}

/** What one scheduler tick did: reviews run, and the ones that failed (retried after a backoff or switched off). */
export interface ReviewRunResult {
  ran: Array<{ projectId: string; total: number; messageId: string | null }>;
  failed: Array<{ projectId: string; error: unknown; failures: number; disabled: boolean }>;
}

/** Parsed `PUT /review-settings` body (defaults applied). */
type SetReviewSettings = ReturnType<(typeof SetReviewSettingsInput)['parse']>;
type ReviewRow = typeof projectReviews.$inferSelect;

/** Sender name of the review's project messages (the server itself, neither an agent nor a user). */
export const REVIEW_MESSAGE_SENDER = 'AWM';

const DAY_MS = 86_400_000;
const LAST_ERROR_MAX = 500;
const { listMax, textMax, maxTasks } = REVIEW_LIMITS;
/** Statuses a task can be "open" in for the duplicate check (done and in review are finished work). */
const OPEN_STATUSES = ['todo', 'in_progress', 'blocked'] as const;

const errorText = (error: unknown): string => {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > LAST_ERROR_MAX ? `${text.slice(0, LAST_ERROR_MAX - 1)}…` : text;
};
const clip = (text: string) => truncateSummary(text.replace(/\s+/g, ' ').trim(), textMax);
const ageDays = (iso: string, nowMs: number) => Math.max(0, Math.floor((nowMs - Date.parse(iso)) / DAY_MS));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Board review (CONTRACT "Board review"): `build` runs deterministic heuristics over a project's board (read-only);
 * `getSettings` / `setSettings` / `clearSettings` keep its thresholds and own schedule; `runNow` and the scheduler's
 * `runDue` store the result, record `review.run` and post one project message (sender "AWM") when there are findings.
 * The server never changes tasks for a review: commenting and proposing is the `awm:board-review` agent's job.
 */
export function createReviewService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; projects: ProjectsService; messages: MessagesService },
  config: ReviewConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  const live = (projectId: string) =>
    and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), isNull(tasks.archivedAt));
  const getRow = (projectId: string): ReviewRow | null =>
    db.select().from(projectReviews).where(eq(projectReviews.projectId, projectId)).get() ?? null;

  const thresholdsOf = (row: ReviewRow | null): ReviewThresholds =>
    row
      ? {
          staleDays: row.staleDays,
          questionDays: row.questionDays,
          minSteps: row.minSteps,
          duplicateThreshold: row.duplicateThreshold,
        }
      : { ...DEFAULT_REVIEW_THRESHOLDS };

  // -- heuristics -------------------------------------------------------------------------------------------------

  /** In progress with no task activity for `staleDays` (one grouped query), not held by a stale agent (that is `orphaned`). */
  function staleInProgress(projectId: string, t: ReviewThresholds, nowMs: number): ReviewFinding[] {
    const cutoff = new Date(nowMs - t.staleDays * DAY_MS).toISOString();
    const last = sql<string>`coalesce(max(${activity.createdAt}), ${tasks.updatedAt})`;
    return db
      .select({ id: tasks.id, title: tasks.title, last })
      .from(tasks)
      .leftJoin(activity, eq(activity.taskId, tasks.id))
      .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(and(live(projectId), eq(tasks.status, 'in_progress'), isNull(agents.staleAt)))
      .groupBy(tasks.id)
      .having(sql`${last} < ${cutoff}`)
      .orderBy(asc(last), asc(tasks.id))
      .all()
      .map((r) => {
        const days = ageDays(r.last, nowMs);
        return {
          kind: 'stale_in_progress',
          taskId: r.id,
          title: clip(r.title),
          detail: `No activity for ${plural(days, 'day')}`,
          ageDays: days,
        };
      });
  }

  /** Todo with an empty description or fewer than `minSteps` live steps, oldest first. */
  function thinTodo(projectId: string, t: ReviewThresholds, nowMs: number): ReviewFinding[] {
    // Qualified by hand: drizzle renders a lone column unqualified, which the subquery would resolve to its own table.
    const steps = sql<number>`(SELECT count(*) FROM subtasks s WHERE s.task_id = "tasks"."id" AND s.deleted_at IS NULL)`;
    const out: ReviewFinding[] = [];
    for (const r of db
      .select({ id: tasks.id, title: tasks.title, description: tasks.description, createdAt: tasks.createdAt, steps })
      .from(tasks)
      .where(and(live(projectId), eq(tasks.status, 'todo')))
      .orderBy(asc(tasks.createdAt), asc(tasks.id))
      .all()) {
      const noDescription = !r.description?.trim();
      const fewSteps = r.steps < t.minSteps;
      if (!noDescription && !fewSteps) continue;
      const why = [
        noDescription ? 'no description' : null,
        fewSteps ? `${plural(r.steps, 'step')} (min ${t.minSteps})` : null,
      ].filter(Boolean);
      out.push({
        kind: 'thin_todo',
        taskId: r.id,
        title: clip(r.title),
        detail: clip(why.join(', ')),
        ageDays: ageDays(r.createdAt, nowMs),
      });
    }
    return out;
  }

  /** Near-duplicate titles among the newest open tasks, reported on the newer task of each pair. */
  function duplicateTitles(projectId: string, t: ReviewThresholds): ReviewFinding[] {
    const open = db
      .select({ id: tasks.id, title: tasks.title, createdAt: tasks.createdAt })
      .from(tasks)
      .where(and(live(projectId), inArray(tasks.status, [...OPEN_STATUSES])))
      .orderBy(sql`${tasks.createdAt} DESC`, sql`${tasks.id} DESC`)
      .limit(maxTasks)
      .all();
    const title = new Map(open.map((o) => [o.id, o.title]));
    return findDuplicates(open, t.duplicateThreshold, maxTasks).map((p) => {
      const other = title.get(p.otherTaskId) ?? '';
      return {
        kind: 'duplicate_title',
        taskId: p.taskId,
        title: clip(title.get(p.taskId) ?? ''),
        detail: clip(`Similar to "${other}" (${p.score.toFixed(2)})`),
        otherTaskId: p.otherTaskId,
        otherTitle: clip(other),
        score: p.score,
      };
    });
  }

  /** Held by a stale agent (the digest's orphaned section). */
  function orphaned(projectId: string, nowMs: number): { total: number; items: ReviewFinding[] } {
    const o = orphanedTasks(db, projectId, listMax);
    return {
      total: o.total,
      items: o.items.map((i) => ({
        kind: 'orphaned',
        taskId: i.taskId,
        title: clip(i.title),
        detail: clip(`Held by stale agent ${i.agentName}`),
        ageDays: ageDays(i.staleSince, nowMs),
      })),
    };
  }

  /** Open questions asked more than `questionDays` ago, oldest first. */
  function oldQuestions(
    projectId: string,
    t: ReviewThresholds,
    nowMs: number,
  ): { total: number; items: ReviewFinding[] } {
    const cutoff = new Date(nowMs - t.questionDays * DAY_MS).toISOString();
    const old = and(
      eq(questions.projectId, projectId),
      eq(questions.status, 'open'),
      lt(questions.createdAt, cutoff),
      live(projectId),
    );
    const total =
      db.select({ n: count() }).from(questions).innerJoin(tasks, eq(tasks.id, questions.taskId)).where(old).get()?.n ??
      0;
    const items = db
      .select({ taskId: tasks.id, title: tasks.title, question: questions.question, createdAt: questions.createdAt })
      .from(questions)
      .innerJoin(tasks, eq(tasks.id, questions.taskId))
      .where(old)
      .orderBy(asc(questions.createdAt), asc(questions.id))
      .limit(listMax)
      .all()
      .map(
        (q): ReviewFinding => ({
          kind: 'old_question',
          taskId: q.taskId,
          title: clip(q.title),
          detail: clip(`Unanswered: ${q.question}`),
          ageDays: ageDays(q.createdAt, nowMs),
        }),
      );
    return { total, items };
  }

  /** Milestones past their due date (before today, UTC) that still have open (not done) live tasks. */
  function overdueMilestones(projectId: string, nowMs: number): ReviewFinding[] {
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const openTasks = sql<number>`(SELECT count(*) FROM tasks t WHERE t.milestone_id = "milestones"."id" AND t.deleted_at IS NULL AND t.archived_at IS NULL AND t.status <> 'done')`;
    return db
      .select({ id: milestones.id, name: milestones.name, dueDate: milestones.dueDate, open: openTasks })
      .from(milestones)
      .where(and(eq(milestones.projectId, projectId), isNotNull(milestones.dueDate), lt(milestones.dueDate, today)))
      .orderBy(asc(milestones.dueDate), asc(milestones.name))
      .all()
      .filter((m) => m.open > 0)
      .map((m) => ({
        kind: 'overdue_milestone',
        taskId: null,
        milestoneId: m.id,
        title: clip(m.name),
        detail: `Due ${m.dueDate}, ${plural(m.open, 'open task')}`,
        ageDays: ageDays(`${m.dueDate}T00:00:00.000Z`, nowMs),
      }));
  }

  /** Adds `taskKey` (`<project key>-<number>`) after `taskId` on task findings; unchanged without a project key. */
  function withTaskKeys(projectKey: string | null | undefined, items: ReviewFinding[]): ReviewFinding[] {
    if (!projectKey) return items;
    const ids = [...new Set(items.flatMap((f) => (f.taskId ? [f.taskId] : [])))];
    if (ids.length === 0) return items;
    const numbers = new Map(
      db
        .select({ id: tasks.id, number: tasks.number })
        .from(tasks)
        .where(inArray(tasks.id, ids))
        .all()
        .map((r) => [r.id, r.number]),
    );
    return items.flatMap((f) => {
      const n = f.taskId ? numbers.get(f.taskId) : undefined;
      if (!f.taskId || n == null) return [f];
      const { taskId, ...rest } = f;
      return [{ taskId, taskKey: formatTaskKey(projectKey, n), ...rest }];
    });
  }

  /**
   * The report at `nowMs` with the stored thresholds (defaults without settings) overridden by `overrides`. Read-only,
   * one transaction. Live tasks only (archived and deleted ones are ignored); each kind lists at most
   * REVIEW_LIMITS.listMax findings, `counts` / `total` count all.
   */
  function build(
    projectId: string,
    overrides: Partial<ReviewThresholds> = {},
    nowMs: number = clock().getTime(),
  ): ReviewReport {
    const project = deps.projects.mustGet(projectId);
    const defined = Object.fromEntries(
      Object.entries(overrides).filter(([, v]) => v !== undefined),
    ) as Partial<ReviewThresholds>;
    return db.$client.transaction(() => {
      const t: ReviewThresholds = { ...thresholdsOf(getRow(projectId)), ...defined };
      const all = (items: ReviewFinding[]) => ({ total: items.length, items: items.slice(0, listMax) });
      const sections: Record<ReviewFindingKind, { total: number; items: ReviewFinding[] }> = {
        stale_in_progress: all(staleInProgress(projectId, t, nowMs)),
        thin_todo: all(thinTodo(projectId, t, nowMs)),
        duplicate_title: all(duplicateTitles(projectId, t)),
        orphaned: orphaned(projectId, nowMs),
        old_question: oldQuestions(projectId, t, nowMs),
        overdue_milestone: all(overdueMilestones(projectId, nowMs)),
      };
      const counts = Object.fromEntries(
        REVIEW_FINDING_KINDS.map((k) => [k, sections[k].total]),
      ) as ReviewReport['counts'];
      const total = REVIEW_FINDING_KINDS.reduce((n, k) => n + sections[k].total, 0);
      const items = withTaskKeys(
        project.key,
        REVIEW_FINDING_KINDS.flatMap((k) => sections[k].items),
      );
      return {
        project: { id: project.id, name: project.name },
        generatedAt: new Date(nowMs).toISOString(),
        settings: t,
        counts,
        total,
        findings: { total, items },
      };
    })();
  }

  // -- settings ---------------------------------------------------------------------------------------------------

  function toSettings(projectId: string, row: ReviewRow | null): ReviewSettings {
    if (!row) {
      return {
        projectId,
        enabled: false,
        cron: DEFAULT_REVIEW_CRON,
        timezone: DEFAULT_SCHEDULE_TIMEZONE,
        ...DEFAULT_REVIEW_THRESHOLDS,
        allowProposals: false,
        postMessage: true,
        lastRunAt: null,
        nextRunAt: null,
        lastResult: null,
        consecutiveFailures: 0,
        lastError: null,
        lastFailedAt: null,
        createdAt: null,
        updatedAt: null,
      };
    }
    return { ...row, lastResult: row.lastResult ?? null };
  }

  const emitChanged = (projectId: string) => {
    ctx.emit({ type: 'review.changed', projectId });
    ctx.emit({ type: 'project.changed', projectId });
  };

  /** The project's settings (defaults with `enabled: false` when none are stored). NotFoundError for an unknown project. */
  function getSettings(projectId: string): ReviewSettings {
    deps.projects.mustGet(projectId);
    return toSettings(projectId, getRow(projectId));
  }

  /**
   * Replaces the settings. An enabled schedule's first run is the next cron time after now; saving restarts the
   * failure streak (re-enables an auto-disabled review). An identical call is a no-op; a change records
   * `project.updated {changed: ['review']}`. The last run and its result are kept.
   */
  function setSettings(projectId: string, input: SetReviewSettings, actor?: Actor): ReviewSettings {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      const cur = getRow(projectId);
      const timezone = canonicalTimeZone(input.timezone ?? cur?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
      const fields = {
        enabled: input.enabled,
        cron: input.cron,
        timezone,
        staleDays: input.staleDays,
        questionDays: input.questionDays,
        minSteps: input.minSteps,
        duplicateThreshold: input.duplicateThreshold,
        allowProposals: input.allowProposals,
        postMessage: input.postMessage,
      };
      const stuck = cur !== null && cur.enabled && (cur.consecutiveFailures > 0 || cur.nextRunAt === null);
      const same =
        cur !== null && (Object.keys(fields) as Array<keyof typeof fields>).every((k) => cur[k] === fields[k]);
      if (same && !stuck) return toSettings(projectId, cur);
      const ts = isoNow();
      const nextRunAt = input.enabled ? nextCronRunIso(input.cron, clock(), timezone) : null;
      const row = db
        .insert(projectReviews)
        .values({ projectId, ...fields, nextRunAt, createdAt: ts, updatedAt: ts })
        .onConflictDoUpdate({
          target: projectReviews.projectId,
          set: { ...fields, nextRunAt, consecutiveFailures: 0, lastError: null, lastFailedAt: null, updatedAt: ts },
        })
        .returning()
        .get();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.updated',
        payload: { changed: ['review'] },
      });
      emitChanged(projectId);
      return toSettings(projectId, row);
    });
  }

  /** Back to the defaults: deletes the stored settings, schedule and last result (none stored = no-op). */
  function clearSettings(projectId: string, actor?: Actor): void {
    ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (db.delete(projectReviews).where(eq(projectReviews.projectId, projectId)).run().changes === 0) return;
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.updated',
        payload: { changed: ['review'] },
      });
      emitChanged(projectId);
    });
  }

  // -- runs -------------------------------------------------------------------------------------------------------

  /** One run inside the caller's transaction: build, store, message, activity, event. */
  function runIn(projectId: string, at: Date, scheduleRun: 'auto' | 'manual', actor?: Actor): RunReviewResult {
    const report = build(projectId, {}, at.getTime());
    const cur = getRow(projectId);
    const ts = isoNow();
    const iso = at.toISOString();
    if (cur) {
      db.update(projectReviews)
        .set({ lastRunAt: iso, lastResult: report, updatedAt: ts })
        .where(eq(projectReviews.projectId, projectId))
        .run();
    } else {
      // "Run now" without settings stores the defaults (schedule off) to keep the result.
      db.insert(projectReviews)
        .values({
          projectId,
          cron: DEFAULT_REVIEW_CRON,
          timezone: DEFAULT_SCHEDULE_TIMEZONE,
          lastRunAt: iso,
          lastResult: report,
          createdAt: ts,
          updatedAt: ts,
        })
        .run();
    }
    const postMessage = cur?.postMessage ?? true;
    const messageId =
      postMessage && report.total > 0
        ? deps.messages.post(
            {
              projectId,
              text: `Board review: ${plural(report.total, 'finding')} (${reviewCountsText(report)}). See Settings → Board review, or run the awm:board-review agent.`,
            },
            undefined,
            { systemName: REVIEW_MESSAGE_SENDER },
          ).id
        : null;
    deps.activity.record({
      projectId,
      agentId: scheduleRun === 'auto' ? null : actor?.agentId,
      type: 'review.run',
      payload: { total: report.total, counts: report.counts, scheduleRun, messageId },
    });
    ctx.emit({ type: 'review.changed', projectId });
    return { report, messageId };
  }

  /** "Run now": runs the review with the stored thresholds, stores the result and posts the message. Schedule untouched. */
  function runNow(projectId: string, actor?: Actor): RunReviewResult {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      return runIn(projectId, clock(), 'manual', actor);
    });
  }

  /**
   * Bookkeeping of a failed scheduled run (its own transaction, after the run's was rolled back): counts the failure
   * and, at SCHEDULE_AUTO_DISABLE_AFTER in a row, switches the schedule off (`nextRunAt` null; saving the settings
   * again re-enables) with activity `review.disabled {failures, error}`. Never throws.
   */
  function recordFailure(projectId: string, at: Date, error: unknown): { failures: number; disabled: boolean } {
    try {
      return ctx.mutate(() => {
        const cur = getRow(projectId);
        if (!cur) return { failures: 0, disabled: false };
        const failures = cur.consecutiveFailures + 1;
        const disabled = cur.nextRunAt !== null && failures >= SCHEDULE_AUTO_DISABLE_AFTER;
        const lastError = errorText(error);
        db.update(projectReviews)
          .set({
            consecutiveFailures: failures,
            lastError,
            lastFailedAt: at.toISOString(),
            ...(disabled ? { nextRunAt: null, updatedAt: isoNow() } : {}),
          })
          .where(eq(projectReviews.projectId, projectId))
          .run();
        if (disabled)
          deps.activity.record({
            projectId,
            agentId: null,
            type: 'review.disabled',
            payload: { failures, error: lastError },
          });
        ctx.emit({ type: 'review.changed', projectId });
        return { failures, disabled };
      });
    } catch {
      return { failures: 0, disabled: false };
    }
  }

  /**
   * Scheduler job: runs the review of every enabled project whose `nextRunAt` has passed (after downtime one
   * catch-up run, not one per missed time) and moves `nextRunAt` past `at` in the same transaction. A failure is
   * rolled back and retried after a backoff (1 min doubling to 1 h; the 10th in a row switches the schedule off).
   */
  function runDue(at: Date = clock()): ReviewRunResult {
    const iso = at.toISOString();
    const atMs = at.getTime();
    const backingOff = (r: Pick<ReviewRow, 'consecutiveFailures' | 'lastFailedAt'>) =>
      r.consecutiveFailures > 0 &&
      r.lastFailedAt !== null &&
      Date.parse(r.lastFailedAt) + scheduleRetryDelayMs(r.consecutiveFailures) > atMs;
    const due = db
      .select({
        projectId: projectReviews.projectId,
        consecutiveFailures: projectReviews.consecutiveFailures,
        lastFailedAt: projectReviews.lastFailedAt,
      })
      .from(projectReviews)
      .where(
        and(eq(projectReviews.enabled, true), isNotNull(projectReviews.nextRunAt), lte(projectReviews.nextRunAt, iso)),
      )
      .orderBy(asc(projectReviews.nextRunAt), asc(projectReviews.projectId))
      .all()
      .filter((r) => !backingOff(r));
    const result: ReviewRunResult = { ran: [], failed: [] };
    for (const { projectId } of due) {
      try {
        const done = ctx.mutate(() => {
          // Re-read in the write transaction: another process may have run, changed or removed it meanwhile.
          const cur = getRow(projectId);
          if (!cur || !cur.enabled || cur.nextRunAt === null || cur.nextRunAt > iso || backingOff(cur)) return null;
          const run = runIn(projectId, at, 'auto');
          db.update(projectReviews)
            .set({
              nextRunAt: nextCronRunIso(cur.cron, at, cur.timezone),
              consecutiveFailures: 0,
              lastError: null,
              lastFailedAt: null,
            })
            .where(eq(projectReviews.projectId, projectId))
            .run();
          return run;
        });
        if (done) result.ran.push({ projectId, total: done.report.total, messageId: done.messageId });
      } catch (error) {
        result.failed.push({ projectId, error, ...recordFailure(projectId, at, error) });
      }
    }
    return result;
  }

  /** True when the project has stored review settings (the digest embeds the review then). */
  const hasSettings = (projectId: string): boolean => getRow(projectId) !== null;

  return { build, getSettings, setSettings, clearSettings, runNow, runDue, hasSettings };
}
