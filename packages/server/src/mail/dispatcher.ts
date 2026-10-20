import type { MailDelivery, MailNotificationItem, ProjectDigest } from '@awm/shared';
import { logger } from '../log.js';
import type { MailAttemptResult, MailJob, MailService } from '../services/index.js';
import {
  type MailContext,
  renderDigestMail,
  renderMessageMail,
  renderNotificationMail,
  renderTestMail,
} from './templates.js';
import { isPermanentMailError, type MailMessage, type MailTransport } from './transport.js';

export const MAIL_DISPATCH_MAX_IDLE_MS = 30_000;
/** Longer than the transport's worst case (connect + greeting + socket timeouts of 15 s each). */
export const MAIL_LEASE_MS = 120_000;
export const MAIL_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** How long `deliverNow` waits for the first attempt before answering with the row as it is. */
export const MAIL_DELIVER_NOW_WAIT_MS = 20_000;
/** How long `stop()` waits for sends in flight (their leases expire otherwise and they are sent again later). */
export const MAIL_STOP_WAIT_MS = 5_000;

export interface MailDispatcherOptions {
  /** SMTP transport (tests inject a fake). */
  transport: MailTransport;
  /** Base URL for links in mails, read on every send (`AWM_PUBLIC_URL`, else the server URL once it listens). */
  publicUrl: () => string;
  /** Mails in flight at once (default 2). */
  concurrency?: number;
  /** Lease of a claimed mail (default MAIL_LEASE_MS). */
  leaseMs?: number;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

export interface MailDispatcher {
  start(): void;
  /** Stops claiming and waits up to MAIL_STOP_WAIT_MS for sends in flight. */
  stop(): Promise<void>;
  /** Schedules a claim pass on the next tick. */
  kick(): void;
  /**
   * Sends this pending row now (the test mail) and resolves with its state after the first attempt, or as it is when
   * the dispatcher is not running or the attempt takes longer than MAIL_DELIVER_NOW_WAIT_MS.
   */
  deliverNow(id: string): Promise<MailDelivery>;
  /** Resolves once nothing is in flight (tests). */
  idle(): Promise<void>;
}

/** Renders the mail of a claimed job (pure; throws on a payload it cannot render). */
export function renderJob(job: MailJob, ctx: MailContext): MailMessage {
  const rendered =
    job.kind === 'notification'
      ? renderNotificationMail(
          job.rows.map((r) => r.payload as MailNotificationItem),
          ctx,
        )
      : job.kind === 'digest'
        ? renderDigestMail(job.rows[0]!.payload as ProjectDigest, ctx)
        : job.kind === 'message'
          ? renderMessageMail(job.rows[0]!.payload)
          : renderTestMail(ctx, job.toEmail);
  return { to: job.toEmail, ...rendered };
}

const errorText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim() || 'send failed';

/**
 * Background sender of the mail outbox (CONTRACT "Email"), started by `startServer` only when SMTP is configured,
 * in every instance (rows are leased). Wakes when a row is queued (`mail.onEnqueued`, after the commit) and on a
 * timer at the earliest due row (capped at 30 s, so rows written by the other blue/green colour are picked up).
 * SMTP never runs inside a transaction: `claimDue` (tx) -> send (async) -> `recordAttempt` (tx). Prunes hourly.
 */
export function createMailDispatcher(
  mail: Pick<
    MailService,
    'claimDue' | 'claimById' | 'recordAttempt' | 'recoverExpiredLeases' | 'prune' | 'nextWakeAt' | 'get' | 'onEnqueued'
  >,
  opts: MailDispatcherOptions,
): MailDispatcher {
  const concurrency = opts.concurrency ?? 2;
  const leaseMs = opts.leaseMs ?? MAIL_LEASE_MS;
  const clock = opts.now ?? Date.now;
  const onError = opts.onError ?? ((err: unknown) => logger('mail').error('mail dispatcher failed', { err }));

  let running = false;
  /** Set once `stop()` gave up waiting: late results are dropped (the DB may be closed). */
  let closed = false;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastPrune = 0;
  let unsubscribe: (() => void) | undefined;
  /** In-flight sends by batch id; `byRow` maps a row id to its batch (for `deliverNow`). */
  const inFlight = new Map<string, Promise<void>>();
  const byRow = new Map<string, string>();

  async function attempt(job: MailJob): Promise<MailAttemptResult> {
    let msg: MailMessage;
    try {
      msg = renderJob(job, { publicUrl: opts.publicUrl() });
    } catch (err) {
      return { ok: false, permanent: true, error: `render failed: ${errorText(err)}` };
    }
    try {
      const { messageId } = await opts.transport.send(msg);
      return { ok: true, messageId };
    } catch (err) {
      return { ok: false, permanent: isPermanentMailError(err), error: errorText(err) };
    }
  }

  async function run(job: MailJob): Promise<void> {
    const result = await attempt(job);
    if (closed) return;
    try {
      mail.recordAttempt(job.batchId, result, clock());
    } catch (err) {
      onError(err);
    }
  }

  function launch(job: MailJob): Promise<void> {
    const p = run(job)
      .catch(onError)
      .finally(() => {
        inFlight.delete(job.batchId);
        for (const r of job.rows) byRow.delete(r.id);
        kick();
      });
    inFlight.set(job.batchId, p);
    for (const r of job.rows) byRow.set(r.id, job.batchId);
    return p;
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!running) return;
    let next: number | null = null;
    try {
      next = mail.nextWakeAt();
    } catch (err) {
      onError(err);
    }
    const wait =
      next === null ? MAIL_DISPATCH_MAX_IDLE_MS : Math.min(MAIL_DISPATCH_MAX_IDLE_MS, Math.max(0, next - clock()) + 5);
    timer = setTimeout(tick, wait);
    timer.unref?.();
  }

  function tick() {
    scheduled = false;
    if (!running) return;
    try {
      const nowMs = clock();
      if (nowMs - lastPrune >= MAIL_PRUNE_INTERVAL_MS) {
        lastPrune = nowMs;
        mail.prune(nowMs);
      }
      mail.recoverExpiredLeases(nowMs);
      const free = concurrency - inFlight.size;
      if (free > 0) for (const job of mail.claimDue(nowMs, free, leaseMs)) launch(job);
    } catch (err) {
      onError(err);
    }
    schedule();
  }

  function kick() {
    if (!running || scheduled) return;
    scheduled = true;
    setImmediate(tick);
  }

  const waitAtMost = async (p: Promise<unknown>, ms: number) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p, new Promise<void>((resolve) => (t = setTimeout(resolve, ms)))]);
    if (t) clearTimeout(t);
  };

  return {
    start() {
      if (running) return;
      running = true;
      closed = false;
      unsubscribe = mail.onEnqueued(kick);
      kick();
    },

    async stop() {
      if (!running) return;
      running = false;
      unsubscribe?.();
      if (timer) clearTimeout(timer);
      await waitAtMost(Promise.allSettled([...inFlight.values()]), MAIL_STOP_WAIT_MS);
      closed = true;
    },

    kick,

    async deliverNow(id) {
      if (running) {
        const batch = byRow.get(id);
        let p = batch ? inFlight.get(batch) : undefined;
        if (!p) {
          const job = mail.claimById(id, clock(), leaseMs);
          if (job) p = launch(job);
        }
        if (p) await waitAtMost(p, MAIL_DELIVER_NOW_WAIT_MS);
      }
      return mail.get(id);
    },

    async idle() {
      while (inFlight.size > 0 || scheduled) {
        await Promise.allSettled([...inFlight.values()]);
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}
