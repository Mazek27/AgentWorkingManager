import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from '../log.js';
import { captureLogs } from '../testing/log-capture.js';

afterEach(() => resetLogger());

import { CreateWebhookInput, MAIL_LIMITS, type ServerEvent, UpdateWebhookInput } from '@awm/shared';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type NotificationEvent, runAsUser, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let opened: ReturnType<typeof openDb>;

beforeEach(() => {
  opened = openDb(':memory:');
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  opened.sqlite.close();
  vi.restoreAllMocks();
});

const asUser = (u: { id: string; name: string }) => ({ id: u.id, name: u.name, role: 'member' as const });

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'bot', project: 'demo' });
  const ola = asUser(svc.users.create({ name: 'Ola', role: 'member' }).user);
  const bo = asUser(svc.users.create({ name: 'Bo', role: 'member' }).user);
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' }, { agentId: agent.id });
  events.length = 0;
  return { agent, project, ola, bo, task, actor: { agentId: agent.id } };
};

const feedOf = (userId: string) => svc.notifications.feed(userId).notifications;
const kinds = (userId: string) => feedOf(userId).map((n) => n.kind);

const event = (
  projectId: string,
  taskId: string | null,
  extra: Partial<NotificationEvent> = {},
): NotificationEvent => ({
  kind: 'blocked',
  projectId,
  taskId,
  actor: { agentId: null, agentName: 'bot', userId: null, userName: null },
  title: 't',
  body: 'b',
  url: '/x',
  tag: 'awm-x',
  ...extra,
});

describe('notification router: resolution', () => {
  it('an agent status change notifies the watcher (in-app row + notification.changed after commit), not others', () => {
    const { project, ola, bo, task, actor } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    events.length = 0;
    svc.tasks.update(task.id, { status: 'in_progress' }, actor);
    expect(feedOf(ola.id)).toMatchObject([
      {
        kind: 'statusChanged',
        reason: 'watching',
        taskId: task.id,
        actorName: 'bot',
        readAt: null,
        url: `/projects/${project.id}/tasks/${task.id}`,
      },
    ]);
    expect(kinds(bo.id)).toEqual([]);
    expect(events).toContainEqual({ type: 'notification.changed', projectId: project.id, userId: ola.id });
    expect(events.some((e) => e.type === 'notification.changed' && e.userId === bo.id)).toBe(false);
  });

  it('kinds with scope all reach every user (subscribed); a direct question reaches its user; the acting user is skipped', () => {
    const { project, ola, bo, task, actor } = setup();
    // needsInput defaults to all tasks.
    svc.questions.ask(task.id, { question: 'A or B?' }, actor);
    expect(feedOf(ola.id)).toMatchObject([{ kind: 'needsInput', reason: 'subscribed' }]);
    expect(feedOf(bo.id)).toMatchObject([{ kind: 'needsInput', reason: 'subscribed' }]);

    // Bo narrows needsInput to watched tasks; a question addressed to him still reaches him (direct).
    runAsUser(bo, () =>
      svc.notifications.setGlobal(bo.id, { kinds: { needsInput: { channels: ['inApp'], scope: 'watched' } } }),
    );
    svc.questions.ask(task.id, { question: 'C?', toUser: 'Bo' }, actor);
    expect(feedOf(bo.id)[0]).toMatchObject({ kind: 'needsInput', reason: 'direct' });

    // A user's own change in the UI does not notify them, but notifies the other watchers.
    runAsUser(ola, () => svc.watchers.watch(task.id));
    runAsUser(bo, () => svc.watchers.watch(task.id));
    runAsUser(ola, () => svc.tasks.update(task.id, { status: 'blocked' }));
    expect(kinds(ola.id)).not.toContain('blocked');
    expect(feedOf(bo.id)[0]).toMatchObject({ kind: 'blocked', reason: 'watching', actorName: 'Ola' });
    expect(
      svc.notifications.resolve(
        event(project.id, task.id, { actor: { agentId: null, agentName: null, userId: bo.id, userName: 'Bo' } }),
      ),
    ).toMatchObject([{ userId: ola.id }]);
  });

  it('override replaces global per kind; muted projects, deactivated users, no channels and trashed tasks drop out', () => {
    const { project, ola, bo, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    runAsUser(bo, () => svc.watchers.watch(task.id));
    const ids = () =>
      svc.notifications
        .resolve(event(project.id, task.id))
        .map((r) => r.userId)
        .sort();
    expect(ids()).toEqual([ola.id, bo.id].sort());

    svc.notifications.setGlobal(ola.id, { kinds: { blocked: { channels: [] } } });
    expect(ids()).toEqual([bo.id]);
    svc.notifications.setProjectOverride(ola.id, project.id, {
      kinds: { blocked: { channels: ['push'] } },
      muted: false,
    });
    expect(svc.notifications.resolve(event(project.id, task.id)).find((r) => r.userId === ola.id)).toMatchObject({
      channels: ['push'],
    });
    svc.notifications.setProjectOverride(ola.id, project.id, { kinds: {}, muted: true });
    expect(ids()).toEqual([bo.id]);
    svc.notifications.deleteProjectOverride(ola.id, project.id);
    expect(ids()).toEqual([bo.id]); // global (no channels) applies again

    svc.users.update(bo.id, { active: false });
    expect(ids()).toEqual([]);
    svc.users.update(bo.id, { active: true });
    svc.tasks.delete(task.id);
    expect(ids()).toEqual([]);
  });

  it('users who cannot see a restricted project are not notified (project access)', () => {
    const { project, ola, bo, task, actor } = setup();
    svc.access.addMember(project.id, ola.id, 'owner');
    svc.access.setVisibility(project.id, 'restricted');
    svc.questions.ask(task.id, { question: 'A or B?' }, actor);
    expect(kinds(ola.id)).toEqual(['needsInput']);
    expect(kinds(bo.id)).toEqual([]);
  });

  it('a stored unknown kind or channel is ignored (lenient read)', () => {
    const { project, ola, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    opened.sqlite
      .prepare("INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES (?, '*', ?, 'x')")
      .run(
        ola.id,
        JSON.stringify({ kinds: { future: { channels: ['inApp'] }, blocked: { channels: ['sms', 'push'] } } }),
      );
    expect(svc.notifications.resolve(event(project.id, task.id))).toMatchObject([
      { userId: ola.id, channels: ['push'] },
    ]);
    expect(svc.notifications.getSettings(ola.id).global).toEqual({ kinds: { blocked: { channels: ['push'] } } });
  });

  it('projectDigest: nobody by default, only the email channel of opted-in users (stored other channels dropped)', () => {
    const { project, ola, bo } = setup();
    const digest = event(project.id, null, { kind: 'projectDigest' });
    expect(svc.notifications.resolve(digest)).toEqual([]);
    opened.sqlite
      .prepare("INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES (?, '*', ?, 'x')")
      .run(ola.id, JSON.stringify({ kinds: { projectDigest: { channels: ['inApp', 'email', 'push'] } } }));
    opened.sqlite
      .prepare("INSERT INTO user_notification_settings (user_id, scope, settings, updated_at) VALUES (?, '*', ?, 'x')")
      .run(bo.id, JSON.stringify({ kinds: { projectDigest: { channels: ['inApp'] } } }));
    expect(svc.notifications.resolve(digest)).toEqual([
      { userId: ola.id, userName: 'Ola', reason: 'subscribed', channels: ['email'] },
    ]);
    expect(svc.notifications.getSettings(ola.id).global).toEqual({ kinds: { projectDigest: { channels: ['email'] } } });
  });
});

describe('notification router: mentions', () => {
  it('a mention notifies only the mentioned users (direct), not watchers, all-scope subscribers or the author', () => {
    const { project, ola, bo, task, actor } = setup();
    const eve = asUser(svc.users.create({ name: 'Eve', role: 'member' }).user);
    runAsUser(bo, () => svc.watchers.watch(task.id));
    runAsUser(eve, () =>
      svc.notifications.setGlobal(eve.id, { kinds: { mentioned: { channels: ['inApp'], scope: 'all' } } }),
    );
    const { comment } = runAsUser(ola, () => svc.comments.add(task.id, { body: 'ping @Eve please look' }));
    expect(feedOf(eve.id)).toMatchObject([
      {
        kind: 'mentioned',
        reason: 'direct',
        taskId: task.id,
        actorName: 'Ola',
        url: `/projects/${project.id}/tasks/${task.id}#comment-${comment.id}`,
      },
    ]);
    expect(feedOf(eve.id)[0]!.body).toContain('Ola: ');
    expect(kinds(bo.id)).not.toContain('mentioned');
    expect(kinds(ola.id)).not.toContain('mentioned');
    // Channels: the defaults are inApp + push.
    expect(
      svc.notifications.resolve(event(project.id, task.id, { kind: 'mentioned', directUserIds: [bo.id] })),
    ).toMatchObject([{ userId: bo.id, reason: 'direct', channels: ['inApp', 'push'] }]);
    expect(svc.notifications.resolve(event(project.id, task.id, { kind: 'mentioned' }))).toEqual([]);
  });

  it('the feed filters by kind while unreadCount stays global', () => {
    const { project, ola, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    svc.notifications.notify(event(project.id, task.id));
    svc.notifications.notify(event(project.id, task.id, { kind: 'mentioned', directUserIds: [ola.id], title: 'm' }));
    const feed = svc.notifications.feed(ola.id, { kind: 'mentioned' });
    expect(feed.notifications.map((n) => n.title)).toEqual(['m']);
    expect(feed.unreadCount).toBe(2);
  });
});

describe('notification router: delivery', () => {
  it('calls the adapters of the recipient channels; a failing adapter is isolated; afterCommit work is dropped on rollback', () => {
    const { project, ola, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    svc.notifications.setGlobal(ola.id, { kinds: { blocked: { channels: ['inApp', 'push'] } } });
    const sent: string[] = [];
    let fail = false;
    const unregister = svc.notifications.registerChannel({
      channel: 'push',
      deliver: (r, e, id) => {
        sent.push(`push:${r.userId}:${e.kind}:${id ? 'row' : 'none'}`);
        if (fail) throw new Error('boom');
      },
    });
    expect(() => svc.notifications.registerChannel({ channel: 'push', deliver: () => {} })).toThrow(
      'already registered',
    );
    expect(() => svc.notifications.registerChannel({ channel: 'webhook', deliver: () => {} })).toThrow(
      'already registered',
    );
    expect(() => svc.notifications.registerChannel({ channel: 'inApp', deliver: () => {} })).toThrow('built in');
    captureLogs();

    const recipients = (
      opened.db.$client.transaction(() => svc.notifications.notify(event(project.id, task.id))) as () => unknown
    )();
    expect(recipients).toMatchObject([{ userId: ola.id, reason: 'watching' }]);
    expect(sent).toEqual([`push:${ola.id}:blocked:row`]);
    expect(feedOf(ola.id)).toHaveLength(1);

    // A failing adapter is isolated: the in-app row and the other recipients stay.
    fail = true;
    expect(svc.notifications.notify(event(project.id, task.id))).toHaveLength(1);
    expect(feedOf(ola.id)).toHaveLength(2);
    fail = false;

    // The producer's transaction rolls back: no row (afterCommit rollback is covered in watchers.test.ts).
    events.length = 0;
    expect(() =>
      opened.db.$client.transaction(() => {
        svc.notifications.notify(event(project.id, task.id));
        throw new Error('producer failed');
      })(),
    ).toThrow('producer failed');
    expect(feedOf(ola.id)).toHaveLength(2);

    unregister();
    sent.length = 0;
    svc.tasks.update(task.id, { status: 'blocked' }, { agentId: svc.agents.list()[0]!.id });
    expect(sent).toEqual([]);
    expect(feedOf(ola.id)).toHaveLength(3);
  });

  it('a routing error never fails the producer write', () => {
    const { ola, task, actor } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    captureLogs();
    opened.sqlite.exec('DROP TABLE notifications');
    expect(svc.tasks.update(task.id, { status: 'blocked' }, actor).status).toBe('blocked');
  });
});

describe('notification router: email channel', () => {
  interface MailRow {
    userId: string;
    toEmail: string;
    kind: string;
    projectId: string | null;
    payload: string;
    sendAfter: string;
    createdAt: string;
  }
  const mailRows = () =>
    opened.sqlite
      .prepare(
        'SELECT user_id AS userId, to_email AS toEmail, kind, project_id AS projectId, payload, send_after AS sendAfter, created_at AS createdAt FROM mail_deliveries ORDER BY rowid',
      )
      .all() as MailRow[];

  it('is not registered while mail is off: email settings stay, no mail rows', () => {
    const { project, ola, task } = setup();
    svc.users.update(ola.id, { email: 'ola@example.com' });
    svc.notifications.setGlobal(ola.id, { kinds: { blocked: { channels: ['inApp', 'email'], scope: 'all' } } });
    expect(svc.notifications.notify(event(project.id, task.id))).toMatchObject([
      { userId: ola.id, channels: ['inApp', 'email'] },
    ]);
    expect(feedOf(ola.id)).toHaveLength(1);
    expect(mailRows()).toEqual([]);
  });

  it('with mail on: one row per recipient with an address (batched, needsInput immediate), others skipped', () => {
    opened.sqlite.close();
    opened = openDb(':memory:');
    svc = createServices(opened.db, new EventBus(), { mail: { enabled: true } });
    expect(() => svc.notifications.registerChannel({ channel: 'email', deliver: () => {} })).toThrow(
      'already registered',
    );
    const { project, ola, bo, task } = setup();
    svc.users.update(ola.id, { email: 'ola@example.com' });
    for (const u of [ola, bo]) {
      svc.notifications.setGlobal(u.id, {
        kinds: {
          blocked: { channels: ['email'], scope: 'all' },
          needsInput: { channels: ['inApp', 'email'], scope: 'all' },
        },
      });
    }
    svc.notifications.notify(event(project.id, task.id, { title: 'Blocked: Fix login' }));
    svc.notifications.notify(event(project.id, task.id, { kind: 'needsInput', title: 'Question' }));
    const rows = mailRows();
    // Bo has no address: skipped silently.
    expect(rows.map((r) => [r.userId, r.toEmail, r.kind, r.projectId])).toEqual([
      [ola.id, 'ola@example.com', 'notification', project.id],
      [ola.id, 'ola@example.com', 'notification', project.id],
    ]);
    expect(JSON.parse(rows[0]!.payload)).toEqual({
      title: 'Blocked: Fix login',
      body: 'b',
      url: '/x',
      kind: 'blocked',
      reason: 'subscribed',
      projectName: 'demo',
      actorName: 'bot',
    });
    expect(Date.parse(rows[0]!.sendAfter) - Date.parse(rows[0]!.createdAt)).toBe(MAIL_LIMITS.batchWindowMs);
    expect(rows[1]!.sendAfter).toBe(rows[1]!.createdAt);
    // Email only for blocked: no in-app row; needsInput goes in-app too.
    expect(kinds(ola.id)).toEqual(['needsInput']);
  });
});

describe('notification feed and settings', () => {
  it('pages newest first with nextBefore, filters unread, marks read by id or all', () => {
    const { project, ola, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    for (let i = 0; i < 5; i++) svc.notifications.notify(event(project.id, task.id, { title: `n${i}` }));
    const first = svc.notifications.feed(ola.id, { limit: 2 });
    expect(first.notifications.map((n) => n.title)).toEqual(['n4', 'n3']);
    expect(first.unreadCount).toBe(5);
    const second = svc.notifications.feed(ola.id, { limit: 2, before: first.nextBefore! });
    expect(second.notifications.map((n) => n.title)).toEqual(['n2', 'n1']);
    const last = svc.notifications.feed(ola.id, { limit: 2, before: second.nextBefore! });
    expect(last).toMatchObject({ nextBefore: null });
    expect(last.notifications.map((n) => n.title)).toEqual(['n0']);

    events.length = 0;
    expect(svc.notifications.markRead(ola.id, { ids: [first.notifications[0]!.id] })).toEqual({ unreadCount: 4 });
    expect(events).toEqual([{ type: 'notification.changed', projectId: project.id, userId: ola.id }]);
    expect(svc.notifications.feed(ola.id, { unread: true }).notifications).toHaveLength(4);
    expect(svc.notifications.markRead(ola.id, { all: true })).toEqual({ unreadCount: 0 });
    events.length = 0;
    expect(svc.notifications.markRead(ola.id, { all: true })).toEqual({ unreadCount: 0 });
    expect(events).toEqual([]);
    expect(() => svc.notifications.feed(ola.id, { before: 'nope' })).toThrow('Unknown notification id');
  });

  it('feed and unreadCount hide projects the user no longer sees; rows return with access', () => {
    const { project, ola, bo, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    svc.notifications.notify(event(project.id, task.id));
    svc.notifications.notify(event(project.id, task.id));
    expect(svc.notifications.feed(ola.id)).toMatchObject({ unreadCount: 2 });

    svc.access.addMember(project.id, bo.id, 'owner');
    svc.access.setVisibility(project.id, 'restricted');
    const hidden = svc.notifications.feed(ola.id);
    expect(hidden.notifications).toEqual([]);
    expect(hidden.unreadCount).toBe(0);
    expect(svc.notifications.unreadCount(ola.id)).toBe(0);
    expect(svc.notifications.markRead(ola.id, { all: true })).toEqual({ unreadCount: 0 });

    svc.access.addMember(project.id, ola.id, 'member');
    const back = svc.notifications.feed(ola.id);
    expect(back.notifications).toHaveLength(2);
    expect(back.unreadCount).toBe(0); // marked read while hidden
  });

  it('hidden rows stay out while still unread, and come back unread', () => {
    const { project, ola, bo, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    svc.notifications.notify(event(project.id, task.id));
    svc.access.addMember(project.id, bo.id, 'owner');
    svc.access.setVisibility(project.id, 'restricted');
    expect(svc.notifications.feed(ola.id, { unread: true }).notifications).toEqual([]);
    svc.access.addMember(project.id, ola.id, 'member');
    expect(svc.notifications.feed(ola.id)).toMatchObject({ unreadCount: 1 });
  });

  it('settings round trip: global, project override (404 unknown project), defaults', () => {
    const { project, ola } = setup();
    const empty = svc.notifications.getSettings(ola.id);
    expect(empty.global).toEqual({ kinds: {} });
    expect(empty.projects).toEqual([]);
    expect(empty.defaults.kinds.needsInput).toEqual({ channels: ['inApp', 'push'], scope: 'all' });
    svc.notifications.setGlobal(ola.id, { kinds: { done: { channels: ['inApp', 'push'], scope: 'all' } } });
    const withOverride = svc.notifications.setProjectOverride(ola.id, project.id, { kinds: {}, muted: true });
    expect(withOverride.global.kinds.done).toEqual({ channels: ['inApp', 'push'], scope: 'all' });
    expect(withOverride.projects).toEqual([{ projectId: project.id, override: { kinds: {}, muted: true } }]);
    expect(() => svc.notifications.setProjectOverride(ola.id, 'nope', { kinds: {}, muted: false })).toThrow(
      'Project not found',
    );
    expect(svc.notifications.deleteProjectOverride(ola.id, project.id).projects).toEqual([]);
  });

  it('personalWebhookProjectIds lists enabled personal webhooks of visible projects only', () => {
    const { project, ola, bo } = setup();
    const other = svc.projects.create({ name: 'other' });
    const hidden = svc.projects.create({ name: 'hidden' });
    const mk = (projectId: string, extra: Record<string, unknown> = {}) =>
      svc.webhooks.create(
        projectId,
        CreateWebhookInput.parse({
          name: 'h',
          url: 'https://example.com/h',
          ...(extra.personal ? {} : { events: ['task.status_changed'] }),
          ...extra,
        }),
      );
    expect(svc.notifications.getSettings(ola.id).personalWebhookProjectIds).toEqual([]);

    mk(project.id); // project-wide webhook: does not count
    runAsUser(bo, () => mk(other.id, { personal: true })); // somebody else's
    expect(svc.notifications.getSettings(ola.id).personalWebhookProjectIds).toEqual([]);

    const mine = runAsUser(ola, () => mk(project.id, { personal: true }));
    runAsUser(ola, () => mk(project.id, { personal: true })); // second one in the same project: listed once
    const off = runAsUser(ola, () => mk(other.id, { personal: true }));
    svc.webhooks.update(off.id, UpdateWebhookInput.parse({ enabled: false }));
    runAsUser(ola, () => mk(hidden.id, { personal: true }));
    expect(svc.notifications.getSettings(ola.id).personalWebhookProjectIds).toEqual([project.id, hidden.id].sort());

    svc.access.addMember(hidden.id, bo.id, 'owner');
    svc.access.setVisibility(hidden.id, 'restricted');
    expect(svc.notifications.setGlobal(ola.id, { kinds: {} }).personalWebhookProjectIds).toEqual([project.id]);
    expect(svc.notifications.deleteProjectOverride(ola.id, project.id).personalWebhookProjectIds).toEqual([project.id]);

    svc.webhooks.update(mine.id, UpdateWebhookInput.parse({ enabled: false }));
    expect(svc.notifications.getSettings(ola.id).personalWebhookProjectIds).toEqual([project.id]); // the second one is still on
  });

  it('prune drops read rows older than 30 days and keeps the newest 500 per user', () => {
    const { project, ola, task } = setup();
    runAsUser(ola, () => svc.watchers.watch(task.id));
    const insert = opened.sqlite.prepare(
      "INSERT INTO notifications (id, user_id, project_id, kind, reason, title, body, url, created_at, read_at) VALUES (?, ?, ?, 'blocked', 'watching', 't', 'b', '/', ?, ?)",
    );
    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    insert.run('old-read', ola.id, project.id, '2026-04-01T00:00:00.000Z', '2026-04-02T00:00:00.000Z');
    insert.run('old-unread', ola.id, project.id, '2026-04-01T00:00:00.000Z', null);
    for (let i = 0; i < 501; i++)
      insert.run(
        `n${String(i).padStart(3, '0')}`,
        ola.id,
        project.id,
        `2026-05-30T00:00:00.${String(i).padStart(3, '0')}Z`,
        null,
      );
    expect(svc.notifications.prune(nowMs)).toBe(3); // old-read by age, then old-unread + n000 over the cap
    const ids = (opened.sqlite.prepare('SELECT id FROM notifications').all() as { id: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(500);
    expect(ids).not.toContain('old-unread');
    expect(ids).not.toContain('n000');
  });
});
