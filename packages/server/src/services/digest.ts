import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, notLike, sql } from 'drizzle-orm';
import {
  DEFAULT_SCHEDULE_TIMEZONE,
  DIGEST_LIMITS,
  STATUSES,
  resolveChangelogRange,
  type ProjectDigest,
  type ProjectDigestSettings,
  type SendDigestInput,
  type SetProjectDigestInput,
  type WebhookDelivery,
} from '@awm/shared';
import { activity, agents, noteEntries, projectDigests, questions, subtasks, tasks, webhooks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { now as isoNow } from '../util.js';
import type { DigestDeliveryData } from '../webhooks/envelope.js';
import type { ActivityService } from './activity.js';
import type { ChangelogService } from './changelog.js';
import { noteSummary, truncateSummary } from './changelog.js';
import type { Actor, ServiceContext } from './context.js';
import { latestRunUpTo, nextCronRunIso } from './cron-due.js';
import { renderDigestMarkdown } from './digest-markdown.js';
import type { ProjectsService } from './projects.js';
import type { WebhooksService } from './webhooks.js';

export type DigestService = ReturnType<typeof createDigestService>;

export interface DigestConfig {
  /** Clock (default `new Date()`); injectable for tests. */
  clock?: () => Date;
}

/** One digest the scheduler delivered, skipped or could not produce (retried on the next tick). */
export interface DigestRunResult {
  sent: Array<{ projectId: string; webhookId: string; deliveryId: string }>;
  skipped: Array<{ projectId: string; reason: string }>;
  failed: Array<{ projectId: string; error: unknown }>;
}

type DigestRow = typeof projectDigests.$inferSelect;

const DAY_MS = 86_400_000;
const { listMax, textMax } = DIGEST_LIMITS;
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
  deps: { activity: ActivityService; projects: ProjectsService; changelog: ChangelogService; webhooks: WebhooksService },
  config: DigestConfig = {},
) {
  const { db } = ctx;
  const clock = config.clock ?? (() => new Date());

  const live = (projectId: string) => and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), isNull(tasks.archivedAt));

  /**
   * The report for `[since, until]` (date-only bounds are whole UTC days; defaults: until = now, since = until - 7
   * days). Window sections (closed, opened, agents) come from the activity-based history; blocked, questions and
   * orphaned are the board's state at `nowMs`.
   */
  function build(projectId: string, q: { since?: string; until?: string } = {}, nowMs: number = clock().getTime()): ProjectDigest {
    const project = deps.projects.mustGet(projectId);
    const range = resolveChangelogRange(q.since, q.until);
    const until = range.until ?? new Date(nowMs).toISOString();
    const since = range.since ?? new Date(Date.parse(until) - DIGEST_LIMITS.defaultDays * DAY_MS).toISOString();
    if (since > until) throw new InvalidInputError('since must not be after until');

    return db.$client.transaction(() => {
      const closedAll = deps.changelog.build(projectId, { since, until, includeArchived: true }, nowMs).entries;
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

      const createdIn = and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), gte(tasks.createdAt, since), lte(tasks.createdAt, until));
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
      for (const r of db.select({ status: tasks.status, n: count() }).from(tasks).where(live(projectId)).groupBy(tasks.status).all()) {
        statusCounts[r.status] = r.n;
      }

      return {
        project: { id: project.id, name: project.name },
        since,
        until,
        generatedAt: new Date(nowMs).toISOString(),
        statusCounts,
        closed,
        opened,
        blocked: blockedSection(projectId),
        questions: questionsSection(projectId),
        orphaned: orphanedSection(projectId),
        agents: agentsSection(projectId, since, until, closedAll),
      };
    })();
  }

  function blockedSection(projectId: string): ProjectDigest['blocked'] {
    const blockedTasks = db
      .select({ id: tasks.id, title: tasks.title, agentName: agents.name })
      .from(tasks)
      .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(and(live(projectId), eq(tasks.status, 'blocked')))
      .orderBy(desc(tasks.updatedAt), asc(tasks.id))
      .all();
    const blockedSteps = db
      .select({ id: subtasks.id, taskId: tasks.id, title: subtasks.title, taskTitle: tasks.title, agentName: agents.name })
      .from(subtasks)
      .innerJoin(tasks, eq(tasks.id, subtasks.taskId))
      .leftJoin(agents, eq(agents.id, tasks.assignedAgentId))
      .where(and(live(projectId), isNull(subtasks.deletedAt), eq(subtasks.status, 'blocked'), ne(tasks.status, 'done')))
      .orderBy(desc(subtasks.updatedAt), asc(subtasks.id))
      .all();
    const picked = [
      ...blockedTasks.map((t) => ({ taskId: t.id, subtaskId: null as string | null, title: t.title, taskTitle: t.title, agentName: t.agentName })),
      ...blockedSteps.map((s) => ({ taskId: s.taskId, subtaskId: s.id as string | null, title: s.title, taskTitle: s.taskTitle, agentName: s.agentName })),
    ];
    const items = picked.slice(0, listMax);
    // Reason = the newest note on the blocked target (note entries, else the legacy notes scratchpad).
    const taskIds = items.filter((i) => !i.subtaskId).map((i) => i.taskId);
    const stepIds = items.filter((i) => i.subtaskId).map((i) => i.subtaskId!);
    const entry = new Map<string, string>();
    if (taskIds.length > 0) {
      for (const e of db
        .select({ taskId: noteEntries.taskId, body: noteEntries.body })
        .from(noteEntries)
        .where(and(inArray(noteEntries.taskId, taskIds), isNull(noteEntries.subtaskId)))
        .orderBy(asc(noteEntries.createdAt), asc(sql`${noteEntries}.rowid`))
        .all()) {
        entry.set(`t:${e.taskId}`, e.body);
      }
    }
    if (stepIds.length > 0) {
      for (const e of db
        .select({ subtaskId: noteEntries.subtaskId, body: noteEntries.body })
        .from(noteEntries)
        .where(inArray(noteEntries.subtaskId, stepIds))
        .orderBy(asc(noteEntries.createdAt), asc(sql`${noteEntries}.rowid`))
        .all()) {
        entry.set(`s:${e.subtaskId}`, e.body);
      }
    }
    const legacy = new Map<string, string | null>();
    for (const t of db.select({ id: tasks.id, notes: tasks.notes }).from(tasks).where(inArray(tasks.id, taskIds.length ? taskIds : [''])).all()) {
      legacy.set(`t:${t.id}`, t.notes);
    }
    for (const s of db.select({ id: subtasks.id, notes: subtasks.notes }).from(subtasks).where(inArray(subtasks.id, stepIds.length ? stepIds : [''])).all()) {
      legacy.set(`s:${s.id}`, s.notes);
    }
    return {
      total: picked.length,
      items: items.map((i) => {
        const key = i.subtaskId ? `s:${i.subtaskId}` : `t:${i.taskId}`;
        return { ...i, reason: clip(noteSummary(entry.get(key), legacy.get(key))) };
      }),
    };
  }

  function questionsSection(projectId: string): ProjectDigest['questions'] {
    const open = and(eq(questions.projectId, projectId), eq(questions.status, 'open'), isNull(tasks.deletedAt));
    return {
      total: db.select({ n: count() }).from(questions).innerJoin(tasks, eq(tasks.id, questions.taskId)).where(open).get()?.n ?? 0,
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

  function orphanedSection(projectId: string): ProjectDigest['orphaned'] {
    const stale = and(live(projectId), ne(tasks.status, 'done'), isNotNull(agents.staleAt));
    return {
      total: db.select({ n: count() }).from(tasks).innerJoin(agents, eq(agents.id, tasks.assignedAgentId)).where(stale).get()?.n ?? 0,
      items: db
        .select({ taskId: tasks.id, title: tasks.title, agentName: agents.name, staleSince: agents.staleAt })
        .from(tasks)
        .innerJoin(agents, eq(agents.id, tasks.assignedAgentId))
        .where(stale)
        .orderBy(asc(agents.staleAt), asc(tasks.id))
        .limit(listMax)
        .all()
        .map((o) => ({ ...o, staleSince: o.staleSince! })),
    };
  }

  function agentsSection(projectId: string, since: string, until: string, closed: Array<{ completedBy: string | null }>): ProjectDigest['agents'] {
    const inWindow = and(
      eq(activity.projectId, projectId),
      isNotNull(activity.agentId),
      notLike(activity.type, 'agent.%'),
      gte(activity.createdAt, since),
      lte(activity.createdAt, until),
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
    const all = rows
      .map((r) => ({
        agentId: r.agentId!,
        name: r.name ?? r.agentId!,
        changes: r.changes,
        tasksClosed: closedBy.get(r.name ?? '') ?? 0,
        commits: commits.get(r.agentId!) ?? 0,
      }))
      .sort((a, b) => b.changes - a.changes || a.name.localeCompare(b.name));
    return { total: all.length, items: all.slice(0, listMax) };
  }

  // -- settings ---------------------------------------------------------------------------------------------------

  const getRow = (projectId: string): DigestRow | null =>
    db.select().from(projectDigests).where(eq(projectDigests.projectId, projectId)).get() ?? null;

  function toSettings(row: DigestRow): ProjectDigestSettings {
    const hook = db.select({ name: webhooks.name }).from(webhooks).where(eq(webhooks.id, row.webhookId)).get();
    return { ...row, webhookName: hook?.name ?? row.webhookId };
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

  /**
   * Creates or replaces the schedule. The webhook must belong to the project (InvalidInputError). A new schedule
   * starts its first window now (`lastRunAt`); changing an existing one keeps the window. An identical call is a
   * no-op; a change records `project.updated {changed: ['digest']}`.
   */
  function setSettings(projectId: string, input: SetProjectDigestInput, actor?: Actor): ProjectDigestSettings {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      mustOwnWebhook(projectId, input.webhookId);
      const cur = getRow(projectId);
      const timezone = input.timezone ?? cur?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE;
      const at = clock();
      if (cur && cur.cron === input.cron && cur.timezone === timezone && cur.webhookId === input.webhookId) return toSettings(cur);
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
          set: { cron: input.cron, timezone, webhookId: input.webhookId, nextRunAt, updatedAt: ts },
        })
        .returning()
        .get();
      deps.activity.record({ projectId, agentId: actor?.agentId, type: 'project.updated', payload: { changed: ['digest'] } });
      emitProject(projectId);
      return toSettings(row);
    });
  }

  /** Disables the digest (no row = no-op). */
  function clearSettings(projectId: string, actor?: Actor): void {
    ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      if (db.delete(projectDigests).where(eq(projectDigests.projectId, projectId)).run().changes === 0) return;
      deps.activity.record({ projectId, agentId: actor?.agentId, type: 'project.updated', payload: { changed: ['digest'] } });
      emitProject(projectId);
    });
  }

  // -- delivery ---------------------------------------------------------------------------------------------------

  /**
   * "Send now": builds the report for the window and queues a `project.digest` delivery to the webhook (default: the
   * configured one; ConflictError when there is none or the webhook is disabled). Does not touch the schedule.
   */
  function sendNow(projectId: string, input: Pick<SendDigestInput, 'webhookId' | 'since' | 'until'> = {}): WebhookDelivery {
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      const webhookId = input.webhookId ?? getRow(projectId)?.webhookId;
      if (!webhookId) throw new ConflictError('No digest webhook configured; pass webhookId or set the digest schedule first');
      mustOwnWebhook(projectId, webhookId);
      return deps.webhooks.enqueueDigest(webhookId, digestDeliveryData(build(projectId, input)));
    });
  }

  /**
   * Scheduler job: for every project whose `nextRunAt` has passed, queues one digest (after downtime one catch-up,
   * not one per missed run) covering `lastRunAt` to the due run, then moves `nextRunAt` past `at` in the same
   * transaction. A disabled webhook is skipped (the schedule still advances). A failure is reported and retried on the
   * next call; the other projects still run.
   */
  function runDue(at: Date = clock()): DigestRunResult {
    const iso = at.toISOString();
    const due = db
      .select({ projectId: projectDigests.projectId })
      .from(projectDigests)
      .where(and(isNotNull(projectDigests.nextRunAt), lte(projectDigests.nextRunAt, iso)))
      .orderBy(asc(projectDigests.nextRunAt), asc(projectDigests.projectId))
      .all();
    const result: DigestRunResult = { sent: [], skipped: [], failed: [] };
    for (const { projectId } of due) {
      try {
        ctx.mutate(() => {
          // Re-read in the write transaction: another process may have run or removed it meanwhile.
          const cur = getRow(projectId);
          if (!cur || cur.nextRunAt === null || cur.nextRunAt > iso) return;
          const date = latestRunUpTo(cur, at);
          const hook = db.select({ enabled: webhooks.enabled }).from(webhooks).where(eq(webhooks.id, cur.webhookId)).get();
          if (!hook) throw new NotFoundError('Webhook', cur.webhookId);
          if (hook.enabled) {
            const since = cur.lastRunAt < date.toISOString() ? cur.lastRunAt : new Date(date.getTime() - DIGEST_LIMITS.defaultDays * DAY_MS).toISOString();
            const delivery = deps.webhooks.enqueueDigest(
              cur.webhookId,
              digestDeliveryData(build(projectId, { since, until: date.toISOString() }, at.getTime())),
            );
            result.sent.push({ projectId, webhookId: cur.webhookId, deliveryId: delivery.id });
          } else {
            result.skipped.push({ projectId, reason: 'webhook disabled' });
          }
          db.update(projectDigests)
            .set({ lastRunAt: date.toISOString(), nextRunAt: nextCronRunIso(cur.cron, at, cur.timezone), updatedAt: isoNow() })
            .where(eq(projectDigests.projectId, projectId))
            .run();
          emitProject(projectId);
        });
      } catch (error) {
        // The transaction rolled back: drop what this attempt had reported.
        result.sent = result.sent.filter((s) => s.projectId !== projectId);
        result.skipped = result.skipped.filter((s) => s.projectId !== projectId);
        result.failed.push({ projectId, error });
      }
    }
    return result;
  }

  return { build, getSettings, setSettings, clearSettings, sendNow, runDue };
}
