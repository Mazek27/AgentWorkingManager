import {
  MAIL_LIMITS,
  MAIL_RETRY_DELAYS_MS,
  MailDeliverySchema,
  type MailNotificationItem,
  MailStatusSchema,
  type ProjectDigest,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError, RateLimitedError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { USER_DEACTIVATED_ERROR } from './mail.js';

const T0 = Date.parse('2026-10-13T10:00:00.000Z');
let t: number;
let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  t = T0;
  svc = createServices(opened.db, new EventBus(), { mail: { now: () => t } });
});
afterEach(() => sqlite.close());

const setEmail = (userId: string, email: string | null) =>
  sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
const user = (name: string, email: string | null = `${name.toLowerCase()}@example.com`) => {
  const { user: u } = svc.users.create({ name, role: 'member' });
  setEmail(u.id, email);
  return u;
};
const item = (n: number, over: Partial<MailNotificationItem> = {}): MailNotificationItem => ({
  title: `Task ${n}`,
  body: `body ${n}`,
  url: `/tasks/t${n}`,
  kind: 'done',
  reason: 'watching',
  projectName: 'Proj',
  actorName: 'Ann',
  ...over,
});
const sec = { total: 0, items: [] };
const digest = {
  project: { id: 'p', name: 'Proj' },
  since: '2026-10-12T10:00:00.000Z',
  until: '2026-10-13T10:00:00.000Z',
  generatedAt: '2026-10-13T10:00:00.000Z',
  statusCounts: { todo: 1, in_progress: 0, in_review: 0, blocked: 0, done: 2 },
  closed: sec,
  opened: sec,
  blocked: sec,
  questions: sec,
  inReview: sec,
  orphaned: sec,
  overdue: sec,
  agents: sec,
  completedSprints: sec,
  activeSprint: null,
} as unknown as ProjectDigest;
const row = (id: string) =>
  sqlite.prepare('SELECT * FROM mail_deliveries WHERE id = ?').get(id) as Record<string, unknown>;

describe('mail service: enqueue', () => {
  it('queues a notification after the batch window (immediate: now) and skips users without address or deactivated', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1));
    expect(MailDeliverySchema.parse(d)).toMatchObject({
      userId: ann.id,
      userName: 'Ann',
      toEmail: 'ann@example.com',
      kind: 'notification',
      status: 'pending',
      subject: 'AWM: Task 1',
      attempts: 0,
    });
    expect(row(d!.id).send_after).toBe(new Date(T0 + MAIL_LIMITS.batchWindowMs).toISOString());
    const now = svc.mail.enqueueNotification(ann.id, item(2), { immediate: true, projectId: 'p1' })!;
    expect(row(now.id)).toMatchObject({
      send_after: new Date(T0).toISOString(),
      next_attempt_at: new Date(T0).toISOString(),
      project_id: 'p1',
    });

    const bob = user('Bob', null);
    expect(svc.mail.enqueueNotification(bob.id, item(3))).toBeNull();
    expect(svc.mail.enqueueDigest(bob.id, 'p', digest)).toBeNull();
    expect(svc.mail.enqueueNotification('nope', item(3))).toBeNull();
    const cid = user('Cid');
    svc.users.update(cid.id, { active: false });
    expect(svc.mail.enqueueNotification(cid.id, item(4))).toBeNull();
  });

  it('reads the clock once per row: sendAfter - createdAt is exactly the batch window even when the clock ticks', () => {
    const tick = openDb(':memory:');
    try {
      const ticking = createServices(tick.db, new EventBus(), { mail: { now: () => t++ } });
      const u = ticking.users.create({ name: 'Tick', role: 'member' }).user;
      tick.sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run('tick@example.com', u.id);
      const at = (id: string) =>
        tick.sqlite.prepare('SELECT created_at, send_after FROM mail_deliveries WHERE id = ?').get(id) as {
          created_at: string;
          send_after: string;
        };
      const batched = at(ticking.mail.enqueueNotification(u.id, item(1))!.id);
      expect(Date.parse(batched.send_after) - Date.parse(batched.created_at)).toBe(MAIL_LIMITS.batchWindowMs);
      const immediate = at(ticking.mail.enqueueNotification(u.id, item(2), { immediate: true })!.id);
      expect(immediate.send_after).toBe(immediate.created_at);
    } finally {
      tick.sqlite.close();
    }
  });

  it('is only an insert inside a producer transaction (rolled back with it); wakes the dispatcher hook', () => {
    const ann = user('Ann');
    expect(() =>
      sqlite.transaction(() => {
        svc.mail.enqueueNotification(ann.id, item(1));
        throw new Error('rollback');
      })(),
    ).toThrow('rollback');
    expect(svc.mail.list({ limit: 50 }).deliveries).toHaveLength(0);
    const kicks: number[] = [];
    const off = svc.mail.onEnqueued(() => kicks.push(1));
    svc.mail.enqueueNotification(ann.id, item(1));
    off();
    svc.mail.enqueueNotification(ann.id, item(2));
    expect(kicks).toHaveLength(1);
  });

  it('queueCounts counts pending and failed rows', () => {
    expect(svc.mail.queueCounts()).toEqual({ pending: 0, failed: 0 });
    const d = svc.mail.enqueueTest(user('Ann').id);
    expect(svc.mail.queueCounts()).toEqual({ pending: 1, failed: 0 });
    sqlite.prepare("UPDATE mail_deliveries SET status = 'failed' WHERE id = ?").run(d.id);
    expect(svc.mail.queueCounts()).toEqual({ pending: 0, failed: 1 });
  });

  it('enqueueTest: 409 without address or deactivated, 404 unknown, 429 within the cooldown', () => {
    const ann = user('Ann');
    const bob = user('Bob', null);
    expect(() => svc.mail.enqueueTest(bob.id)).toThrow(ConflictError);
    expect(() => svc.mail.enqueueTest('nope')).toThrow(NotFoundError);
    const d = svc.mail.enqueueTest(ann.id);
    expect(d).toMatchObject({ kind: 'test', subject: 'AWM: test mail', status: 'pending' });
    t += MAIL_LIMITS.testCooldownMs - 1000;
    let err: unknown;
    try {
      svc.mail.enqueueTest(ann.id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterSec).toBe(1);
    t += 1000;
    expect(svc.mail.enqueueTest(ann.id).kind).toBe('test');
  });
});

describe('mail service: claim / record', () => {
  it('merges due notification rows of one user into one mail; digest and test rows are their own; not-yet-due rows wait', () => {
    const ann = user('Ann');
    const bob = user('Bob');
    const a1 = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    const a2 = svc.mail.enqueueNotification(ann.id, item(2), { immediate: true })!;
    const later = svc.mail.enqueueNotification(ann.id, item(3))!;
    const b1 = svc.mail.enqueueNotification(bob.id, item(4), { immediate: true })!;
    const dg = svc.mail.enqueueDigest(ann.id, 'p', digest)!;
    const tst = svc.mail.enqueueTest(ann.id);

    const jobs = svc.mail.claimDue(t, 10, 60_000);
    expect(jobs.map((j) => [j.userId, j.kind, j.rows.map((r) => r.id)])).toEqual([
      [ann.id, 'notification', [a1.id, a2.id]],
      [bob.id, 'notification', [b1.id]],
      [ann.id, 'digest', [dg.id]],
      [ann.id, 'test', [tst.id]],
    ]);
    expect(row(later.id).batch_id).toBeNull();
    // Leased rows are not claimed again.
    expect(svc.mail.claimDue(t, 10, 60_000)).toEqual([]);
    expect(svc.mail.nextWakeAt()).toBe(t + 60_000);
  });

  it('caps a mail at maxItemsPerMail rows and honours the job limit', () => {
    const ann = user('Ann');
    for (let i = 0; i < MAIL_LIMITS.maxItemsPerMail + 3; i++)
      svc.mail.enqueueNotification(ann.id, item(i), { immediate: true });
    const first = svc.mail.claimDue(t, 1, 60_000);
    expect(first).toHaveLength(1);
    expect(first[0]!.rows).toHaveLength(MAIL_LIMITS.maxItemsPerMail);
    const rest = svc.mail.claimDue(t, 5, 60_000);
    expect(rest.map((j) => j.rows.length)).toEqual([3]);
  });

  it('success marks every row of the batch sent', () => {
    const ann = user('Ann');
    svc.mail.enqueueNotification(ann.id, item(1), { immediate: true });
    svc.mail.enqueueNotification(ann.id, item(2), { immediate: true });
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    svc.mail.recordAttempt(job!.batchId, { ok: true, messageId: '<m1@x>' }, t + 10);
    for (const r of job!.rows)
      expect(row(r.id)).toMatchObject({
        status: 'sent',
        attempts: 1,
        message_id: '<m1@x>',
        lease_until: null,
        sent_at: new Date(t + 10).toISOString(),
      });
    expect(svc.mail.nextWakeAt()).toBeNull();
  });

  it('temporary failures back off 1 min, 5 min, 30 min, 2 h and fail after maxAttempts', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    for (let attempt = 1; attempt <= MAIL_LIMITS.maxAttempts; attempt++) {
      const jobs = svc.mail.claimDue(t, 5, 60_000);
      expect(jobs).toHaveLength(1);
      svc.mail.recordAttempt(jobs[0]!.batchId, { ok: false, error: 'connection refused' }, t);
      const r = row(d.id);
      expect(r.attempts).toBe(attempt);
      if (attempt < MAIL_LIMITS.maxAttempts) {
        const delay = MAIL_RETRY_DELAYS_MS[attempt - 1]!;
        expect(r).toMatchObject({
          status: 'pending',
          next_attempt_at: new Date(t + delay).toISOString(),
          error: 'connection refused',
        });
        expect(svc.mail.claimDue(t + delay - 1, 5, 60_000)).toEqual([]);
        t += delay;
      } else {
        expect(r).toMatchObject({ status: 'failed', next_attempt_at: null });
      }
    }
  });

  it('a permanent error fails at once; a failed test mail is not retried', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    svc.mail.recordAttempt(job!.batchId, { ok: false, permanent: true, error: '550 no such user' }, t);
    expect(row(d.id)).toMatchObject({ status: 'failed', attempts: 1, error: '550 no such user' });

    const tst = svc.mail.enqueueTest(ann.id);
    const [tj] = svc.mail.claimDue(t, 5, 60_000);
    svc.mail.recordAttempt(tj!.batchId, { ok: false, error: 'timeout' }, t);
    expect(row(tst.id).status).toBe('failed');
  });

  it('an expired lease makes the rows claimable again (recoverExpiredLeases clears it)', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    expect(svc.mail.claimById(d.id, t + 1000, 60_000)).toBeNull();
    t += 60_001;
    expect(svc.mail.recoverExpiredLeases(t)).toBe(1);
    expect(row(d.id)).toMatchObject({ lease_until: null, batch_id: null, status: 'pending', attempts: 0 });
    const [again] = svc.mail.claimDue(t, 5, 60_000);
    expect(again!.rows[0]!.id).toBe(d.id);
    // A late result of the old batch changes nothing.
    svc.mail.recordAttempt(job!.batchId, { ok: true, messageId: 'late' }, t);
    expect(row(d.id).status).toBe('pending');
  });

  it('due rows of a deactivated user fail instead of being sent', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    svc.users.update(ann.id, { active: false });
    expect(svc.mail.claimDue(t, 5, 60_000)).toEqual([]);
    expect(row(d.id)).toMatchObject({ status: 'failed', error: USER_DEACTIVATED_ERROR });
  });

  it('prune drops sent / failed rows older than retentionDays, keeps pending ones', () => {
    const ann = user('Ann');
    const sent = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    svc.mail.recordAttempt(job!.batchId, { ok: true, messageId: 'x' }, t);
    const pending = svc.mail.enqueueNotification(ann.id, item(2))!;
    expect(svc.mail.prune(t + MAIL_LIMITS.retentionDays * 86_400_000 - 1)).toBe(0);
    expect(svc.mail.prune(t + MAIL_LIMITS.retentionDays * 86_400_000 + 1)).toBe(1);
    expect(row(sent.id)).toBeUndefined();
    expect(row(pending.id).status).toBe('pending');
  });
});

describe('mail service: status, list, retry', () => {
  it('status counts pending and failed in the last 24 h; never credentials', () => {
    const ann = user('Ann');
    svc.mail.enqueueNotification(ann.id, item(1));
    const f = svc.mail.enqueueNotification(ann.id, item(2), { immediate: true })!;
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    expect(job!.rows[0]!.id).toBe(f.id);
    svc.mail.recordAttempt(job!.batchId, { ok: false, permanent: true, error: '550' }, t);
    const cfg = {
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      user: 'u',
      pass: 'secret',
      from: 'AWM <awm@example.com>',
    };
    const st = svc.mail.status(cfg);
    expect(MailStatusSchema.parse(st)).toEqual({
      enabled: true,
      from: 'AWM <awm@example.com>',
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      pending: 1,
      failedLast24h: 1,
    });
    expect(JSON.stringify(st)).not.toContain('secret');
    expect(svc.mail.status(null)).toMatchObject({ enabled: false, from: null, host: null, port: null, pending: 1 });
    t += 86_400_001;
    expect(svc.mail.status(null).failedLast24h).toBe(0);
  });

  it('lists newest first with status filter and before-cursor pages', () => {
    const ann = user('Ann');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(svc.mail.enqueueNotification(ann.id, item(i))!.id);
      t += 1000;
    }
    const p1 = svc.mail.list({ limit: 2 });
    expect(p1.deliveries.map((d) => d.id)).toEqual([ids[4], ids[3]]);
    expect(p1.nextBefore).toBe(ids[3]);
    const p2 = svc.mail.list({ limit: 2, before: p1.nextBefore! });
    expect(p2.deliveries.map((d) => d.id)).toEqual([ids[2], ids[1]]);
    const p3 = svc.mail.list({ limit: 2, before: p2.nextBefore! });
    expect(p3).toMatchObject({ nextBefore: null });
    expect(p3.deliveries.map((d) => d.id)).toEqual([ids[0]]);
    expect(svc.mail.list({ limit: 50, status: 'sent' }).deliveries).toEqual([]);
    expect(() => svc.mail.list({ limit: 2, before: 'nope' })).toThrow(InvalidInputError);
  });

  it('retry: failed only (409 otherwise, 404 unknown), fresh attempts, current address, wakes the dispatcher', () => {
    const ann = user('Ann');
    const d = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!;
    expect(() => svc.mail.retry(d.id)).toThrow(ConflictError);
    expect(() => svc.mail.retry('nope')).toThrow(NotFoundError);
    const [job] = svc.mail.claimDue(t, 5, 60_000);
    svc.mail.recordAttempt(job!.batchId, { ok: false, permanent: true, error: '550' }, t);
    setEmail(ann.id, 'ann@fixed.example.com');
    const kicks: number[] = [];
    svc.mail.onEnqueued(() => kicks.push(1));
    const r = svc.mail.retry(d.id);
    expect(r).toMatchObject({ status: 'pending', attempts: 0, error: null, toEmail: 'ann@fixed.example.com' });
    expect(kicks).toHaveLength(1);
    expect(svc.mail.claimDue(t, 5, 60_000)).toHaveLength(1);
    expect(svc.mail.get(d.id).id).toBe(d.id);
    expect(() => svc.mail.get('nope')).toThrow(NotFoundError);
  });
});

describe('mail service: enqueueMessage (pre-rendered mail to any address)', () => {
  const msg = (over: Partial<Parameters<Services['mail']['enqueueMessage']>[0]> = {}) => ({
    to: 'guest@example.com',
    subject: 'You are invited',
    text: 'Join: https://awm.example.com/invite/x',
    html: '<p>Join</p>',
    ...over,
  });

  it('queues a message to a non-user due at once, normalising address and subject; payload as given', () => {
    const d = svc.mail.enqueueMessage(
      msg({ to: '  Guest@Example.COM ', subject: '  You are\n invited  ', projectId: 'p1' }),
    );
    expect(MailDeliverySchema.parse(d)).toMatchObject({
      userId: null,
      userName: null,
      toEmail: 'guest@example.com',
      kind: 'message',
      projectId: 'p1',
      subject: 'You are invited',
      status: 'pending',
      attempts: 0,
    });
    expect(row(d.id)).toMatchObject({
      user_id: null,
      send_after: new Date(T0).toISOString(),
      next_attempt_at: new Date(T0).toISOString(),
    });
    expect(JSON.parse(row(d.id).payload as string)).toEqual({
      subject: 'You are invited',
      text: 'Join: https://awm.example.com/invite/x',
      html: '<p>Join</p>',
    });
    expect(svc.mail.enqueueMessage(msg({ subject: 'x'.repeat(300) })).subject).toHaveLength(200);
    expect(svc.mail.get(d.id)).toMatchObject({ userId: null, userName: null });
    expect(svc.mail.list({ limit: 50 }).deliveries.map((x) => x.userName)).toEqual([null, null]);
  });

  it('InvalidInputError for a bad address or an empty subject, NotFoundError for an unknown user; a known user is named', () => {
    expect(() => svc.mail.enqueueMessage(msg({ to: 'not-an-address' }))).toThrow(InvalidInputError);
    expect(() => svc.mail.enqueueMessage(msg({ to: '' }))).toThrow(InvalidInputError);
    expect(() => svc.mail.enqueueMessage(msg({ subject: ' \n ' }))).toThrow(InvalidInputError);
    expect(() => svc.mail.enqueueMessage(msg({ userId: 'nope' }))).toThrow(NotFoundError);
    expect(svc.mail.list({ limit: 50 }).deliveries).toHaveLength(0);
    const ann = user('Ann');
    expect(svc.mail.enqueueMessage(msg({ userId: ann.id, to: 'other@example.com' }))).toMatchObject({
      userId: ann.id,
      userName: 'Ann',
      toEmail: 'other@example.com',
    });
  });

  it('is only an insert inside a producer transaction (rolled back with it); wakes the dispatcher once queued', () => {
    const kicks: number[] = [];
    svc.mail.onEnqueued(() => kicks.push(1));
    expect(() =>
      sqlite.transaction(() => {
        svc.mail.enqueueMessage(msg());
        throw new Error('rollback');
      })(),
    ).toThrow('rollback');
    expect(svc.mail.list({ limit: 50 }).deliveries).toHaveLength(0);
    // A raw outer transaction is invisible to the service context (a producer service uses ctx.mutate, whose
    // afterCommit drops the wake on rollback), so only count the wake of a committed enqueue.
    kicks.length = 0;
    svc.mail.enqueueMessage(msg());
    expect(kicks).toHaveLength(1);
  });

  it('is always a mail of its own (never merged), claimed without a user; a deactivated user only fails rows that name it', () => {
    const m1 = svc.mail.enqueueMessage(msg());
    const m2 = svc.mail.enqueueMessage(msg());
    const ann = user('Ann');
    const m3 = svc.mail.enqueueMessage(msg({ userId: ann.id }));
    svc.users.update(ann.id, { active: false });
    const jobs = svc.mail.claimDue(t, 10, 60_000);
    expect(jobs.map((j) => [j.userId, j.kind, j.toEmail, j.rows.map((r) => r.id)])).toEqual([
      [null, 'message', 'guest@example.com', [m1.id]],
      [null, 'message', 'guest@example.com', [m2.id]],
    ]);
    expect(row(m3.id)).toMatchObject({ status: 'failed', error: USER_DEACTIVATED_ERROR });
    svc.mail.recordAttempt(jobs[0]!.batchId, { ok: true, messageId: '<x@test>' }, t);
    expect(svc.mail.get(m1.id)).toMatchObject({ status: 'sent', userName: null });
    // Retried like every row (not tried once like a test mail).
    svc.mail.recordAttempt(jobs[1]!.batchId, { ok: false, error: 'timeout' }, t);
    expect(row(m2.id)).toMatchObject({ status: 'pending', attempts: 1 });
  });

  it('retry keeps the address (also when the message names a user); 409 for a deactivated user', () => {
    const m = svc.mail.enqueueMessage(msg());
    const ann = user('Ann');
    const mine = svc.mail.enqueueMessage(msg({ userId: ann.id, to: 'invitee@example.com' }));
    for (const job of svc.mail.claimDue(t, 5, 60_000))
      svc.mail.recordAttempt(job.batchId, { ok: false, permanent: true, error: '550' }, t);
    expect(svc.mail.retry(m.id)).toMatchObject({
      status: 'pending',
      attempts: 0,
      error: null,
      toEmail: 'guest@example.com',
      userName: null,
    });
    expect(svc.mail.retry(mine.id)).toMatchObject({
      status: 'pending',
      toEmail: 'invitee@example.com',
      userName: 'Ann',
    });
    for (const job of svc.mail.claimDue(t, 5, 60_000))
      svc.mail.recordAttempt(job.batchId, { ok: false, permanent: true, error: '550' }, t);
    svc.users.update(ann.id, { active: false });
    expect(() => svc.mail.retry(mine.id)).toThrow(ConflictError);
  });
});
