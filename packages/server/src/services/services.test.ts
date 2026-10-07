import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWM_PROTOCOL_VERSION, type ServerEvent } from '@awm/shared';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let bus: EventBus;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const register = (name = 'alice', project = 'demo') => svc.agents.register({ name, project });

describe('projects', () => {
  it('creates, rejects duplicate names (case-insensitive) and records activity', () => {
    const p = svc.projects.create({ name: 'Demo', rootPath: '/src/demo' });
    expect(p).toMatchObject({ name: 'Demo', rootPath: '/src/demo', description: null });
    expect(() => svc.projects.create({ name: 'demo' })).toThrow(ConflictError);
    expect(svc.activity.listForProject(p.id, 10).map((a) => a.type)).toEqual(['project.created']);
    expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
  });

  it('list() includes taskCounts per status', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.create({ name: 'empty' });
    svc.tasks.create({ projectId: p.id, title: 'a' });
    svc.tasks.create({ projectId: p.id, title: 'b', status: 'done' });
    svc.tasks.create({ projectId: p.id, title: 'c', status: 'done' });
    const list = svc.projects.list();
    expect(list.find((x) => x.id === p.id)?.taskCounts).toEqual({ total: 3, todo: 1, in_progress: 0, done: 2, blocked: 0 });
    expect(list.find((x) => x.name === 'empty')?.taskCounts.total).toBe(0);
  });

  it('getOrCreateByName returns the existing project', () => {
    const a = svc.projects.getOrCreateByName('demo', '/x');
    const b = svc.projects.getOrCreateByName('demo');
    expect(b.id).toBe(a.id);
    expect(svc.projects.list()).toHaveLength(1);
  });

  it('update throws NotFoundError for unknown id', () => {
    expect(() => svc.projects.update('nope', { name: 'x' })).toThrow(NotFoundError);
  });
});

describe('agents', () => {
  it('register creates project + agent and returns open tasks', () => {
    const { agent, project, openTasks } = register();
    expect(project.name).toBe('demo');
    expect(agent).toMatchObject({ name: 'alice', projectId: project.id, sessionLabel: null });
    expect(openTasks).toEqual([]);
    const types = svc.activity.listForProject(project.id, 10).map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(['project.created', 'agent.registered']));
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
  });

  it('register reuses an agent with the same name+project and bumps lastSeenAt', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const first = register();
    svc.tasks.create({ projectId: first.project.id, title: 'open' });
    svc.tasks.create({ projectId: first.project.id, title: 'closed', status: 'done' });
    vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
    const second = register();
    expect(second.agent.id).toBe(first.agent.id);
    expect(second.agent.lastSeenAt).toBe('2026-01-01T01:00:00.000Z');
    expect(second.agent.registeredAt).toBe('2026-01-01T00:00:00.000Z');
    expect(second.openTasks.map((t) => t.title)).toEqual(['open']);
    expect(svc.agents.list(first.project.id)).toHaveLength(1);
  });

  it('register returns protocolVersion and status current when client matches', () => {
    const r = svc.agents.register({ name: 'alice', project: 'demo', protocolVersion: AWM_PROTOCOL_VERSION });
    expect(r.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
    expect(r.protocolStatus).toBe('current');
    const act = svc.activity.listForProject(r.project.id, 10).find((a) => a.type === 'agent.registered');
    expect(act?.payload).toEqual({ name: 'alice', clientProtocol: AWM_PROTOCOL_VERSION, protocolStatus: 'current' });
  });

  it('register without protocolVersion -> outdated, activity payload {name, clientProtocol:null, protocolStatus:outdated}', () => {
    const r = register();
    expect(r.protocolStatus).toBe('outdated');
    const act = svc.activity.listForProject(r.project.id, 10).find((a) => a.type === 'agent.registered');
    expect(act?.payload).toEqual({ name: 'alice', clientProtocol: null, protocolStatus: 'outdated' });
  });

  it('register with higher protocolVersion -> newer', () => {
    const r = svc.agents.register({ name: 'alice', project: 'demo', protocolVersion: AWM_PROTOCOL_VERSION + 1 });
    expect(r.protocolStatus).toBe('newer');
    expect(r.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
  });

  it('touch throttles agent.changed events to one per 10s', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { agent } = register();
    events.length = 0;
    svc.agents.touch(agent.id);
    vi.setSystemTime(new Date('2026-01-01T00:00:11Z'));
    svc.agents.touch(agent.id);
    svc.agents.touch(agent.id);
    expect(events.filter((e) => e.type === 'agent.changed')).toHaveLength(1);
    expect(svc.agents.get(agent.id)?.lastSeenAt).toBe('2026-01-01T00:00:11.000Z');
  });
});

describe('tasks', () => {
  it('create with subtasks returns detail with counts, activity and events', () => {
    const { agent, project } = register();
    events.length = 0;
    const t = svc.tasks.create(
      { projectId: project.id, title: 'Build', subtasks: ['one', 'two'], agentId: agent.id },
      { agentId: agent.id },
    );
    expect(t).toMatchObject({ title: 'Build', status: 'todo', assignedAgentId: agent.id, position: 1 });
    expect(t.assignedAgent?.name).toBe('alice');
    expect(t.subtaskCounts).toEqual({ total: 2, todo: 2, in_progress: 0, done: 0, blocked: 0 });
    expect(t.subtasks.map((s) => [s.title, s.position])).toEqual([
      ['one', 1],
      ['two', 2],
    ]);
    const types = t.activity.map((a) => a.type).sort();
    expect(types).toEqual(['subtask.created', 'subtask.created', 'task.created']);
    const created = t.activity.find((a) => a.type === 'task.created');
    expect(created).toMatchObject({ agentId: agent.id, agentName: 'alice', payload: { title: 'Build', subtaskCount: 2 } });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id });
    expect(events).toContainEqual({ type: 'activity.added', projectId: project.id, taskId: t.id });

    const second = svc.tasks.create({ projectId: project.id, title: 'Next' });
    expect(second.position).toBe(2);
    expect(svc.tasks.list(project.id).map((x) => x.title)).toEqual(['Build', 'Next']);
  });

  it('emits events only after the transaction commits', () => {
    const { project } = register();
    const inTx: boolean[] = [];
    bus.subscribe(() => inTx.push(sqlite.inTransaction));
    svc.tasks.create({ projectId: project.id, title: 'x', subtasks: ['a'] });
    expect(inTx.length).toBeGreaterThan(0);
    expect(inTx.every((v) => v === false)).toBe(true);
  });

  it('update records status_changed vs updated and filters list by status', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { status: 'in_progress' });
    const after = svc.tasks.update(t.id, { title: 'T2', description: 'd' });
    const [latest, statusRow] = after.activity;
    expect(latest).toMatchObject({ type: 'task.updated', payload: { changed: ['title', 'description'] }, agentId: null });
    expect(statusRow).toMatchObject({ type: 'task.status_changed', payload: { from: 'todo', to: 'in_progress' } });
    expect(svc.tasks.list(project.id, 'in_progress').map((x) => x.id)).toEqual([t.id]);
    expect(svc.tasks.list(project.id, 'todo')).toEqual([]);
  });

  it('addNote appends paragraphs with an ISO timestamp prefix (task and subtask)', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    svc.tasks.addNote(t.id, { text: 'first' });
    const d = svc.tasks.addNote(t.id, { text: 'second' }, { agentId: agent.id });
    expect(d.notes).toMatch(/^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\] first\n\n\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\] second$/);
    expect(d.activity[0]).toMatchObject({ type: 'note.added', payload: { text: 'second', subtaskId: null }, agentName: 'alice' });

    events.length = 0;
    const sub = t.subtasks[0]!;
    const d2 = svc.tasks.addNote(t.id, { text: 'on sub', subtaskId: sub.id });
    expect(d2.subtasks[0]!.notes).toMatch(/^\[.+Z\] on sub$/);
    expect(d2.notes).toBe(d.notes);
    expect(d2.activity[0]).toMatchObject({ subtaskId: sub.id, payload: { text: 'on sub', subtaskId: sub.id } });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['task.changed', 'subtask.changed']));
  });

  it('delete cascades subtasks and records task.deleted', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Doomed', subtasks: ['a', 'b'] });
    svc.tasks.delete(t.id);
    expect(svc.tasks.get(t.id)).toBeNull();
    expect(sqlite.prepare('SELECT count(*) FROM subtasks').pluck().get()).toBe(0);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'task.deleted', payload: { title: 'Doomed' } });
  });

  it('throws NotFoundError for unknown ids', () => {
    const { project } = register();
    expect(svc.tasks.get('nope')).toBeNull();
    expect(() => svc.tasks.update('nope', { title: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.delete('nope')).toThrow(NotFoundError);
    expect(() => svc.tasks.addNote('nope', { text: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: 'nope', title: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'x', agentId: 'ghost' })).toThrow(NotFoundError);
    expect(() => svc.subtasks.update('nope', { status: 'done' })).toThrow(NotFoundError);
    expect(() => svc.subtasks.add('nope', { titles: ['a'] })).toThrow(NotFoundError);
    // failed mutation leaves nothing behind
    expect(svc.tasks.list(project.id)).toEqual([]);
  });
});

describe('subtasks', () => {
  it('status change promotes a todo parent to in_progress', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
    events.length = 0;
    const sub = svc.subtasks.update(t.subtasks[0]!.id, { status: 'done' }, { agentId: agent.id });
    expect(sub.status).toBe('done');
    const d = svc.tasks.get(t.id)!;
    expect(d.status).toBe('in_progress');
    expect(d.subtaskCounts).toMatchObject({ total: 2, done: 1, todo: 1 });
    const types = d.activity.map((a) => a.type);
    expect(types).toContain('subtask.status_changed');
    expect(d.activity.find((a) => a.type === 'task.status_changed')?.payload).toEqual({ from: 'todo', to: 'in_progress' });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['subtask.changed', 'task.changed']));

    // all done does NOT auto-complete the task
    svc.subtasks.update(t.subtasks[1]!.id, { status: 'done' });
    expect(svc.tasks.get(t.id)!.status).toBe('in_progress');
  });

  it('add appends at the end; delete removes and records activity', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    const added = svc.subtasks.add(t.id, { titles: ['b', 'c'] });
    expect(added.map((s) => [s.title, s.position])).toEqual([
      ['b', 2],
      ['c', 3],
    ]);
    svc.subtasks.delete(added[0]!.id);
    expect(svc.subtasks.get(added[0]!.id)).toBeNull();
    const d = svc.tasks.get(t.id)!;
    expect(d.subtasks.map((s) => s.title)).toEqual(['a', 'c']);
    expect(d.activity[0]).toMatchObject({ type: 'subtask.deleted', payload: { title: 'b' } });
    expect(() => svc.subtasks.delete(added[0]!.id)).toThrow(NotFoundError);
  });
});

describe('subtasks.sync', () => {
  const setup = (status: 'todo' | 'in_progress' = 'in_progress') => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', status, subtasks: ['a', 'b', 'c'] });
    events.length = 0;
    return { project, agent, t };
  };
  const activityCount = (taskId: string) => svc.tasks.get(taskId)!.activity.length;

  it('matches by trimmed, case-sensitive title and updates only changed statuses', () => {
    const { agent, t } = setup();
    const before = activityCount(t.id);
    const d = svc.subtasks.sync(
      t.id,
      {
        items: [
          { title: '  a ', status: 'done' },
          { title: 'b', status: 'todo' },
          { title: 'C', status: 'todo' },
        ],
      },
      { agentId: agent.id },
    );
    // 'C' does not match 'c' (case-sensitive) -> created; 'c' left untouched without prune.
    expect(d.subtasks.map((s) => [s.title, s.status, s.position])).toEqual([
      ['a', 'done', 1],
      ['b', 'todo', 2],
      ['c', 'todo', 3],
      ['C', 'todo', 4],
    ]);
    const fresh = d.activity.slice(0, d.activity.length - before);
    expect(fresh.map((a) => a.type).sort()).toEqual(['subtask.created', 'subtask.status_changed']);
    expect(fresh.find((a) => a.type === 'subtask.status_changed')).toMatchObject({
      subtaskId: t.subtasks[0]!.id,
      agentName: 'alice',
      payload: { from: 'todo', to: 'done' },
    });
    const subEvents = events.filter((e) => e.type === 'subtask.changed').map((e) => e.subtaskId);
    expect(subEvents).toHaveLength(2);
    expect(subEvents).toContain(t.subtasks[0]!.id);
    expect(events.filter((e) => e.type === 'task.changed')).toHaveLength(1);
  });

  it('creates unmatched items at the end in item order, with their status; duplicates match once', () => {
    const { t } = setup();
    const d = svc.subtasks.sync(t.id, {
      items: [
        { title: 'x', status: 'in_progress' },
        { title: 'a', status: 'todo' },
        { title: 'a', status: 'blocked' },
        { title: 'y', status: 'todo' },
      ],
    });
    expect(d.subtasks.map((s) => [s.title, s.status, s.position])).toEqual([
      ['a', 'todo', 1],
      ['b', 'todo', 2],
      ['c', 'todo', 3],
      ['x', 'in_progress', 4],
      ['a', 'blocked', 5],
      ['y', 'todo', 6],
    ]);
    expect(d.activity.filter((a) => a.type === 'subtask.created').map((a) => a.payload.title)).toEqual(
      expect.arrayContaining(['x', 'a', 'y']),
    );
  });

  it('prune deletes subtasks not in items; without prune they are kept', () => {
    const { t } = setup();
    const kept = svc.subtasks.sync(t.id, { items: [{ title: 'b', status: 'todo' }] });
    expect(kept.subtasks.map((s) => s.title)).toEqual(['a', 'b', 'c']);
    const pruned = svc.subtasks.sync(t.id, { items: [{ title: 'b', status: 'done' }], prune: true });
    expect(pruned.subtasks.map((s) => [s.title, s.status])).toEqual([['b', 'done']]);
    const deleted = pruned.activity.filter((a) => a.type === 'subtask.deleted').map((a) => a.payload.title);
    expect(deleted.sort()).toEqual(['a', 'c']);
    expect(events.filter((e) => e.type === 'subtask.changed')).toHaveLength(3);
  });

  it('a no-op sync writes no activity and emits no events', () => {
    const { agent, t } = setup();
    const before = activityCount(t.id);
    const d = svc.subtasks.sync(
      t.id,
      { items: [{ title: 'a', status: 'todo' }, { title: 'b', status: 'todo' }] },
      { agentId: agent.id },
    );
    expect(d.activity).toHaveLength(before);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
    expect(svc.subtasks.sync(t.id, { items: [] }).activity).toHaveLength(before);
  });

  it('promotes a todo parent to in_progress once; creating todo items alone does not', () => {
    const { t } = setup('todo');
    const onlyNew = svc.subtasks.sync(t.id, { items: [{ title: 'd', status: 'todo' }] });
    expect(onlyNew.status).toBe('todo');

    const d = svc.subtasks.sync(t.id, {
      items: [
        { title: 'a', status: 'done' },
        { title: 'b', status: 'in_progress' },
      ],
    });
    expect(d.status).toBe('in_progress');
    const promotions = d.activity.filter((a) => a.type === 'task.status_changed');
    expect(promotions).toHaveLength(1);
    expect(promotions[0]!.payload).toEqual({ from: 'todo', to: 'in_progress' });
  });

  it('a new non-todo item also promotes a todo parent', () => {
    const { t } = setup('todo');
    expect(svc.subtasks.sync(t.id, { items: [{ title: 'z', status: 'in_progress' }] }).status).toBe('in_progress');
  });

  it('throws NotFoundError for an unknown task without emitting', () => {
    expect(() => svc.subtasks.sync('nope', { items: [{ title: 'a', status: 'done' }] })).toThrow(NotFoundError);
    expect(events).toEqual([]);
  });
});
