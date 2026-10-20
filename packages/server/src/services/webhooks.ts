import type {
  Activity,
  CreateWebhookData,
  ListDeliveriesQuery,
  UpdateWebhookData,
  Webhook,
  WebhookDelivery,
  WebhookDeliveryDetail,
  WebhookFormat,
} from '@awm/shared';
import { maskWebhookUrl, WEBHOOK_LIMITS, WEBHOOK_RETRY_DELAYS_MS, WEBHOOK_STATUS_EVENTS } from '@awm/shared';
import { and, asc, count, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { projectDigestNotices, projectDigests, users, webhookDeliveries, webhooks } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { logger } from '../log.js';
import { newId, now } from '../util.js';
import {
  buildEnvelope,
  type DigestDeliveryData,
  digestEnvelope,
  notificationEnvelope,
  pingEnvelope,
} from '../webhooks/envelope.js';
import { staticUrlProblem, type WebhookPolicy } from '../webhooks/ssrf.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import type { NotificationChannelAdapter, NotificationEvent, Recipient } from './notifications.js';
import type { ProjectsService } from './projects.js';
import { currentUser } from './request-user.js';

/**
 * Runtime settings of webhooks. `startServer` passes one object and fills `selfPort` / `publicUrl` once the
 * server listens; the service reads them on every call.
 */
export interface WebhooksConfig {
  /** `AWM_WEBHOOK_ALLOW_PRIVATE=1` (see WebhookPolicy). */
  allowPrivate?: boolean;
  /** AWM's own port (blocked as a target on loopback / private addresses). */
  selfPort?: number | null;
  /** Base URL for links in envelopes (`AWM_PUBLIC_URL`, else the server URL); null/absent = no links. */
  publicUrl?: string | null;
  /** Jitter source (tests). */
  random?: () => number;
}

/** Outcome of one delivery attempt (built by the dispatcher from the HTTP result). */
export interface AttemptResult {
  ok: boolean;
  responseStatus?: number | null;
  snippet?: string | null;
  error?: string | null;
  durationMs: number;
  /** Network error, timeout, 408, 425, 429, 5xx. */
  retryable: boolean;
  /** `Retry-After` of a 429 / 503, in ms (clamped to [1 s, 30 min]). */
  retryAfterMs?: number;
}

/** A claimed delivery plus what the sender needs from its webhook (secret and headers included). */
export interface DeliveryJob {
  delivery: WebhookDeliveryDetail;
  webhook: {
    id: string;
    url: string;
    format: WebhookFormat;
    secret: string | null;
    headers: Record<string, string> | null;
  };
}

export type WebhooksService = ReturnType<typeof createWebhooksService>;

type WebhookRow = typeof webhooks.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

export const AUTO_DISABLE_REASON = `${WEBHOOK_LIMITS.autoDisableAfter} consecutive failed deliveries`;
export const CANCELLED_ERROR = 'cancelled: webhook disabled';
export const QUEUE_FULL_ERROR = 'queue full';
const RETRY_AFTER_MIN_MS = 1_000;
const RETRY_AFTER_MAX_MS = 30 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString();
const clip = (text: string | null | undefined, max: number) =>
  text == null ? null : text.length > max ? `${text.slice(0, max - 1)}…` : text;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameSet = (a: readonly string[] | null, b: readonly string[] | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((x) => b.includes(x));
// rowid breaks ties between rows written in the same millisecond.
const newestFirst = [desc(webhookDeliveries.createdAt), desc(sql`${webhookDeliveries}.rowid`)];

function toDelivery(row: DeliveryRow): WebhookDelivery {
  const { envelope: _envelope, leaseUntil: _lease, ...rest } = row;
  return rest;
}

const toDetail = (row: DeliveryRow): WebhookDeliveryDetail => ({ ...toDelivery(row), envelope: row.envelope });

/**
 * Outgoing webhooks (CONTRACT "Webhooks"): config CRUD (activity `webhook.*`, event `webhook.changed`), the
 * transactional outbox fed by `activity.onRecorded`, and the claim / record / recover / prune steps the
 * dispatcher runs. Delivery state changes write no activity (documented exception) but emit `webhook.changed`.
 */
export function createWebhooksService(
  ctx: ServiceContext,
  deps: { activity: ActivityService; agents: AgentsService; projects: ProjectsService },
  config: WebhooksConfig = {},
) {
  const { db } = ctx;

  const policy = (): WebhookPolicy => ({
    allowPrivate: config.allowPrivate === true,
    selfPort: config.selfPort ?? null,
  });
  const random = () => (config.random ?? Math.random)();

  const getRow = (id: string): WebhookRow | null => db.select().from(webhooks).where(eq(webhooks.id, id)).get() ?? null;
  const mustGetRow = (id: string): WebhookRow => {
    const row = getRow(id);
    if (!row) throw new NotFoundError('Webhook', id);
    return row;
  };
  const getDeliveryRow = (id: string): DeliveryRow | null =>
    db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).get() ?? null;
  const mustGetDeliveryRow = (id: string): DeliveryRow => {
    const row = getDeliveryRow(id);
    if (!row) throw new NotFoundError('Webhook delivery', id);
    return row;
  };

  function lastDelivery(webhookId: string): Webhook['lastDelivery'] {
    const d = db
      .select({
        status: webhookDeliveries.status,
        lastAttemptAt: webhookDeliveries.lastAttemptAt,
        createdAt: webhookDeliveries.createdAt,
        responseStatus: webhookDeliveries.responseStatus,
      })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId))
      .orderBy(...newestFirst)
      .limit(1)
      .get();
    return d ? { status: d.status, at: d.lastAttemptAt ?? d.createdAt, responseStatus: d.responseStatus } : null;
  }

  function toWebhook(row: WebhookRow): Webhook {
    const { url, secret, headers, ...rest } = row;
    return {
      ...rest,
      ...maskWebhookUrl(url),
      hasSecret: secret !== null,
      headerNames: Object.keys(headers ?? {}),
      lastDelivery: lastDelivery(row.id),
      userName: rest.userId
        ? (db.select({ name: users.name }).from(users).where(eq(users.id, rest.userId)).get()?.name ?? null)
        : null,
    };
  }

  const emit = (projectId: string, webhookId: string) => ctx.emit({ type: 'webhook.changed', projectId, webhookId });

  const assertUrl = (url: string) => {
    const problem = staticUrlProblem(url, policy());
    if (problem) throw new InvalidInputError(problem);
  };

  /** Pending deliveries of the webhook -> `failed` ("cancelled: webhook disabled"). */
  function cancelPending(webhookId: string, ts: string): number {
    return db
      .update(webhookDeliveries)
      .set({ status: 'failed', error: CANCELLED_ERROR, nextAttemptAt: null, updatedAt: ts })
      .where(and(eq(webhookDeliveries.webhookId, webhookId), eq(webhookDeliveries.status, 'pending')))
      .run().changes;
  }

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };
  const withTouch = <T>(actor: Actor, fn: () => T): T => {
    const result = fn();
    touch(actor);
    return result;
  };

  const matches = (hook: WebhookRow, row: Activity) => {
    if (!(hook.events as readonly string[]).includes(row.type)) return false;
    if (!(WEBHOOK_STATUS_EVENTS as readonly string[]).includes(row.type) || hook.toStatuses === null) return true;
    return typeof row.payload.to === 'string' && (hook.toStatuses as readonly string[]).includes(row.payload.to);
  };

  /**
   * Outbox writer, registered with `activity.onRecorded`: one `pending` delivery per enabled webhook of the
   * row's project that subscribes to its type (and, for `*.status_changed`, whose `toStatuses` allows
   * `payload.to`). Runs in a savepoint inside the caller's transaction, so a rollback of the change drops
   * the deliveries too; any error here is logged and rolled back to the savepoint, never failing the change.
   */
  function enqueueForActivity(row: Activity): void {
    if (row.type.startsWith('webhook.')) return;
    // Mirror rows (`task.relations_changed` on the other task of a relation) are history only: one action, one delivery.
    if ((row.payload as { mirror?: unknown } | null)?.mirror === true) return;
    try {
      const hooks = db
        .select()
        .from(webhooks)
        .where(and(eq(webhooks.projectId, row.projectId), eq(webhooks.enabled, true), isNull(webhooks.userId)))
        .all()
        .filter((h) => matches(h, row));
      if (hooks.length === 0) return;
      ctx.mutate(() => {
        const project = deps.projects.mustGet(row.projectId);
        const envelope = buildEnvelope(db, row, project, config.publicUrl ?? null);
        const ts = now();
        for (const hook of hooks) {
          const pending =
            db
              .select({ n: count() })
              .from(webhookDeliveries)
              .where(and(eq(webhookDeliveries.webhookId, hook.id), eq(webhookDeliveries.status, 'pending')))
              .get()?.n ?? 0;
          const full = pending >= WEBHOOK_LIMITS.maxPending;
          db.insert(webhookDeliveries)
            .values({
              id: newId(),
              webhookId: hook.id,
              projectId: row.projectId,
              activityId: row.id,
              event: envelope.event,
              envelope,
              status: full ? 'failed' : 'pending',
              nextAttemptAt: full ? null : ts,
              error: full ? QUEUE_FULL_ERROR : null,
              createdAt: ts,
              updatedAt: ts,
            })
            .run();
          emit(row.projectId, hook.id);
        }
      });
    } catch (err) {
      logger('webhooks').error('webhook enqueue failed (the change itself was saved)', { err });
    }
  }

  deps.activity.onRecorded(enqueueForActivity);

  function createIn(projectId: string, input: CreateWebhookData, actor: Actor): Webhook {
    // A personal webhook belongs to the signed-in user and only receives the notifications routed to them.
    const owner = input.personal ? currentUser() : null;
    if (input.personal && !owner) throw new ConflictError('Personal webhooks need a signed-in user');
    return ctx.mutate(() => {
      deps.projects.mustGet(projectId);
      const n = db.select({ n: count() }).from(webhooks).where(eq(webhooks.projectId, projectId)).get()?.n ?? 0;
      if (n >= WEBHOOK_LIMITS.maxPerProject) {
        throw new ConflictError(`Too many webhooks (max ${WEBHOOK_LIMITS.maxPerProject} per project)`);
      }
      assertUrl(input.url);
      const ts = now();
      const row = db
        .insert(webhooks)
        .values({
          id: newId(),
          projectId,
          name: input.name,
          url: input.url,
          format: input.format,
          events: owner ? [] : input.events,
          toStatuses: owner ? null : (input.toStatuses ?? null),
          userId: owner?.id ?? null,
          secret: input.secret ?? null,
          headers: input.headers && Object.keys(input.headers).length > 0 ? input.headers : null,
          enabled: input.enabled ?? true,
          createdAt: ts,
          updatedAt: ts,
        })
        .returning()
        .get();
      deps.activity.record({
        projectId,
        agentId: actor?.agentId,
        type: 'webhook.created',
        payload: { name: row.name, host: maskWebhookUrl(row.url).urlHost, events: row.events, format: row.format },
      });
      emit(projectId, row.id);
      return toWebhook(row);
    });
  }

  function updateIn(id: string, input: UpdateWebhookData, actor: Actor): Webhook {
    return ctx.mutate(() => {
      const cur = mustGetRow(id);
      const patch: Partial<WebhookRow> = {};
      const changed: string[] = [];
      const set = <K extends keyof WebhookRow>(key: K, value: WebhookRow[K]) => {
        patch[key] = value;
        changed.push(key);
      };
      if (input.name !== undefined && input.name !== cur.name) set('name', input.name);
      if (input.url !== undefined && input.url !== cur.url) {
        assertUrl(input.url);
        set('url', input.url);
      }
      if (input.format !== undefined && input.format !== cur.format) set('format', input.format);
      if (input.events !== undefined && !sameSet(input.events, cur.events)) set('events', input.events);
      if (input.toStatuses !== undefined && !sameSet(input.toStatuses, cur.toStatuses))
        set('toStatuses', input.toStatuses);
      if (input.secret !== undefined && input.secret !== cur.secret) set('secret', input.secret);
      if (input.headers !== undefined) {
        const next = input.headers && Object.keys(input.headers).length > 0 ? input.headers : null;
        if (!sameJson(next, cur.headers)) set('headers', next);
      }
      const ts = now();
      if (input.enabled !== undefined && input.enabled !== cur.enabled) {
        set('enabled', input.enabled);
        if (input.enabled) {
          patch.consecutiveFailures = 0;
          patch.disabledReason = null;
        } else {
          cancelPending(id, ts);
        }
      }
      if (changed.length === 0) return toWebhook(cur);
      const row = db
        .update(webhooks)
        .set({ ...patch, updatedAt: ts })
        .where(eq(webhooks.id, id))
        .returning()
        .get();
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'webhook.updated',
        payload: { name: row.name, changed },
      });
      emit(cur.projectId, id);
      return toWebhook(row);
    });
  }

  function deleteIn(id: string, actor: Actor): void {
    ctx.mutate(() => {
      const cur = mustGetRow(id);
      // The digest schedule goes with its webhook (cascade): leave a notice that survives it until dismissed.
      const digestOff = db
        .select({ projectId: projectDigests.projectId })
        .from(projectDigests)
        .where(eq(projectDigests.webhookId, id))
        .get();
      db.delete(webhooks).where(eq(webhooks.id, id)).run();
      if (digestOff) {
        const notice = { reason: 'webhook_deleted', webhookName: cur.name, createdAt: now() };
        db.insert(projectDigestNotices)
          .values({ projectId: cur.projectId, ...notice })
          .onConflictDoUpdate({ target: projectDigestNotices.projectId, set: notice })
          .run();
        ctx.emit({ type: 'project.changed', projectId: cur.projectId });
      }
      deps.activity.record({
        projectId: cur.projectId,
        agentId: actor?.agentId,
        type: 'webhook.deleted',
        payload: { name: cur.name, host: maskWebhookUrl(cur.url).urlHost },
      });
      emit(cur.projectId, id);
    });
  }

  /** Wait before the next attempt after `attempts` failed ones (backoff +-20 % jitter, or Retry-After). */
  function retryDelayMs(attempts: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined) return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, retryAfterMs));
    const base =
      WEBHOOK_RETRY_DELAYS_MS[Math.min(attempts, WEBHOOK_RETRY_DELAYS_MS.length) - 1] ?? WEBHOOK_RETRY_DELAYS_MS[0];
    return Math.round(base * (0.8 + 0.4 * random()));
  }

  const jobOf = (d: DeliveryRow, w: WebhookRow): DeliveryJob => ({
    delivery: toDetail(d),
    webhook: { id: w.id, url: w.url, format: w.format, secret: w.secret, headers: w.headers },
  });

  function lease(d: DeliveryRow, nowMs: number, leaseMs: number): DeliveryRow {
    return db
      .update(webhookDeliveries)
      .set({ status: 'sending', leaseUntil: iso(nowMs + leaseMs), updatedAt: iso(nowMs) })
      .where(eq(webhookDeliveries.id, d.id))
      .returning()
      .get();
  }

  return {
    /** Delivery rows by state for the metrics endpoint: `pending` (incl. `sending`) and `failed` (one grouped COUNT). */
    queueCounts(): { pending: number; failed: number } {
      const rows = db
        .select({ status: webhookDeliveries.status, n: count() })
        .from(webhookDeliveries)
        .where(inArray(webhookDeliveries.status, ['pending', 'sending', 'failed']))
        .groupBy(webhookDeliveries.status)
        .all();
      const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
      return { pending: n('pending') + n('sending'), failed: n('failed') };
    },

    /** Webhooks of the project by creation time; NotFoundError for an unknown project. */
    list(projectId: string): Webhook[] {
      deps.projects.mustGet(projectId);
      return db
        .select()
        .from(webhooks)
        .where(eq(webhooks.projectId, projectId))
        .orderBy(asc(webhooks.createdAt), asc(sql`${webhooks}.rowid`))
        .all()
        .map(toWebhook);
    },

    mustGet: (id: string): Webhook => toWebhook(mustGetRow(id)),

    /** 404 unknown project, 409 over 20 per project, InvalidInputError (400) for a blocked URL. */
    create: (projectId: string, input: CreateWebhookData, actor?: Actor) =>
      withTouch(actor, () => createIn(projectId, input, actor)),

    /**
     * Diffs the fields (a no-op writes no activity). Re-enabling resets `consecutiveFailures` / `disabledReason`;
     * disabling cancels pending deliveries. Activity `webhook.updated {name, changed}` lists field names only.
     */
    update: (id: string, input: UpdateWebhookData, actor?: Actor) => withTouch(actor, () => updateIn(id, input, actor)),

    /** Hard delete; deliveries cascade (an in-flight attempt result is then ignored). */
    delete: (id: string, actor?: Actor) => withTouch(actor, () => deleteIn(id, actor)),

    enqueueForActivity,

    /** Queues a `ping` delivery ("Send test"); allowed while the webhook is disabled. */
    enqueueTest(id: string): WebhookDelivery {
      return ctx.mutate(() => {
        const hook = mustGetRow(id);
        const project = deps.projects.mustGet(hook.projectId);
        const ts = now();
        const row = db
          .insert(webhookDeliveries)
          .values({
            id: newId(),
            webhookId: id,
            projectId: hook.projectId,
            activityId: null,
            event: 'ping',
            envelope: pingEnvelope(project, config.publicUrl ?? null, ts),
            status: 'pending',
            nextAttemptAt: ts,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get();
        emit(hook.projectId, id);
        return toDelivery(row);
      });
    },

    /**
     * The router's `webhook` channel: one `notification` delivery to each enabled personal webhook of the recipient in
     * the event's project (CONTRACT "Watchers and notifications"). Runs in the router's savepoint, so a rolled-back
     * producer drops it. A full queue stores the delivery as `failed` ("queue full"). Returns the number queued.
     */
    enqueueNotification(recipient: Recipient, event: NotificationEvent): number {
      return ctx.mutate(() => {
        const hooks = db
          .select()
          .from(webhooks)
          .where(
            and(
              eq(webhooks.projectId, event.projectId),
              eq(webhooks.enabled, true),
              eq(webhooks.userId, recipient.userId),
            ),
          )
          .all();
        if (hooks.length === 0) return 0;
        const project = deps.projects.mustGet(event.projectId);
        const ts = now();
        const envelope = notificationEnvelope(db, project, config.publicUrl ?? null, ts, recipient, event);
        for (const hook of hooks) {
          const pending =
            db
              .select({ n: count() })
              .from(webhookDeliveries)
              .where(and(eq(webhookDeliveries.webhookId, hook.id), eq(webhookDeliveries.status, 'pending')))
              .get()?.n ?? 0;
          const full = pending >= WEBHOOK_LIMITS.maxPending;
          db.insert(webhookDeliveries)
            .values({
              id: newId(),
              webhookId: hook.id,
              projectId: event.projectId,
              activityId: event.activityId ?? null,
              event: 'notification',
              envelope,
              status: full ? 'failed' : 'pending',
              nextAttemptAt: full ? null : ts,
              error: full ? QUEUE_FULL_ERROR : null,
              createdAt: ts,
              updatedAt: ts,
            })
            .run();
          emit(event.projectId, hook.id);
        }
        return hooks.length;
      });
    },

    /**
     * Queues a `project.digest` delivery to this one webhook (the project's digest setting names it; its `events`
     * and `toStatuses` do not apply). ConflictError while the webhook is disabled. A full queue stores the delivery
     * as `failed` ("queue full"), like activity deliveries.
     */
    enqueueDigest(id: string, data: DigestDeliveryData): WebhookDelivery {
      return ctx.mutate(() => {
        const hook = mustGetRow(id);
        if (!hook.enabled) throw new ConflictError('Webhook is disabled');
        const project = deps.projects.mustGet(hook.projectId);
        const ts = now();
        const pending =
          db
            .select({ n: count() })
            .from(webhookDeliveries)
            .where(and(eq(webhookDeliveries.webhookId, id), eq(webhookDeliveries.status, 'pending')))
            .get()?.n ?? 0;
        const full = pending >= WEBHOOK_LIMITS.maxPending;
        const row = db
          .insert(webhookDeliveries)
          .values({
            id: newId(),
            webhookId: id,
            projectId: hook.projectId,
            activityId: null,
            event: 'project.digest',
            envelope: digestEnvelope(project, config.publicUrl ?? null, ts, data),
            status: full ? 'failed' : 'pending',
            nextAttemptAt: full ? null : ts,
            error: full ? QUEUE_FULL_ERROR : null,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning()
          .get();
        emit(hook.projectId, id);
        return toDelivery(row);
      });
    },

    /** Newest first; NotFoundError for an unknown webhook. */
    listDeliveries(webhookId: string, q: ListDeliveriesQuery): WebhookDelivery[] {
      mustGetRow(webhookId);
      const where = q.status
        ? and(eq(webhookDeliveries.webhookId, webhookId), eq(webhookDeliveries.status, q.status))
        : eq(webhookDeliveries.webhookId, webhookId);
      return db
        .select()
        .from(webhookDeliveries)
        .where(where)
        .orderBy(...newestFirst)
        .limit(q.limit)
        .all()
        .map(toDelivery);
    },

    getDelivery: (id: string): WebhookDeliveryDetail => toDetail(mustGetDeliveryRow(id)),
    getDeliverySummary: (id: string): WebhookDelivery => toDelivery(mustGetDeliveryRow(id)),

    /** `failed` -> `pending` with a fresh attempt budget; ConflictError otherwise or while the webhook is disabled. */
    retryDelivery(id: string): WebhookDelivery {
      return ctx.mutate(() => {
        const d = mustGetDeliveryRow(id);
        if (d.status !== 'failed')
          throw new ConflictError(`Only failed deliveries can be retried (status: ${d.status})`);
        const hook = mustGetRow(d.webhookId);
        if (!hook.enabled && d.event !== 'ping') throw new ConflictError('Webhook is disabled');
        const ts = now();
        const row = db
          .update(webhookDeliveries)
          .set({
            status: 'pending',
            attempts: 0,
            nextAttemptAt: ts,
            leaseUntil: null,
            responseStatus: null,
            responseSnippet: null,
            error: null,
            durationMs: null,
            updatedAt: ts,
          })
          .where(eq(webhookDeliveries.id, id))
          .returning()
          .get();
        emit(d.projectId, d.webhookId);
        return toDelivery(row);
      });
    },

    /**
     * Dispatcher: leases up to `limit` due deliveries, at most one per webhook and none for a webhook that already
     * has one `sending` (serial per webhook). Disabled webhooks only send `ping`. Atomic (IMMEDIATE transaction),
     * so concurrent claimers never get the same row. Emits nothing.
     */
    claimDue(nowMs: number, limit: number, leaseMs: number): DeliveryJob[] {
      if (limit <= 0) return [];
      return ctx.mutate(() => {
        const ids = db.$client
          .prepare(
            `SELECT id FROM (
               SELECT d.id AS id, d.next_attempt_at AS due, d.rowid AS rid,
                      ROW_NUMBER() OVER (PARTITION BY d.webhook_id ORDER BY d.next_attempt_at, d.rowid) AS rn
               FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
               WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND (w.enabled = 1 OR d.event = 'ping')
                 AND NOT EXISTS (SELECT 1 FROM webhook_deliveries s WHERE s.webhook_id = d.webhook_id AND s.status = 'sending')
             ) WHERE rn = 1 ORDER BY due, rid LIMIT ?`,
          )
          .pluck()
          .all(iso(nowMs), limit) as string[];
        const jobs: DeliveryJob[] = [];
        for (const id of ids) {
          const d = lease(mustGetDeliveryRow(id), nowMs, leaseMs);
          jobs.push(jobOf(d, mustGetRow(d.webhookId)));
        }
        return jobs;
      });
    },

    /** Dispatcher (`/test`): leases this delivery now if it is pending (no serial check); null otherwise. */
    claimById(id: string, nowMs: number, leaseMs: number): DeliveryJob | null {
      return ctx.mutate(() => {
        const d = getDeliveryRow(id);
        if (!d || d.status !== 'pending') return null;
        const hook = getRow(d.webhookId);
        if (!hook || (!hook.enabled && d.event !== 'ping')) return null;
        return jobOf(lease(d, nowMs, leaseMs), hook);
      });
    },

    /**
     * Dispatcher: stores the outcome of one attempt. Success resets the webhook's `consecutiveFailures`; a
     * retryable failure below WEBHOOK_LIMITS.maxAttempts goes back to `pending` with backoff (or Retry-After);
     * otherwise the delivery is `failed` and counts towards auto-disable (activity `webhook.disabled`, pending
     * deliveries cancelled). `ping` deliveries are tried once and never touch the failure counter. Unknown ids
     * (webhook deleted mid-flight) are ignored.
     */
    recordAttempt(id: string, r: AttemptResult, nowMs: number = Date.now()): void {
      ctx.mutate(() => {
        const d = getDeliveryRow(id);
        if (!d) return;
        const hook = getRow(d.webhookId);
        if (!hook) return;
        const ts = iso(nowMs);
        const attempts = d.attempts + 1;
        const isPing = d.event === 'ping';
        const base = {
          attempts,
          lastAttemptAt: ts,
          leaseUntil: null,
          responseStatus: r.responseStatus ?? null,
          responseSnippet: clip(r.snippet, WEBHOOK_LIMITS.snippetMax),
          error: r.ok ? null : clip(r.error ?? 'failed', WEBHOOK_LIMITS.errorMax),
          durationMs: Math.max(0, Math.round(r.durationMs)),
          updatedAt: ts,
        };
        const set = (patch: Partial<DeliveryRow>) =>
          db
            .update(webhookDeliveries)
            .set({ ...base, ...patch })
            .where(eq(webhookDeliveries.id, id))
            .run();

        if (r.ok) {
          set({ status: 'success', nextAttemptAt: null });
          if (!isPing && hook.consecutiveFailures > 0) {
            db.update(webhooks).set({ consecutiveFailures: 0 }).where(eq(webhooks.id, hook.id)).run();
          }
        } else if (r.retryable && !isPing && attempts < WEBHOOK_LIMITS.maxAttempts && hook.enabled) {
          set({ status: 'pending', nextAttemptAt: iso(nowMs + retryDelayMs(attempts, r.retryAfterMs)) });
        } else {
          set({ status: 'failed', nextAttemptAt: null });
          if (!isPing) {
            const failures = hook.consecutiveFailures + 1;
            if (hook.enabled && failures >= WEBHOOK_LIMITS.autoDisableAfter) {
              db.update(webhooks)
                .set({
                  consecutiveFailures: failures,
                  enabled: false,
                  disabledReason: AUTO_DISABLE_REASON,
                  updatedAt: ts,
                })
                .where(eq(webhooks.id, hook.id))
                .run();
              cancelPending(hook.id, ts);
              deps.activity.record({
                projectId: hook.projectId,
                agentId: null,
                type: 'webhook.disabled',
                payload: { name: hook.name, reason: AUTO_DISABLE_REASON },
              });
            } else {
              db.update(webhooks).set({ consecutiveFailures: failures }).where(eq(webhooks.id, hook.id)).run();
            }
          }
        }
        emit(d.projectId, d.webhookId);
      });
    },

    /** `sending` rows whose lease expired (crash, `stop()`) -> `pending` (attempts unchanged); returns the count. */
    recoverExpiredLeases(nowMs: number = Date.now()): number {
      return ctx.mutate(
        () =>
          db
            .update(webhookDeliveries)
            .set({ status: 'pending', leaseUntil: null, updatedAt: iso(nowMs) })
            .where(and(eq(webhookDeliveries.status, 'sending'), lt(webhookDeliveries.leaseUntil, iso(nowMs))))
            .run().changes,
      );
    },

    /**
     * Retention: drops finished (`success` / `failed`) deliveries older than WEBHOOK_LIMITS.retentionDays and those
     * beyond the newest WEBHOOK_LIMITS.keepPerWebhook per webhook. Returns the number deleted.
     */
    prune(nowMs: number = Date.now()): number {
      return ctx.mutate(() => {
        const cutoff = iso(nowMs - WEBHOOK_LIMITS.retentionDays * 86_400_000);
        const old = db
          .delete(webhookDeliveries)
          .where(and(inArray(webhookDeliveries.status, ['success', 'failed']), lt(webhookDeliveries.createdAt, cutoff)))
          .run().changes;
        const excess = db.$client
          .prepare(
            `DELETE FROM webhook_deliveries WHERE status IN ('success', 'failed') AND id IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY webhook_id ORDER BY created_at DESC, rowid DESC) AS rn
                 FROM webhook_deliveries
               ) WHERE rn > ?
             )`,
          )
          .run(WEBHOOK_LIMITS.keepPerWebhook).changes;
        return old + excess;
      });
    },

    /** Earliest time (ms) the dispatcher has work: a due pending delivery or an expiring lease; null = none. */
    nextWakeAt(): number | null {
      const row = db.$client
        .prepare(
          `SELECT MIN(t) FROM (
             SELECT MIN(d.next_attempt_at) AS t FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
               WHERE d.status = 'pending' AND (w.enabled = 1 OR d.event = 'ping')
             UNION ALL
             SELECT MIN(lease_until) AS t FROM webhook_deliveries WHERE status = 'sending'
           )`,
        )
        .pluck()
        .get() as string | null;
      return row ? Date.parse(row) : null;
    },

    /** Retry delay for `attempts` failed attempts (exported for tests / docs). */
    retryDelayMs,
  };
}

/** The notification router's `webhook` channel: queues to the recipient's personal webhooks (durable outbox). */
export function webhookChannelAdapter(
  webhooks: Pick<WebhooksService, 'enqueueNotification'>,
): NotificationChannelAdapter {
  return {
    channel: 'webhook',
    deliver(recipient, event) {
      webhooks.enqueueNotification(recipient, event);
    },
  };
}
