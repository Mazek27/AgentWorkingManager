import type {
  MailDeliveriesPage,
  MailDeliveriesQuery,
  MailDelivery,
  MailKind,
  MailNotificationItem,
  MailStatus,
  ProjectDigest,
} from '@awm/shared';
import { EmailSchema, MAIL_LIMITS, MAIL_RETRY_DELAYS_MS } from '@awm/shared';
import { and, count, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { mailDeliveries, users } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError, RateLimitedError } from '../errors.js';
import type { MailConfig } from '../mail/config.js';
import {
  type MessageMail,
  renderDigestMail,
  renderMessageMail,
  renderNotificationMail,
  renderTestMail,
  subjectLine,
} from '../mail/templates.js';
import { newId } from '../util.js';
import type { ServiceContext } from './context.js';

/** Runtime settings of the mail service (tests inject the clock). */
export interface MailServiceConfig {
  /** Clock in ms (default `Date.now`). */
  now?: () => number;
}

/** One row of a claimed mail (what the dispatcher renders). */
export interface MailJobRow {
  id: string;
  kind: MailKind;
  projectId: string | null;
  payload: unknown;
}

/**
 * A claimed mail: the rows it sends (one `digest` / `test` / `message` row, or 1..MAIL_LIMITS.maxItemsPerMail
 * `notification` rows of one user and address), leased under `batchId` until `recordAttempt`.
 */
export interface MailJob {
  batchId: string;
  /** Null for a `message` to an address that is not a user. */
  userId: string | null;
  toEmail: string;
  kind: MailKind;
  rows: MailJobRow[];
}

/** Outcome of one send of a mail (built by the dispatcher from the transport result). */
export interface MailAttemptResult {
  ok: boolean;
  messageId?: string | null;
  error?: string | null;
  /** A permanent SMTP error (5xx) or an unrenderable payload: fail at once, no retry. */
  permanent?: boolean;
}

/** `enqueueMessage` input: a mail the caller rendered, to any address (user or not). */
export interface EnqueueMessageInput extends MessageMail {
  to: string;
  /** The user the mail is for, when it is one (shown in the log; a deactivated user's row fails). Default null. */
  userId?: string | null;
  projectId?: string | null;
}

export type MailService = ReturnType<typeof createMailService>;

type Row = typeof mailDeliveries.$inferSelect;

export const ERROR_MAX = 500;
export const USER_DEACTIVATED_ERROR = 'user deactivated';
/** Candidate rows read per claim pass (grouped into mails in memory). */
const CLAIM_SCAN = 500;

const iso = (ms: number) => new Date(ms).toISOString();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
// rowid breaks ties between rows written in the same millisecond.
const newestFirst = [desc(mailDeliveries.createdAt), desc(sql`${mailDeliveries}.rowid`)];
/** Subjects only (links are not part of them), so any base URL does. */
const SUBJECT_CTX = { publicUrl: 'http://localhost' };

/** The subject a row renders to on its own (the log shows it); falls back to the kind for a broken payload. */
export function mailSubject(kind: MailKind, payload: unknown, toEmail: string): string {
  try {
    if (kind === 'notification') return renderNotificationMail([payload as MailNotificationItem], SUBJECT_CTX).subject;
    if (kind === 'digest') return renderDigestMail(payload as ProjectDigest, SUBJECT_CTX).subject;
    if (kind === 'message') return renderMessageMail(payload).subject;
    return renderTestMail(SUBJECT_CTX, toEmail).subject;
  } catch {
    return `AWM: ${kind}`;
  }
}

/**
 * Email outbox (CONTRACT "Email"): `mail_deliveries` rows written by the email channel adapter, the digest and the
 * test route, and the claim / record / recover / prune steps the mail dispatcher runs. The enqueue functions only
 * insert (safe inside a producer's transaction) and wake the dispatcher after the commit. No activity rows, no
 * client events: the mail log is a setting, polled by the admin panel.
 */
export function createMailService(ctx: ServiceContext, config: MailServiceConfig = {}) {
  const { db } = ctx;
  const clock = () => (config.now ?? Date.now)();
  const listeners = new Set<() => void>();

  /** Wakes the dispatcher once the surrounding transaction commits (dropped on rollback). */
  const wake = () =>
    ctx.afterCommit(() => {
      for (const fn of listeners) fn();
    });

  const getRow = (id: string): Row | null =>
    db.select().from(mailDeliveries).where(eq(mailDeliveries.id, id)).get() ?? null;
  const mustGetRow = (id: string): Row => {
    const row = getRow(id);
    if (!row) throw new NotFoundError('Mail delivery', id);
    return row;
  };
  const getUser = (id: string) =>
    db
      .select({ id: users.id, name: users.name, email: users.email, deactivatedAt: users.deactivatedAt })
      .from(users)
      .where(eq(users.id, id))
      .get() ?? null;

  const userNames = (ids: (string | null)[]): Map<string, string> => {
    const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
    if (wanted.length === 0) return new Map();
    const rows = db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, wanted)).all();
    return new Map(rows.map((r) => [r.id, r.name]));
  };

  /** `userName` is null exactly when the row has no user. */
  const toDelivery = (row: Row, userName: string | null): MailDelivery => ({
    id: row.id,
    userId: row.userId,
    userName,
    toEmail: row.toEmail,
    kind: row.kind,
    projectId: row.projectId,
    subject: mailSubject(row.kind, row.payload, row.toEmail),
    status: row.status,
    attempts: row.attempts,
    error: row.error,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
  });
  const deliveryOf = (row: Row): MailDelivery =>
    toDelivery(row, row.userId === null ? null : (getUser(row.userId)?.name ?? ''));

  /** Active user with an address, else null. */
  const recipientOf = (userId: string) => {
    const u = getUser(userId);
    return u && u.deactivatedAt === null && u.email ? { ...u, email: u.email } : null;
  };

  /** `createdAt` = nowMs, `sendAfter` = nowMs + delayMs: one clock read per row, so the gap is exactly delayMs. */
  function insert(
    userId: string | null,
    toEmail: string,
    kind: MailKind,
    projectId: string | null,
    payload: unknown,
    nowMs: number,
    delayMs = 0,
  ): Row {
    const ts = iso(nowMs);
    const due = iso(nowMs + delayMs);
    const row = db
      .insert(mailDeliveries)
      .values({
        id: newId(),
        userId,
        toEmail,
        kind,
        projectId,
        payload,
        status: 'pending',
        sendAfter: due,
        nextAttemptAt: due,
        createdAt: ts,
      })
      .returning()
      .get();
    wake();
    return row;
  }

  /** Lease the rows under a fresh batch id; returns the job. */
  function lease(rows: Row[], nowMs: number, leaseMs: number): MailJob {
    const batchId = newId();
    db.update(mailDeliveries)
      .set({ leaseUntil: iso(nowMs + leaseMs), batchId })
      .where(
        inArray(
          mailDeliveries.id,
          rows.map((r) => r.id),
        ),
      )
      .run();
    const first = rows[0]!;
    return {
      batchId,
      userId: first.userId,
      toEmail: first.toEmail,
      kind: first.kind,
      rows: rows.map((r) => ({ id: r.id, kind: r.kind, projectId: r.projectId, payload: r.payload })),
    };
  }

  /** Pending, due and not leased (an expired lease counts as free). */
  const claimable = (nowIso: string) =>
    and(
      eq(mailDeliveries.status, 'pending'),
      sql`${mailDeliveries.nextAttemptAt} <= ${nowIso}`,
      or(sql`${mailDeliveries.leaseUntil} IS NULL`, sql`${mailDeliveries.leaseUntil} <= ${nowIso}`),
    );

  return {
    /** Subscribe to "a row became due or was queued" (the dispatcher kicks a pass); returns the unsubscribe function. */
    onEnqueued(fn: () => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    /**
     * Queues one routed notification for the user (CONTRACT "Email"). Waits MAIL_LIMITS.batchWindowMs so close
     * events merge into one mail, unless `immediate` (`needsInput`, `mentioned`). Returns null without a row when the
     * user is unknown, deactivated or has no address. Only an insert: safe inside the producer's transaction.
     */
    enqueueNotification(
      userId: string,
      item: MailNotificationItem,
      opts: { immediate?: boolean; projectId?: string | null } = {},
    ): MailDelivery | null {
      const u = recipientOf(userId);
      if (!u) return null;
      const row = insert(
        u.id,
        u.email,
        'notification',
        opts.projectId ?? null,
        item,
        clock(),
        opts.immediate ? 0 : MAIL_LIMITS.batchWindowMs,
      );
      return toDelivery(row, u.name);
    },

    /** Queues the project digest mail for one user (sent at once, its own mail); null like `enqueueNotification`. */
    enqueueDigest(userId: string, projectId: string, digest: ProjectDigest): MailDelivery | null {
      const u = recipientOf(userId);
      if (!u) return null;
      const row = insert(u.id, u.email, 'digest', projectId, digest, clock());
      return toDelivery(row, u.name);
    },

    /**
     * Queues a test mail to the user's address (`POST /api/me/email/test`). ConflictError without an address or for a
     * deactivated user, RateLimitedError within MAIL_LIMITS.testCooldownMs of the user's previous test mail.
     */
    enqueueTest(userId: string): MailDelivery {
      return ctx.mutate(() => {
        const u = getUser(userId);
        if (!u) throw new NotFoundError('User', userId);
        if (u.deactivatedAt !== null) throw new ConflictError('User is deactivated');
        if (!u.email) throw new ConflictError('Add an email address first');
        const nowMs = clock();
        const last = db
          .select({ createdAt: mailDeliveries.createdAt })
          .from(mailDeliveries)
          .where(and(eq(mailDeliveries.userId, userId), eq(mailDeliveries.kind, 'test')))
          .orderBy(...newestFirst)
          .limit(1)
          .get();
        const waitMs = last ? Date.parse(last.createdAt) + MAIL_LIMITS.testCooldownMs - nowMs : 0;
        if (waitMs > 0) {
          const sec = Math.max(1, Math.ceil(waitMs / 1000));
          throw new RateLimitedError(`A test mail was sent recently; try again in ${sec} s`, sec);
        }
        return toDelivery(insert(u.id, u.email, 'test', null, {}, nowMs), u.name);
      });
    },

    /**
     * Queues a mail the caller rendered (kind `message`) to any address, also one that is not a user (invites). The
     * address is normalised like a user's (EmailSchema), the subject made one line and capped like the templates do;
     * `text` and `html` are sent as given. Due at once and always a mail of its own; retried, logged and leased like
     * every row. InvalidInputError for a bad address or an empty subject, NotFoundError for an unknown `userId`. Only
     * an insert (the dispatcher wakes after the commit): safe inside the producer's transaction.
     */
    enqueueMessage(input: EnqueueMessageInput): MailDelivery {
      const to = EmailSchema.safeParse(input.to);
      if (!to.success) throw new InvalidInputError(`Invalid email address: ${String(input.to).slice(0, 100)}`);
      const subject = subjectLine(input.subject);
      if (!subject) throw new InvalidInputError('A mail needs a subject');
      return ctx.mutate(() => {
        const userId = input.userId ?? null;
        const u = userId === null ? null : getUser(userId);
        if (userId !== null && !u) throw new NotFoundError('User', userId);
        const payload: MessageMail = { subject, text: input.text, html: input.html };
        const row = insert(userId, to.data, 'message', input.projectId ?? null, payload, clock());
        return toDelivery(row, u?.name ?? null);
      });
    },

    /**
     * Dispatcher: leases up to `limit` mails of due rows. Notification rows of one user and address merge into one
     * mail (at most MAIL_LIMITS.maxItemsPerMail, oldest first); digest, test and message rows are always a mail of
     * their own. Due rows of a deactivated user fail ("user deactivated"; rows without a user never do). Atomic
     * (IMMEDIATE transaction), so concurrent claimers (blue/green) never get the same row.
     */
    claimDue(nowMs: number, limit: number, leaseMs: number): MailJob[] {
      if (limit <= 0) return [];
      return ctx.mutate(() => {
        const nowIso = iso(nowMs);
        const rows = db
          .select({ row: mailDeliveries, deactivatedAt: users.deactivatedAt })
          .from(mailDeliveries)
          .leftJoin(users, eq(users.id, mailDeliveries.userId))
          .where(claimable(nowIso))
          .orderBy(mailDeliveries.nextAttemptAt, sql`${mailDeliveries}.rowid`)
          .limit(CLAIM_SCAN)
          .all();
        const dead = rows.filter((r) => r.deactivatedAt !== null).map((r) => r.row.id);
        if (dead.length > 0) {
          db.update(mailDeliveries)
            .set({ status: 'failed', error: USER_DEACTIVATED_ERROR, nextAttemptAt: null, leaseUntil: null })
            .where(inArray(mailDeliveries.id, dead))
            .run();
        }
        const groups: Row[][] = [];
        const open = new Map<string, Row[]>();
        for (const { row, deactivatedAt } of rows) {
          if (deactivatedAt !== null) continue;
          if (row.kind !== 'notification') {
            groups.push([row]);
            continue;
          }
          const key = `${row.userId}\n${row.toEmail}`;
          let group = open.get(key);
          if (!group || group.length >= MAIL_LIMITS.maxItemsPerMail) {
            group = [];
            open.set(key, group);
            groups.push(group);
          }
          group.push(row);
        }
        return groups.slice(0, limit).map((g) => lease(g, nowMs, leaseMs));
      });
    },

    /** Dispatcher (`deliverNow`, the test mail): leases this one row now if it is pending and free; null otherwise. */
    claimById(id: string, nowMs: number, leaseMs: number): MailJob | null {
      return ctx.mutate(() => {
        const row = getRow(id);
        if (!row || row.status !== 'pending') return null;
        if (row.leaseUntil !== null && row.leaseUntil > iso(nowMs)) return null;
        return lease([row], nowMs, leaseMs);
      });
    },

    /**
     * Dispatcher: stores the outcome of one send for every pending row of the batch. Success -> `sent`. A temporary
     * failure goes back to `pending` with backoff (MAIL_RETRY_DELAYS_MS) until MAIL_LIMITS.maxAttempts; a permanent one
     * (5xx), the last attempt or a failed test mail (tried once) -> `failed`.
     */
    recordAttempt(batchId: string, r: MailAttemptResult, nowMs: number = clock()): void {
      ctx.mutate(() => {
        const ts = iso(nowMs);
        const rows = db
          .select()
          .from(mailDeliveries)
          .where(and(eq(mailDeliveries.batchId, batchId), eq(mailDeliveries.status, 'pending')))
          .all();
        for (const row of rows) {
          const attempts = row.attempts + 1;
          const base = { attempts, lastAttemptAt: ts, leaseUntil: null };
          let patch: Partial<Row>;
          if (r.ok) {
            patch = { status: 'sent', sentAt: ts, messageId: r.messageId || null, error: null, nextAttemptAt: null };
          } else {
            const error = clip(r.error || 'send failed', ERROR_MAX);
            const retry = !r.permanent && row.kind !== 'test' && attempts < MAIL_LIMITS.maxAttempts;
            const delay = MAIL_RETRY_DELAYS_MS[Math.min(attempts, MAIL_RETRY_DELAYS_MS.length) - 1]!;
            patch = retry
              ? { status: 'pending', error, nextAttemptAt: iso(nowMs + delay) }
              : { status: 'failed', error, nextAttemptAt: null };
          }
          db.update(mailDeliveries)
            .set({ ...base, ...patch })
            .where(eq(mailDeliveries.id, row.id))
            .run();
        }
      });
    },

    /** Pending rows whose lease expired (crash, stop) lose lease and batch; returns the count (they are claimable again). */
    recoverExpiredLeases(nowMs: number = clock()): number {
      return ctx.mutate(
        () =>
          db
            .update(mailDeliveries)
            .set({ leaseUntil: null, batchId: null })
            .where(and(eq(mailDeliveries.status, 'pending'), lt(mailDeliveries.leaseUntil, iso(nowMs))))
            .run().changes,
      );
    },

    /** Retention: drops `sent` / `failed` rows older than MAIL_LIMITS.retentionDays; returns the count. */
    prune(nowMs: number = clock()): number {
      return ctx.mutate(
        () =>
          db
            .delete(mailDeliveries)
            .where(
              and(
                inArray(mailDeliveries.status, ['sent', 'failed']),
                lt(mailDeliveries.createdAt, iso(nowMs - MAIL_LIMITS.retentionDays * 86_400_000)),
              ),
            )
            .run().changes,
      );
    },

    /** Earliest time (ms) the dispatcher has work: a due row, or the end of a lease; null = nothing pending. */
    nextWakeAt(): number | null {
      const t = db.$client
        .prepare(
          `SELECT MIN(CASE WHEN lease_until IS NOT NULL AND lease_until > next_attempt_at THEN lease_until ELSE next_attempt_at END)
           FROM mail_deliveries WHERE status = 'pending'`,
        )
        .pluck()
        .get() as string | null;
      return t ? Date.parse(t) : null;
    },

    /** Outbox rows by state for the metrics endpoint: `pending` and `failed` (one cheap grouped COUNT). */
    queueCounts(): { pending: number; failed: number } {
      const rows = db
        .select({ status: mailDeliveries.status, n: count() })
        .from(mailDeliveries)
        .where(inArray(mailDeliveries.status, ['pending', 'failed']))
        .groupBy(mailDeliveries.status)
        .all();
      return {
        pending: rows.find((r) => r.status === 'pending')?.n ?? 0,
        failed: rows.find((r) => r.status === 'failed')?.n ?? 0,
      };
    },

    /** `GET /api/mail`: SMTP settings (never credentials) and outbox counters; `enabled: false` when `cfg` is null. */
    status(cfg: MailConfig | null): MailStatus {
      const pending =
        db.select({ n: count() }).from(mailDeliveries).where(eq(mailDeliveries.status, 'pending')).get()?.n ?? 0;
      const since = iso(clock() - 86_400_000);
      const failedLast24h =
        db
          .select({ n: count() })
          .from(mailDeliveries)
          .where(
            and(
              eq(mailDeliveries.status, 'failed'),
              gte(sql`COALESCE(${mailDeliveries.lastAttemptAt}, ${mailDeliveries.createdAt})`, since),
            ),
          )
          .get()?.n ?? 0;
      return {
        enabled: cfg !== null,
        from: cfg?.from ?? null,
        host: cfg?.host ?? null,
        port: cfg?.port ?? null,
        secure: cfg?.secure ?? false,
        pending,
        failedLast24h,
      };
    },

    /** The mail log, newest first; `before` = an id from the previous page (InvalidInputError when unknown). */
    list(q: MailDeliveriesQuery): MailDeliveriesPage {
      const conds = [];
      if (q.status) conds.push(eq(mailDeliveries.status, q.status));
      if (q.before !== undefined) {
        const ref = db.$client
          .prepare('SELECT created_at AS createdAt, rowid AS rid FROM mail_deliveries WHERE id = ?')
          .get(q.before) as { createdAt: string; rid: number } | undefined;
        if (!ref) throw new InvalidInputError(`Unknown mail delivery id for before: ${q.before}`);
        conds.push(
          or(
            lt(mailDeliveries.createdAt, ref.createdAt),
            and(eq(mailDeliveries.createdAt, ref.createdAt), sql`${mailDeliveries}.rowid < ${ref.rid}`),
          ),
        );
      }
      const rows = db
        .select()
        .from(mailDeliveries)
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(...newestFirst)
        .limit(q.limit + 1)
        .all();
      const page = rows.slice(0, q.limit);
      const names = userNames(page.map((r) => r.userId));
      return {
        deliveries: page.map((r) => toDelivery(r, r.userId === null ? null : (names.get(r.userId) ?? ''))),
        nextBefore: rows.length > q.limit ? page[page.length - 1]!.id : null,
      };
    },

    /** One row; NotFoundError when unknown. */
    get: (id: string): MailDelivery => deliveryOf(mustGetRow(id)),

    /**
     * `failed` -> `pending` now with a fresh attempt budget. A user's notification / digest / test mail goes to the
     * user's current address; a `message` keeps its address (it was addressed explicitly). NotFoundError when unknown;
     * ConflictError unless failed, or when the row's user is deactivated or (not a message) has no address any more.
     */
    retry(id: string): MailDelivery {
      return ctx.mutate(() => {
        const row = mustGetRow(id);
        if (row.status !== 'failed')
          throw new ConflictError(`Only failed mails can be retried (status: ${row.status})`);
        let toEmail = row.toEmail;
        let userName: string | null = null;
        if (row.userId !== null) {
          const u = getUser(row.userId);
          if (!u || u.deactivatedAt !== null) throw new ConflictError('User is deactivated');
          userName = u.name;
          if (row.kind !== 'message') {
            if (!u.email) throw new ConflictError('User has no email address');
            toEmail = u.email;
          }
        }
        const ts = iso(clock());
        const updated = db
          .update(mailDeliveries)
          .set({
            status: 'pending',
            toEmail,
            attempts: 0,
            nextAttemptAt: ts,
            leaseUntil: null,
            batchId: null,
            error: null,
            lastAttemptAt: null,
          })
          .where(eq(mailDeliveries.id, id))
          .returning()
          .get();
        wake();
        return toDelivery(updated, userName);
      });
    },
  };
}
