import { MAIL_LIMITS, MAIL_RETRY_DELAYS_MS, type MailNotificationItem } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from '../services/index.js';
import { createMailDispatcher, type MailDispatcher } from './dispatcher.js';
import type { MailMessage, MailTransport } from './transport.js';

const T0 = Date.parse('2026-10-13T10:00:00.000Z');
let t: number;
let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let sent: MailMessage[];
let failWith: unknown;
let dispatcher: MailDispatcher | undefined;

const transport: MailTransport = {
  async send(msg) {
    if (failWith) throw failWith;
    sent.push(msg);
    return { messageId: `<m${sent.length}@test>` };
  },
  async verify() {},
};

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  t = T0;
  sent = [];
  failWith = undefined;
  svc = createServices(opened.db, new EventBus(), { mail: { now: () => t } });
});
afterEach(async () => {
  await dispatcher?.stop();
  dispatcher = undefined;
  sqlite.close();
});

const start = () => {
  dispatcher = createMailDispatcher(svc.mail, {
    transport,
    publicUrl: () => 'https://awm.example.com',
    now: () => t,
    onError: (e) => {
      throw e;
    },
  });
  dispatcher.start();
  return dispatcher;
};
const user = (name: string) => {
  const { user: u } = svc.users.create({ name, role: 'member' });
  sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run(`${name.toLowerCase()}@example.com`, u.id);
  return u;
};
const item = (n: number): MailNotificationItem => ({
  title: `Task ${n}`,
  body: `body ${n}`,
  url: `/tasks/t${n}`,
  kind: 'done',
  reason: 'watching',
  projectName: 'Proj',
  actorName: 'Ann',
});
const row = (id: string) =>
  sqlite.prepare('SELECT * FROM mail_deliveries WHERE id = ?').get(id) as Record<string, unknown> | undefined;
const smtpError = (code: number) => Object.assign(new Error(`${code} mailbox unavailable`), { responseCode: code });

describe('mail dispatcher', () => {
  it('merges due rows of one user into one mail, with links under the public URL', async () => {
    const ann = user('Ann');
    const d = start();
    const ids = [1, 2, 3].map((n) => svc.mail.enqueueNotification(ann.id, item(n), { immediate: true })!.id);
    await d.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ann@example.com', subject: 'AWM: 3 updates' });
    expect(sent[0]!.text).toContain('https://awm.example.com/tasks/t2');
    for (const id of ids) expect(row(id)).toMatchObject({ status: 'sent', message_id: '<m1@test>' });
  });

  it('holds a batched row for the window, sends an immediate one at once', async () => {
    const ann = user('Ann');
    const d = start();
    const later = svc.mail.enqueueNotification(ann.id, item(1))!;
    await d.idle();
    expect(sent).toHaveLength(0);
    const now = svc.mail.enqueueNotification(ann.id, item(2), { immediate: true })!;
    await d.idle();
    expect(sent.map((m) => m.subject)).toEqual(['AWM: Task 2']);
    expect(row(now.id)!.status).toBe('sent');
    t += MAIL_LIMITS.batchWindowMs;
    d.kick();
    await d.idle();
    expect(sent.map((m) => m.subject)).toEqual(['AWM: Task 2', 'AWM: Task 1']);
    expect(row(later.id)!.status).toBe('sent');
  });

  it('retries a temporary failure after the backoff', async () => {
    const ann = user('Ann');
    const d = start();
    failWith = new Error('connect ECONNREFUSED');
    const id = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!.id;
    await d.idle();
    expect(row(id)).toMatchObject({
      status: 'pending',
      attempts: 1,
      error: 'connect ECONNREFUSED',
      next_attempt_at: new Date(t + MAIL_RETRY_DELAYS_MS[0]).toISOString(),
    });
    failWith = undefined;
    d.kick();
    await d.idle();
    expect(sent).toHaveLength(0);
    t += MAIL_RETRY_DELAYS_MS[0];
    d.kick();
    await d.idle();
    expect(sent).toHaveLength(1);
    expect(row(id)).toMatchObject({ status: 'sent', attempts: 2, error: null });
  });

  it('fails at once on a permanent (5xx) SMTP error or a payload that does not render', async () => {
    const ann = user('Ann');
    const d = start();
    failWith = smtpError(550);
    const n = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!.id;
    await d.idle();
    expect(row(n)).toMatchObject({ status: 'failed', attempts: 1, error: '550 mailbox unavailable' });

    failWith = undefined;
    const bad = svc.mail.enqueueDigest(ann.id, 'p', { project: { id: 'p', name: 'Proj' } } as never)!.id;
    await d.idle();
    expect(row(bad)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(String(row(bad)!.error)).toMatch(/^render failed: /);
    expect(sent).toHaveLength(0);
  });

  it('resends rows whose lease expired (crashed instance)', async () => {
    const ann = user('Ann');
    const id = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!.id;
    // Another instance claimed it and died.
    expect(svc.mail.claimDue(t, 5, 60_000)).toHaveLength(1);
    const d = start();
    await d.idle();
    expect(sent).toHaveLength(0);
    t += 60_001;
    d.kick();
    await d.idle();
    expect(sent).toHaveLength(1);
    expect(row(id)!.status).toBe('sent');
  });

  it('prunes old finished rows on its first pass', async () => {
    const ann = user('Ann');
    const old = svc.mail.enqueueNotification(ann.id, item(1), { immediate: true })!.id;
    sqlite
      .prepare("UPDATE mail_deliveries SET status = 'sent', created_at = ? WHERE id = ?")
      .run(new Date(t - (MAIL_LIMITS.retentionDays + 1) * 86_400_000).toISOString(), old);
    const d = start();
    await d.idle();
    expect(row(old)).toBeUndefined();
  });

  it('deliverNow sends the test mail and answers with the row after the attempt; not running = row as it is', async () => {
    const ann = user('Ann');
    const idle = createMailDispatcher(svc.mail, {
      transport,
      publicUrl: () => 'https://awm.example.com',
      now: () => t,
    });
    const queued = svc.mail.enqueueTest(ann.id);
    expect(await idle.deliverNow(queued.id)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(sent).toHaveLength(0);

    const d = start();
    const res = await d.deliverNow(queued.id);
    expect(res).toMatchObject({ id: queued.id, kind: 'test', status: 'sent', attempts: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('AWM: test mail');
  });

  it('sends a message row to a non-user as its producer rendered it; an unrenderable payload fails at once', async () => {
    const d = start();
    const m = svc.mail.enqueueMessage({
      to: 'Guest@Example.com',
      subject: 'You are invited',
      text: 'plain body',
      html: '<p>html body</p>',
    });
    await d.idle();
    expect(sent).toEqual([
      { to: 'guest@example.com', subject: 'You are invited', text: 'plain body', html: '<p>html body</p>' },
    ]);
    expect(row(m.id)).toMatchObject({ status: 'sent', message_id: '<m1@test>', user_id: null });

    const broken = svc.mail.enqueueMessage({ to: 'guest@example.com', subject: 'x', text: 't', html: 'h' });
    sqlite.prepare("UPDATE mail_deliveries SET payload = '{}' WHERE id = ?").run(broken.id);
    d.kick();
    await d.idle();
    expect(row(broken.id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row(broken.id)!.error).toMatch(/^render failed/);
    expect(sent).toHaveLength(1);
  });

  it('after stop() nothing is claimed any more', async () => {
    const ann = user('Ann');
    const d = start();
    await d.stop();
    svc.mail.enqueueNotification(ann.id, item(1), { immediate: true });
    d.kick();
    await d.idle();
    expect(sent).toHaveLength(0);
  });
});
