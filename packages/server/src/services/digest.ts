import {
  CHANGES_LIMITS,
  canonicalTimeZone,
  DEFAULT_SCHEDULE_TIMEZONE,
  DIGEST_LIMITS,
  type DigestNotice,
  type DigestRecipient,
  daysBetween,
  effortCostUsd,
  notifyPath,
  type ProjectChanges,
  type ProjectDigest,
  type ProjectDigestSettings,
  priceForModel,
  resolveChangelogRange,
  SCHEDULE_AUTO_DISABLE_AFTER,
  type SendDigestInput,
  type SetProjectDigestInput,
  STATUSES,
  utcDay,
  type WebhookDelivery,
} from '@awm/shared';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  notLike,
  sql,
} from 'drizzle-orm';
import {
  activity,
  agents,
  noteEntries,
  projectDigestNotices,
  projectDigests,
  questions,
  subtasks,
  tasks,
  users,
  webhooks,
} from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { now as isoNow } from '../util.js';
import type { DigestDeliveryData } from '../webhooks/envelope.js';
import type { ActivityService } from './activity.js';
import type { ChangelogService } from './changelog.js';
import { noteSummary, truncateSummary } from './changelog.js';
import type { Actor, ServiceContext } from './context.js';
import { latestRunUpTo, nextCronRunIso } from './cron-due.js';
import { renderDigestMarkdown } from './digest-markdown.js';
import type { MailService } from './mail.js';
import { getModelPrices } from './model-prices.js';
import type { NotificationRouter, Recipient } from './notifications.js';
import { orphanedTasks } from './orphaned.js';
import type { ProjectsService } from './projects.js';
import type { ReviewService } from './review.js';
import { scheduleRetryDelayMs } from './schedules.js';
import { daysLeftUtc, type SprintsService } from './sprints.js';
import { parseSummary } from './task-queries.js';
import type { WebhooksService } from './webhooks.js';

export type DigestService = ReturnType<typeof createDigestService>;

export interface DigestConfig {
  /** Clock (default `new Date()`); injectable for tests. */
  clock?: () => Date;
  /** Whether SMTP is configured (CONTRACT "Email"); false (default) = the digest queues no mails. */
  mailEnabled?: () => boolean;
}

/** One digest the scheduler delivered, skipped or could not produce (retried on the next tick). */
export interface DigestRunResult {
  /** Queued to the project's digest webhook. */
  sent: Array<{ projectId: string; webhookId: string; deliveryId: string }>;
  /** Queued as mails to the users who opted in (`projectDigest` on the `email` channel); one entry per project. */
  mailed: Array<{ projectId: string; deliveryIds: string[] }>;
  skipped: Array<{ projectId: string; reason: string }>;
  failed: Array<{ projectId: string; error: unknown; failures: number; disabled: boolean }>;
}

type DigestRow = typeof projectDigests.$inferSelect;

const DAY_MS = 86_400_000;
const LAST_ERROR_MAX = 500;
const errorText = (error: unknown): string => {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > LAST_ERROR_MAX ? `${text.slice(0, LAST_ERROR_MAX - 1)}…` : text;
};
const { listMax, textMax } = DIGEST_LIMITS;
/** Exclusive upper bound of the window: a date-only `until` is the start of the next UTC day, else the instant. */
const exclusiveUntil = (until: string): string =>
  /^\d{4}-\d{2}-\d{2}$/.test(until)
    ? new Date(Date.parse(`${until}T00:00:00.000Z`) + DAY_MS).toISOString()
    : new Date(until).toISOString();
const clip = (text: string | null | undefined): string | null => {
  const t = text?.replace(/\s+/g, ' ').trim();
  return t ? truncateSummary(t, textMax) : null;
};

/** The structured digest's delivery payload: window, headline counts and the Markdown text. */
export function digestDeliveryData(d: ProjectDigest): DigestDeliveryData {
  return {
    since: d.since,
    until: d.until,
    counts: {
      closed: d.closed.total,
      opened: d.opened.total,
      blocked: d.blocked.total,
      openQuestions: d.questions.total,
      orphaned: d.orphaned.total,
      inReview: d.inReview.total,
      overdue: d.overdue.total,
      reviewFindings: d.review?.total ?? 0,
    },
    markdown: renderDigestMarkdown(d),
  };
}

/**
 * Periodic project digest (CONTRACT "Project digest"): `build` reads the report (no writes), `getSettings` /
 * `setSettings` / `clearSettings` keep the project's schedule, `sendNow` and `runDue` queue it as a `project.digest`
 * delivery in the webhook outbox. `runDue` follows the recurring-tasks pattern: claim the due row, advance
 * `nextRunAt` in the same IMMEDIATE transaction, one catch-up digest after downtime, events published after commit.
 */
export function createDigestService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    projects: ProjectsService;
    changelog: ChangelogService;
    webhooks: WebhooksService;
    review: Pick<ReviewService, 'build' | 'hasSettings'>;
    sprints: SprintsService;
    notifications: Pick<NotificationRouter, 'resolve'>;
    mail: Pick<MailService, 'enqueueDigest'>;
  },
  config: DigestConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());
  const mailEnabled = config.mailEnabled ?? (() => false);

  const live = (projectId: string) =>
    and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), isNull(tasks.archivedAt));

  /**
   * The report for the half-open window `[since, until)` (date-only bounds are whole UTC days: a date-only `until`
   * is the start of the next day; defaults: until = now, since = until - 7 days), so consecutive scheduled windows
   * never share an instant. Window sections (closed, opened, agents) come from the activity-based history; blocked, questions,
   * orphaned and overdue are the board's state at `nowMs`.
   */
  function build(
    projectId: string,
    q: { since?: string; until?: string } = {},
    nowMs: number = clock().getTime(),
  ): ProjectDigest {
    const project = deps.projects.mustGet(projectId);
    const range = resolveChangelogRange(q.since, undefined);
    const until = q.until ? exclusiveUntil(q.until) : new Date(nowMs).toISOString();
    const since = range.since ?? new Date(Date.parse(until) - DIGEST_LIMITS.defaultDays * DAY_MS).toISOString();
    if (since > until) throw new InvalidInputError('since must not be after until');

    return db.$client.transaction(() => {
      // changelog.build keeps both ends; the digest window excludes `until`.
      const closedAll = deps.changelog
        .build(projectId, { since, until, includeArchived: true }, nowMs)
        .entries.filter((e) => e.completedAt < until);
      const closed = {
        total: closedAll.length,
        items: closedAll.slice(0, listMax).map((e) => ({
          taskId: e.taskId,
          title: e.title,
          completedAt: e.completedAt,
          completedBy: e.completedBy,
          summary: clip(e.summary),
          remaining: clip(e.remaining) ?? '',
          commits: e.commits.length,
        })),
      };

      const createdIn = and(
        eq(tasks.projectId, projectId),
        isNull(tasks.deletedAt),
        gte(tasks.createdAt, since),
        lt(tasks.createdAt, until),
      );
      const opened = {
        total: db.select({ n: count() }).from(tasks).where(createdIn).get()?.n ?? 0,
        items: db
          .select({ taskId: tasks.id, title: tasks.title, status: tasks.status, createdAt: tasks.createdAt })
          .from(tasks)
          .where(createdIn)
          .orderBy(desc(tasks.createdAt), desc(sql`${tasks}.rowid`))
          .limit(listMax)
          .all(),
      };

      const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as ProjectDigest['statusCounts'];
      for (const r of db
        .select({ status: tasks.status, n: count() })
        .from(tasks)
        .where(live(projectId))
        .groupBy(tasks.status)
        .all()) {
        statusCounts[r.status] = r.n;
      }

      return {
        project: { id: project.id, name: project.name },
        since,
        until,
        generatedAt: new Date(nowMs).toISOString(),
        costUsd: costSection(projectId, since, until),
        statusCounts,
        closed,
        opened,
        blocked: blockedSection(projectId),
        questions: questionsSection(projectId),
        inReview: inReviewSection(projectId),
        orphaned: orphanedSection(projectId),
        overdue: overdueSection(projectId, nowMs),
        ...sprintSections(projectId, since, until, nowMs),
        agents: agentsSection(projectId, since, until, closedAll),
        // The live board review, only for projects that configured one (CONTRACT "Board review").
        review: deps.review.hasSettings(projectId) ? deps.review.build(projectId, {}, nowMs) : null,
      };
    })();
  }

  /** USD of the live subtask effort measured in `[since, until)` (4 decimals); null when none is priced. */
  function costSection(projectId: string, since: string, until: string): number | null {
    const prices = getModelPrices().prices;
    const rows = db
      .select({ effort: subtasks.effort })
      .from(subtasks)
      .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
      .where(and(live(projectId), isNull(subtasks.deletedAt), isNotNull(subtasks.effort)))
      .all();
    let total = 0;
    let priced = 0;
    for (const { effort } of rows) {
      if (!effort || effort.measuredAt < since || effort.measuredAt >= until) continue;
      const p = priceForModel(prices, effort.model);
      if (!p) continue;
      total += effortCostUsd(effort, p.price);
      priced++;
    }
    return priced > 0 ? Math.round(total * 10_000) / 10_000 : null;
  }

  /** Active sprint now and the sprints completed in `[since, until)` (CONTRACT "Project digest"). */
  function sprintSections(
    projectId: string,
    since: string,
    until: string,
    nowMs: number,
  ): Pick<ProjectDigest, 'activeSprint' | 'completedSprints'> {
    const all = deps.sprints.list(projectId);
    const active = all.find((s) => s.state === 'active');
    // `list` orders completed sprints newest first.
    const done = all.filter(
      (s) =>
        s.state === 'completed' && s.completedAt && s.completedAt >= since && s.completedAt < until && s.completedStats,
    );
    return {
      activeSprint: active
        ? {
            name: active.name,
            startDate: active.startDate,
            endDate: active.endDate,
            daysLeft: daysLeftUtc(active.endDate, nowMs),
            stats: active.stats,
          }
        : null,
      completedSprints: {
        total: done.length,
        items: done
          .slice(0, listMax)
          .map((s) => ({ name: s.name, completedAt: s.completedAt!, stats: s.completedStats! })),
      },
    };
  }

  function blockedSection(projectId: string): ProjectDigest['blocked'] {
    const blockedTasks = and(live(projectId), eq(tasks.status, 'blocked'));
    // A step of a finished task (done, or in review: the agent submitted it) is not blocking anyone.
    const blockedSteps = and(
      live(projectId),
      isNull(subtasks.deletedAt),
      eq(subtasks.status, 'blocked'),
      notInArray(tasks.status, ['done', 'in_review']),
    );
    const total =
      (db.select({ n: count() }).from(tasks).where(blockedTasks).get()?.n ?? 0) +
      (db
        .select({ n: count() })
        .from(subtasks)
        .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
        .where(blockedSteps)
        .get()?.n ?? 0);
    // At most listMax of each kind are read; blocked tasks come first, then steps.
    const picked = [
      ...db
        .select({ id: tasks.id, title: tasks.title, notes: tasks.notes, agentName: agents.name })
        .from(tasks)
        .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
        .where(blockedTasks)
        .orderBy(desc(tasks.updatedAt), asc(tasks.id))
        .limit(listMax)
        .all()
        .map((t) => ({
          taskId: t.id,
          subtaskId: null as string | null,
          title: t.title,
          taskTitle: t.title,
          agentName: t.agentName,
          notes: t.notes,
        })),
      ...db
        .select({
          id: subtasks.id,
          taskId: tasks.id,
          title: subtasks.title,
          notes: subtasks.notes,
          taskTitle: tasks.title,
          agentName: agents.name,
        })
        .from(subtasks)
        .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
        .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
        .where(blockedSteps)
        .orderBy(desc(subtasks.updatedAt), asc(subtasks.id))
        .limit(listMax)
        .all()
        .map((s) => ({
          taskId: s.taskId,
          subtaskId: s.id as string | null,
          title: s.title,
          taskTitle: s.taskTitle,
          agentName: s.agentName,
          notes: s.notes,
        })),
    ].slice(0, listMax);
    return {
      total,
      items: picked.map(({ notes, ...i }) => {
        // Reason = the newest note on the blocked target (note entries, else the legacy notes scratchpad).
        const newest = db
          .select({ body: noteEntries.body })
          .from(noteEntries)
          .where(
            i.subtaskId
              ? eq(noteEntries.subtaskId, i.subtaskId)
              : and(eq(noteEntries.taskId, i.taskId), isNull(noteEntries.subtaskId)),
          )
          .orderBy(desc(noteEntries.createdAt), desc(sql`${noteEntries}.rowid`))
          .limit(1)
          .get();
        return { ...i, reason: clip(noteSummary(newest?.body, notes)) };
      }),
    };
  }

  function questionsSection(projectId: string): ProjectDigest['questions'] {
    const open = and(eq(questions.projectId, projectId), eq(questions.status, 'open'), isNull(tasks.deletedAt));
    return {
      total:
        db.select({ n: count() }).from(questions).innerJoin(tasks, eq(tasks.id, questions.taskId)).where(open).get()
          ?.n ?? 0,
      items: db
        .select({
          questionId: questions.id,
          taskId: tasks.id,
          taskTitle: tasks.title,
          question: questions.question,
          askedBy: agents.name,
          askedAt: questions.createdAt,
        })
        .from(questions)
        .innerJoin(tasks, eq(tasks.id, questions.taskId))
        .leftJoin(agents, eq(agents.id, questions.askedByAgentId))
        .where(open)
        .orderBy(asc(questions.createdAt), asc(questions.id))
        .limit(listMax)
        .all()
        .map((q) => ({ ...q, question: clip(q.question) ?? '' })),
    };
  }

  /**
   * Tasks in review now (CONTRACT "Review gate"), longest waiting first. Waiting since = the task's latest move to
   * `in_review` in the activity log (a status change, or a creation in review), else `updatedAt` (no such row).
   */
  function inReviewSection(projectId: string): ProjectDigest['inReview'] {
    const waiting = and(live(projectId), eq(tasks.status, 'in_review'));
    const since = sql<string>`coalesce((
      SELECT max(a.created_at) FROM ${activity} a
      WHERE a.task_id = ${tasks.id} AND a.subtask_id IS NULL AND (
        (a.type = 'task.status_changed' AND json_extract(a.payload, '$.to') = 'in_review')
        OR (a.type = 'task.created' AND json_extract(a.payload, '$.status') = 'in_review'))
    ), ${tasks.updatedAt})`;
    return {
      total: db.select({ n: count() }).from(tasks).where(waiting).get()?.n ?? 0,
      items: db
        .select({
          taskId: tasks.id,
          title: tasks.title,
          agentName: agents.name,
          summary: tasks.summary,
          updatedAt: tasks.updatedAt,
          waitingSince: since,
        })
        .from(tasks)
        .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
        .where(waiting)
        .orderBy(asc(since), asc(tasks.id))
        .limit(listMax)
        .all()
        .map((t) => ({ ...t, summary: clip(parseSummary(t.summary)?.changed) })),
    };
  }

  const orphanedSection = (projectId: string): ProjectDigest['orphaned'] => orphanedTasks(db, projectId, listMax);

  function overdueSection(projectId: string, nowMs: number): ProjectDigest['overdue'] {
    const today = utcDay(nowMs);
    const overdue = and(live(projectId), ne(tasks.status, 'done'), isNotNull(tasks.dueDate), lt(tasks.dueDate, today));
    return {
      total: db.select({ n: count() }).from(tasks).where(overdue).get()?.n ?? 0,
      items: db
        .select({ taskId: tasks.id, title: tasks.title, dueDate: tasks.dueDate, agentName: agents.name })
        .from(tasks)
        .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
        .where(overdue)
        .orderBy(asc(tasks.dueDate), asc(tasks.id))
        .limit(listMax)
        .all()
        .map((o) => ({ ...o, dueDate: o.dueDate!, daysOverdue: daysBetween(o.dueDate!, today) })),
    };
  }

  function agentsSection(
    projectId: string,
    since: string,
    until: string,
    closed: Array<{ completedBy: string | null }>,
  ): ProjectDigest['agents'] {
    const inWindow = and(
      eq(activity.projectId, projectId),
      isNotNull(activity.agentId),
      notLike(activity.type, 'agent.%'),
      gte(activity.createdAt, since),
      lt(activity.createdAt, until),
    );
    const rows = db
      .select({ agentId: activity.agentId, name: sql<string>`max(${activity.agentName})`, changes: count() })
      .from(activity)
      .where(inWindow)
      .groupBy(activity.agentId)
      .all();
    const commits = new Map<string, number>();
    for (const r of db
      .select({ agentId: activity.agentId, payload: activity.payload })
      .from(activity)
      .where(and(inWindow, eq(activity.type, 'links.changed')))
      .all()) {
      const added = (r.payload.added as { commits?: unknown } | undefined)?.commits;
      if (Array.isArray(added)) commits.set(r.agentId!, (commits.get(r.agentId!) ?? 0) + added.length);
    }
    const closedBy = new Map<string, number>();
    for (const c of closed) if (c.completedBy) closedBy.set(c.completedBy, (closedBy.get(c.completedBy) ?? 0) + 1);
    const active = rows.map((r) => ({
      agentId: r.agentId!,
      name: r.name ?? r.agentId!,
      changes: r.changes,
      tasksClosed: closedBy.get(r.name ?? '') ?? 0,
      commits: commits.get(r.agentId!) ?? 0,
    }));
    // Credited without activity in the window (review gate: submitted before it, approved by the human inside it).
    const seen = new Set(active.map((a) => a.name));
    const idle = [...closedBy.keys()].filter((name) => !seen.has(name));
    const credited =
      idle.length === 0
        ? []
        : db
            .select({ agentId: agents.id, name: agents.name })
            .from(agents)
            .where(and(eq(agents.projectId, projectId), inArray(agents.name, idle)))
            .all()
            .map((a) => ({
              agentId: a.agentId,
              name: a.name,
              changes: 0,
              tasksClosed: closedBy.get(a.name) ?? 0,
              commits: 0,
            }));
    const all = [...active, ...credited].sort((a, b) => b.changes - a.changes || a.name.localeCompare(b.name));
    return { total: all.length, items: all.slice(0, listMax) };
  }

  // -- settings ---------------------------------------------------------------------------------------------------

  const getRow = (projectId: string): DigestRow | null =>
    db.select().from(projectDigests).where(eq(projectDigests.projectId, projectId)).get() ?? null;

  function toSettings(row: DigestRow): ProjectDigestSettings {
    const hook = db.select({ name: webhooks.name }).from(webhooks).where(eq(webhooks.id, row.webhookId)).get();
    const webhookName = hook?.name ?? row.webhookId;
    // Users the mailer would skip (no address, deactivated) are left out, like `mail.enqueueDigest` does.
    const mailed = mailRecipients(row.projectId);
    const reachable = new Set(
      mailed.length === 0
        ? []
        : db
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                inArray(
                  users.id,
                  mailed.map((r) => r.userId),
                ),
                isNotNull(users.email),
                ne(users.email, ''),
                isNull(users.deactivatedAt),
              ),
            )
            .all()
            .map((u) => u.id),
    );
    const recipients: DigestRecipient[] = [
      { kind: 'webhook', id: row.webhookId, name: webhookName },
      ...mailed
        .filter((r) => reachable.has(r.userId))
        .map((r): DigestRecipient => ({ kind: 'user', id: r.userId, name: r.userName })),
    ];
    return { ...row, webhookName, recipients };
  }

  /** The webhook, which must belong to `projectId` (NotFoundError / InvalidInputError otherwise). */
  function mustOwnWebhook(projectId: string, webhookId: string) {
    const hook = deps.webhooks.mustGet(webhookId);
    if (hook.projectId !== projectId) throw new InvalidInputError('The webhook belongs to another project');
    return hook;
  }

  const emitProject = (projectId: string) => ctx.emit({ type: 'project.changed', projectId });

  /** Throws NotFoundError for an unknown project; null = no digest schedule (disabled). */
  function getSettings(projectId: string): ProjectDigestSettings | null {
    deps.projects.mustGet(projectId);
    const row = getRow(projectId);
    return row ? toSettings(row) : null;
  }

  /** The "turned off because its webhook was deleted" notice, until dismissed or the schedule is saved; null = none. */
  function getNotice(projectId: string): DigestNotice | null {
    deps.projects.mustGet(projectId);
    const row = db.select().from(projectDigestNotices).where(eq(projectDigestNotices.projectId, projectId)).get();
    return row ? { reason: 'webhook_deleted', webhookName: row.webhookName, createdAt: row.createdAt } : null;
  }

  /** Dismisses the notice (none = no-op). */
  function dismissNotice(projectId: string): void {
    ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (db.delete(projectDigestNotices).where(eq(projectDigestNotices.projectId, projectId)).run().changes > 0)
        emitProject(projectId);
    });
  }

  /**
   * Creates or replaces the schedule. The webhook must belong to the project (InvalidInputError). A new schedule
   * starts its first window now (`lastRunAt`); changing an existing one keeps the window. An identical call is a
   * no-op; a change records `project.updated {changed: ['digest']}`.
   */
  function setSettings(projectId: string, input: SetProjectDigestInput, actor?: Actor): ProjectDigestSettings {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      mustOwnWebhook(projectId, input.webhookId);
      db.delete(projectDigestNotices).where(eq(projectDigestNotices.projectId, projectId)).run();
      const cur = getRow(projectId);
      const timezone = canonicalTimeZone(input.timezone ?? cur?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
      const at = clock();
      const stuck = cur !== null && (cur.consecutiveFailures > 0 || cur.nextRunAt === null);
      if (cur && !stuck && cur.cron === input.cron && cur.timezone === timezone && cur.webhookId === input.webhookId)
        return toSettings(cur);
      const ts = isoNow();
      const nextRunAt = nextCronRunIso(input.cron, at, timezone);
      const row = db
        .insert(projectDigests)
        .values({
          projectId,
          cron: input.cron,
          timezone,
          webhookId: input.webhookId,
          lastRunAt: at.toISOString(),
          nextRunAt,
          createdAt: ts,
          updatedAt: ts,
        })
        .onConflictDoUpdate({
          target: projectDigests.projectId,
          // Saving also restarts the failure streak (re-enables an auto-disabled digest).
          set: {
            cron: input.cron,
            timezone,
            webhookId: input.webhookId,
            nextRunAt,
            consecutiveFailures: 0,
            lastError: null,
            lastFailedAt: null,
            updatedAt: ts,
          },
        })
        .returning()
        .get();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.updated',
        payload: { changed: ['digest'] },
      });
      emitProject(projectId);
      return toSettings(row);
    });
  }

  /** Disables the digest (no row = no-op). */
  function clearSettings(projectId: string, actor?: Actor): void {
    ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (db.delete(projectDigests).where(eq(projectDigests.projectId, projectId)).run().changes === 0) return;
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'project.updated',
        payload: { changed: ['digest'] },
      });
      emitProject(projectId);
    });
  }

  // -- delivery ---------------------------------------------------------------------------------------------------

  /**
   * Users who get the digest by email: the router's recipients of the `projectDigest` pseudo-kind (their settings,
   * project overrides, mute and project access) with `email` among their channels. None while SMTP is off.
   */
  function mailRecipients(projectId: string): Recipient[] {
    if (!mailEnabled()) return [];
    const name = deps.projects.mustGet(projectId).name;
    return deps.notifications
      .resolve({
        kind: 'projectDigest',
        projectId,
        taskId: null,
        actor: { agentId: null, agentName: null, userId: null, userName: null },
        title: `Project digest: ${name}`,
        body: '',
        url: notifyPath(projectId),
        tag: `awm-digest-${projectId}`,
      })
      .filter((r) => r.channels.includes('email'));
  }

  /** Queues the built digest for each user (inside the caller's transaction); the ids of the rows written. */
  function enqueueMails(userIds: string[], projectId: string, digest: ProjectDigest): string[] {
    const ids: string[] = [];
    for (const userId of userIds) {
      const row = deps.mail.enqueueDigest(userId, projectId, digest);
      if (row) ids.push(row.id);
    }
    return ids;
  }

  /**
   * "Send now": builds the report for the window and queues a `project.digest` delivery to the webhook (default: the
   * configured one; ConflictError when there is none or the webhook is disabled). Unless `email: false`, the same
   * report is also mailed to the users who opted in (`projectDigest` on `email`; only with SMTP on). Does not touch
   * the schedule.
   */
  function sendNow(
    projectId: string,
    input: Pick<SendDigestInput, 'webhookId' | 'since' | 'until' | 'email'> = {},
  ): WebhookDelivery {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      const webhookId = input.webhookId ?? getRow(projectId)?.webhookId;
      if (!webhookId)
        throw new ConflictError('No digest webhook configured; pass webhookId or set the digest schedule first');
      mustOwnWebhook(projectId, webhookId);
      const digest = build(projectId, input);
      const delivery = deps.webhooks.enqueueDigest(webhookId, digestDeliveryData(digest));
      if (input.email !== false)
        enqueueMails(
          mailRecipients(projectId).map((r) => r.userId),
          projectId,
          digest,
        );
      return delivery;
    });
  }

  /**
   * Bookkeeping of a failed scheduled digest (its own transaction, after the run's was rolled back): counts the
   * failure and, at SCHEDULE_AUTO_DISABLE_AFTER in a row, switches the schedule off (`nextRunAt` null; the settings
   * stay, saving them again re-enables) with activity `digest.disabled {failures, error}`. Never throws.
   */
  function recordFailure(projectId: string, at: Date, error: unknown): { failures: number; disabled: boolean } {
    try {
      return ctx.mutate(() => {
        const cur = getRow(projectId);
        if (!cur) return { failures: 0, disabled: false };
        const failures = cur.consecutiveFailures + 1;
        const disabled = cur.nextRunAt !== null && failures >= SCHEDULE_AUTO_DISABLE_AFTER;
        const lastError = errorText(error);
        db.update(projectDigests)
          .set({
            consecutiveFailures: failures,
            lastError,
            lastFailedAt: at.toISOString(),
            ...(disabled ? { nextRunAt: null, updatedAt: isoNow() } : {}),
          })
          .where(eq(projectDigests.projectId, projectId))
          .run();
        if (disabled)
          deps.activity.record({
            projectId,
            agentId: null,
            type: 'digest.disabled',
            payload: { failures, error: lastError },
          });
        emitProject(projectId);
        return { failures, disabled };
      });
    } catch {
      return { failures: 0, disabled: false };
    }
  }

  /**
   * Scheduler job: for every project whose `nextRunAt` has passed, queues one digest (after downtime one catch-up,
   * not one per missed run) covering `lastRunAt` to the due run, then moves `nextRunAt` past `at` in the same
   * transaction. The same report is mailed to the users who opted in (`projectDigest` on `email`, SMTP on). A
   * disabled webhook gets nothing; the run counts as skipped only when no mail went out either (the schedule still
   * advances). A failure is reported, rolled back and retried
   * after a backoff (1 min doubling to 1 h; the 10th in a row switches the digest off); the other projects still run.
   */
  function runDue(at: Date = clock()): DigestRunResult {
    const iso = at.toISOString();
    const atMs = at.getTime();
    /** A failing digest waits for its backoff (same delays as recurring schedules). */
    const backingOff = (r: Pick<DigestRow, 'consecutiveFailures' | 'lastFailedAt'>) =>
      r.consecutiveFailures > 0 &&
      r.lastFailedAt !== null &&
      Date.parse(r.lastFailedAt) + scheduleRetryDelayMs(r.consecutiveFailures) > atMs;
    const due = db
      .select({
        projectId: projectDigests.projectId,
        consecutiveFailures: projectDigests.consecutiveFailures,
        lastFailedAt: projectDigests.lastFailedAt,
      })
      .from(projectDigests)
      .where(and(isNotNull(projectDigests.nextRunAt), lte(projectDigests.nextRunAt, iso)))
      .orderBy(asc(projectDigests.nextRunAt), asc(projectDigests.projectId))
      .all()
      .filter((r) => !backingOff(r));
    const result: DigestRunResult = { sent: [], mailed: [], skipped: [], failed: [] };
    for (const { projectId } of due) {
      try {
        ctx.mutate(() => {
          // Re-read in the write transaction: another process may have run or removed it meanwhile.
          const cur = getRow(projectId);
          if (!cur || cur.nextRunAt === null || cur.nextRunAt > iso || backingOff(cur)) return;
          const date = latestRunUpTo(cur, at);
          const hook = db
            .select({ enabled: webhooks.enabled })
            .from(webhooks)
            .where(eq(webhooks.id, cur.webhookId))
            .get();
          if (!hook) throw new NotFoundError('Webhook', cur.webhookId);
          const mailTo = mailRecipients(projectId).map((r) => r.userId);
          if (hook.enabled || mailTo.length > 0) {
            const since =
              cur.lastRunAt < date.toISOString()
                ? cur.lastRunAt
                : new Date(date.getTime() - DIGEST_LIMITS.defaultDays * DAY_MS).toISOString();
            // One build for both deliveries.
            const digest = build(projectId, { since, until: date.toISOString() }, at.getTime());
            if (hook.enabled) {
              const delivery = deps.webhooks.enqueueDigest(cur.webhookId, digestDeliveryData(digest));
              result.sent.push({ projectId, webhookId: cur.webhookId, deliveryId: delivery.id });
            }
            const deliveryIds = enqueueMails(mailTo, projectId, digest);
            if (deliveryIds.length > 0) result.mailed.push({ projectId, deliveryIds });
            else if (!hook.enabled) result.skipped.push({ projectId, reason: 'webhook disabled' });
          } else {
            result.skipped.push({ projectId, reason: 'webhook disabled' });
          }
          db.update(projectDigests)
            .set({
              lastRunAt: date.toISOString(),
              nextRunAt: nextCronRunIso(cur.cron, at, cur.timezone),
              consecutiveFailures: 0,
              lastError: null,
              lastFailedAt: null,
              updatedAt: isoNow(),
            })
            .where(eq(projectDigests.projectId, projectId))
            .run();
          emitProject(projectId);
        });
      } catch (error) {
        // The transaction rolled back: drop what this attempt had reported.
        result.sent = result.sent.filter((s) => s.projectId !== projectId);
        result.mailed = result.mailed.filter((m) => m.projectId !== projectId);
        result.skipped = result.skipped.filter((s) => s.projectId !== projectId);
        result.failed.push({ projectId, error, ...recordFailure(projectId, at, error) });
      }
    }
    return result;
  }

  /** Questions asked in `[since, until)` (any status) on live tasks of the project. */
  function questionsAskedIn(projectId: string, since: string, until: string): number {
    return (
      db
        .select({ n: count() })
        .from(questions)
        .innerJoin(tasks, eq(tasks.id, questions.taskId))
        .where(
          and(
            eq(questions.projectId, projectId),
            isNull(tasks.deletedAt),
            gte(questions.createdAt, since),
            lt(questions.createdAt, until),
          ),
        )
        .get()?.n ?? 0
    );
  }

  /**
   * What changed since `since` (default 24 h ago; 400 when in the future or over `CHANGES_LIMITS.maxDays` back),
   * from the same digest `build` for `[since, now)` and for the previous window of the same length. Done tasks and
   * cost are windowed (previous = the older window); blocked, in review and orphaned are the board's state now,
   * so their `previous` is null.
   */
  function changes(projectId: string, q: { since?: string } = {}, nowMs: number = clock().getTime()): ProjectChanges {
    const until = new Date(nowMs).toISOString();
    const sinceMs = q.since ? Date.parse(q.since) : nowMs - CHANGES_LIMITS.defaultHours * 3_600_000;
    if (Number.isNaN(sinceMs)) throw new InvalidInputError('since is not a valid date');
    if (sinceMs > nowMs) throw new InvalidInputError('since must not be in the future');
    if (sinceMs < nowMs - CHANGES_LIMITS.maxDays * DAY_MS)
      throw new InvalidInputError(`since must be at most ${CHANGES_LIMITS.maxDays} days back`);
    const since = new Date(sinceMs).toISOString();
    const previousSince = new Date(sinceMs - (nowMs - sinceMs)).toISOString();
    const current = build(projectId, { since, until }, nowMs);
    const previous = build(projectId, { since: previousSince, until: since }, nowMs);
    return {
      projectId,
      since,
      until,
      previousSince,
      done: { current: current.closed.total, previous: previous.closed.total },
      newQuestions: {
        current: questionsAskedIn(projectId, since, until),
        previous: questionsAskedIn(projectId, previousSince, since),
      },
      blocked: { current: current.blocked.total, previous: null },
      inReview: { current: current.inReview.total, previous: null },
      orphaned: { current: current.orphaned.total, previous: null },
      costUsd: { current: current.costUsd ?? 0, previous: previous.costUsd ?? 0 },
    };
  }

  return { build, changes, getSettings, getNotice, dismissNotice, setSettings, clearSettings, sendNow, runDue };
}
