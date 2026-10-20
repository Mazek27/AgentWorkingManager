import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createContext } from './context.js';
import { createServices, runAsUser, type Services } from './index.js';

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

afterEach(() => opened.sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'bot', project: 'demo' });
  const ola = svc.users.create({ name: 'Ola', role: 'member' }).user;
  const bo = svc.users.create({ name: 'Bo', role: 'member' }).user;
  const as = (u: { id: string; name: string }) => ({ id: u.id, name: u.name, role: 'member' as const });
  events.length = 0;
  return { agent, project, ola, bo, olaU: as(ola), boU: as(bo), actor: { agentId: agent.id } };
};

describe('watchers', () => {
  it('watch / unwatch for the signed-in user, with count, watching and watchers.changed', () => {
    const { project, olaU, boU, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 't' }, actor);
    expect(svc.watchers.list(task.id)).toEqual({ watchers: [], count: 0, watching: false });

    const watched = runAsUser(olaU, () => svc.watchers.watch(task.id));
    expect(watched).toMatchObject({
      count: 1,
      watching: true,
      watchers: [{ userId: olaU.id, userName: 'Ola', source: 'manual' }],
    });
    expect(events).toContainEqual({ type: 'watchers.changed', projectId: project.id, taskId: task.id });
    runAsUser(boU, () => svc.watchers.watch(task.id));
    expect(runAsUser(boU, () => svc.watchers.list(task.id))).toMatchObject({ count: 2, watching: true });
    expect(svc.watchers.activeWatcherIds(task.id).sort()).toEqual([olaU.id, boU.id].sort());

    const after = runAsUser(olaU, () => svc.watchers.unwatch(task.id));
    expect(after).toMatchObject({ count: 1, watching: false });
    expect(svc.watchers.activeWatcherIds(task.id)).toEqual([boU.id]);
    // Watching again clears the unwatch.
    expect(runAsUser(olaU, () => svc.watchers.watch(task.id)).count).toBe(2);
    // Watching writes no activity.
    expect(svc.activity.listForTask(task.id).map((a) => a.type)).toEqual(['task.created']);
  });

  it('anonymous requests get 409, unknown or trashed tasks 404', () => {
    const { project, olaU, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 't' }, actor);
    expect(() => svc.watchers.watch(task.id)).toThrow(ConflictError);
    expect(() => svc.watchers.unwatch(task.id)).toThrow('Watching needs a signed-in user');
    expect(() => runAsUser(olaU, () => svc.watchers.watch('nope'))).toThrow(NotFoundError);
    svc.tasks.delete(task.id);
    expect(() => svc.watchers.list(task.id)).toThrow(NotFoundError);
  });

  it('auto-watch: user creator, answerer and question toUser; agents never; an Unwatch is remembered', () => {
    const { project, olaU, boU, actor } = setup();
    const byUser = runAsUser(olaU, () => svc.tasks.create({ projectId: project.id, title: 'mine' }));
    expect(svc.watchers.list(byUser.id).watchers).toMatchObject([{ userId: olaU.id, source: 'creator' }]);
    expect(events).toContainEqual({ type: 'watchers.changed', projectId: project.id, taskId: byUser.id });

    const byAgent = svc.tasks.create({ projectId: project.id, title: 'agent' }, actor);
    expect(svc.watchers.list(byAgent.id).count).toBe(0);

    const q = svc.questions.ask(byAgent.id, { question: 'A or B?', toUser: 'Bo' }, actor);
    expect(svc.watchers.list(byAgent.id).watchers).toMatchObject([{ userId: boU.id, source: 'asked' }]);
    runAsUser(olaU, () => svc.questions.answer(q.id, { answer: 'A' }));
    expect(svc.watchers.activeWatcherIds(byAgent.id).sort()).toEqual([olaU.id, boU.id].sort());

    // Ola unwatches; a later auto-watch trigger does not re-add her.
    runAsUser(olaU, () => svc.watchers.unwatch(byAgent.id));
    const q2 = svc.questions.ask(byAgent.id, { question: 'C?' }, actor);
    runAsUser(olaU, () => svc.questions.answer(q2.id, { answer: 'yes' }));
    expect(svc.watchers.activeWatcherIds(byAgent.id)).toEqual([boU.id]);
  });

  it('deactivated users are not listed; purging the task removes its watchers', () => {
    const { project, olaU, boU, actor } = setup();
    const task = svc.tasks.create({ projectId: project.id, title: 't' }, actor);
    runAsUser(olaU, () => svc.watchers.watch(task.id));
    runAsUser(boU, () => svc.watchers.watch(task.id));
    svc.users.update(boU.id, { active: false });
    expect(svc.watchers.activeWatcherIds(task.id)).toEqual([olaU.id]);
    svc.tasks.delete(task.id);
    svc.trash.purge();
    expect(opened.sqlite.prepare('SELECT COUNT(*) AS n FROM task_watchers').get()).toEqual({ n: 0 });
  });
});

describe('ctx.afterCommit', () => {
  it('runs after the outermost commit (after events), is dropped on rollback, and nested savepoint rollback trims', () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.subscribe((e) => order.push(`event:${e.type}`));
    const ctx = createContext(opened.db, bus);

    ctx.mutate(() => {
      ctx.afterCommit(() => order.push('after:outer'));
      ctx.emit({ type: 'task.changed', projectId: 'p' });
      try {
        ctx.mutate(() => {
          ctx.afterCommit(() => order.push('after:rolled-back'));
          throw new Error('boom');
        });
      } catch {
        // savepoint rolled back
      }
      ctx.mutate(() => ctx.afterCommit(() => order.push('after:nested')));
      expect(order).toEqual([]);
    });
    expect(order).toEqual(['event:task.changed', 'after:outer', 'after:nested']);

    order.length = 0;
    expect(() =>
      ctx.mutate(() => {
        ctx.afterCommit(() => order.push('never'));
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(order).toEqual([]);

    // Outside a transaction it runs at once; a failing callback is logged, never thrown.
    ctx.afterCommit(() => order.push('now'));
    expect(() =>
      ctx.afterCommit(() => {
        throw new Error('ignored');
      }),
    ).not.toThrow();
    expect(order).toEqual(['now']);
  });
});
