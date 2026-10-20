import { CreateWebhookInput } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, runAsUser, type Services } from './index.js';

let svc: Services;
let opened: ReturnType<typeof openDb>;
const NOW = new Date('2026-10-13T08:00:00Z');
const day = (d: string) => new Date(`${d}T08:00:00Z`);

beforeEach(() => {
  opened = openDb(':memory:');
  svc = createServices(opened.db, new EventBus(), {
    dueNotifications: { clock: () => NOW },
    webhooks: { publicUrl: 'http://awm.test' },
  });
});
afterEach(() => opened.sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'bot', project: 'demo' });
  const mk = (title: string, dueDate: string | null) =>
    svc.tasks.create({ projectId: project.id, title, ...(dueDate ? { dueDate } : {}) }, { agentId: agent.id });
  return { agent, project, mk };
};
const rows = (type: string) =>
  (
    opened.sqlite
      .prepare('SELECT task_id AS taskId, payload, agent_id AS agentId FROM activity WHERE type = ? ORDER BY rowid')
      .all(type) as Array<{
      taskId: string;
      payload: string;
      agentId: string | null;
    }>
  ).map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> }));

describe('dueNotifications.runDue', () => {
  it('records due_soon for today..today+2 and overdue for the last 7 days; nothing for later or older dates', () => {
    const { mk } = setup();
    const today = mk('today', '2026-10-13');
    const soon = mk('soon', '2026-10-15');
    mk('later', '2026-10-16');
    const yesterday = mk('yesterday', '2026-10-12');
    const week = mk('week', '2026-10-06');
    mk('ancient', '2026-10-05');
    mk('none', null);
    const r = svc.dueNotifications.runDue();
    expect(r.soon.sort()).toEqual([today.id, soon.id].sort());
    expect(r.overdue.sort()).toEqual([yesterday.id, week.id].sort());
    expect(rows('task.due_soon').map((x) => x.payload)).toEqual(
      expect.arrayContaining([
        { dueDate: '2026-10-13', daysLeft: 0 },
        { dueDate: '2026-10-15', daysLeft: 2 },
      ]),
    );
    expect(rows('task.overdue').map((x) => x.payload)).toEqual(
      expect.arrayContaining([
        { dueDate: '2026-10-12', daysOverdue: 1 },
        { dueDate: '2026-10-06', daysOverdue: 7 },
      ]),
    );
    expect(rows('task.overdue').every((x) => x.agentId === null)).toBe(true);
  });

  it('skips done, archived and trashed tasks', () => {
    const { mk } = setup();
    const done = mk('done', '2026-10-14');
    svc.tasks.update(done.id, { status: 'done' });
    const archived = mk('archived', '2026-10-14');
    svc.tasks.update(archived.id, { status: 'done' });
    svc.tasks.update(archived.id, { archived: true });
    const trashed = mk('trashed', '2026-10-14');
    svc.tasks.delete(trashed.id);
    const open = mk('open', '2026-10-14');
    expect(svc.dueNotifications.runDue()).toEqual({ soon: [open.id], overdue: [] });
  });

  it('notifies once per (task, state, dueDate): a second run is silent, a changed dueDate re-arms', () => {
    const { mk } = setup();
    const t = mk('t', '2026-10-14');
    expect(svc.dueNotifications.runDue().soon).toEqual([t.id]);
    expect(svc.dueNotifications.runDue()).toEqual({ soon: [], overdue: [] });
    svc.tasks.update(t.id, { dueDate: '2026-10-15' });
    expect(svc.dueNotifications.runDue().soon).toEqual([t.id]);
    expect(svc.dueNotifications.runDue(day('2026-10-16'))).toEqual({ soon: [], overdue: [t.id] });
    expect(svc.dueNotifications.runDue(day('2026-10-17'))).toEqual({ soon: [], overdue: [] });
    expect(rows('task.due_soon')).toHaveLength(2);
    expect(rows('task.overdue')).toHaveLength(1);
  });

  it('caps one run and continues on the next', () => {
    const { mk } = setup();
    for (let i = 0; i < 205; i++) mk(`t${i}`, '2026-10-14');
    expect(svc.dueNotifications.runDue().soon).toHaveLength(200);
    expect(svc.dueNotifications.runDue().soon).toHaveLength(5);
  });

  it('creates an in-app notification of kind due for a watching user with default settings', () => {
    const { project } = setup();
    const ola = svc.users.create({ name: 'Ola', role: 'member' }).user;
    const as = { id: ola.id, name: ola.name, role: 'member' as const };
    const t = runAsUser(as, () => svc.tasks.create({ projectId: project.id, title: 'Ship it', dueDate: '2026-10-12' }));
    runAsUser(as, () => svc.watchers.watch(t.id));
    svc.dueNotifications.runDue();
    const feed = svc.notifications.feed(ola.id).notifications;
    expect(feed.map((n) => n.kind)).toEqual(['due']);
    expect(feed[0]).toMatchObject({ taskId: t.id });
  });

  it('queues a webhook delivery for a project webhook subscribed to task.overdue', () => {
    const { project, mk } = setup();
    const w = svc.webhooks.create(
      project.id,
      CreateWebhookInput.parse({
        name: 'h',
        url: 'https://hooks.example.com/x',
        events: ['task.overdue'],
        format: 'ntfy',
      }),
    );
    mk('Pay invoice', '2026-10-10');
    svc.dueNotifications.runDue();
    const deliveries = svc.webhooks.listDeliveries(w.id, { limit: 10 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ event: 'task.overdue' });
  });
});
