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
  it('register creates project + agent and returns claimable tasks', () => {
    const { agent, project, claimableTasks, otherOpenCount } = register();
    expect(project.name).toBe('demo');
    expect(agent).toMatchObject({ name: 'alice', projectId: project.id, sessionLabel: null });
    expect(claimableTasks).toEqual([]);
    expect(otherOpenCount).toBe(0);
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
    expect(second.claimableTasks.map((t) => t.title)).toEqual(['open']);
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

describe('tasks.claim/release', () => {
  const WRITE_EVENTS = ['task.changed', 'activity.added'];
  /** Moves an agent's lastSeenAt into the past (stale once beyond AGENT_STALE_AFTER_MS = 15 min). */
  const lastSeen = (agentId: string, minutesAgo: number) =>
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), agentId);
  const setup = () => {
    const a = register('alice');
    const b = register('bob');
    const task = svc.tasks.create({ projectId: a.project.id, title: 'T' });
    events.length = 0;
    return { a: a.agent, b: b.agent, project: a.project, task };
  };
  const types = (taskId: string) => svc.activity.listForTask(taskId, 50).map((x) => x.type);

  it('claim assigns an unassigned todo task, sets in_progress, records task.claimed + task.status_changed, emits task.changed', () => {
    const { a, project, task } = setup();
    const d = svc.tasks.claim(task.id, a.id);
    expect(d).toMatchObject({ assignedAgentId: a.id, status: 'in_progress' });
    expect(d.assignedAgent?.name).toBe('alice');
    const acts = svc.activity.listForTask(task.id, 50);
    expect(acts.find((x) => x.type === 'task.claimed')).toMatchObject({
      agentId: a.id,
      payload: { previousAgentId: null, stale: false },
    });
    expect(acts.find((x) => x.type === 'task.status_changed')?.payload).toEqual({ from: 'todo', to: 'in_progress' });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id },
    ]);
  });

  it('claim of an unassigned in_progress task keeps the status and records only task.claimed', () => {
    const { a, task } = setup();
    svc.tasks.update(task.id, { status: 'in_progress' });
    const before = types(task.id).length;
    svc.tasks.claim(task.id, a.id);
    const after = types(task.id);
    expect(after.slice(0, after.length - before)).toEqual(['task.claimed']);
  });

  it('claim is idempotent for the current holder (no activity, no events on repeat)', () => {
    const { a, task } = setup();
    svc.tasks.claim(task.id, a.id);
    const before = types(task.id);
    events.length = 0;
    const again = svc.tasks.claim(task.id, a.id);
    expect(again).toMatchObject({ assignedAgentId: a.id, status: 'in_progress' });
    expect(types(task.id)).toEqual(before);
    expect(events.filter((e) => WRITE_EVENTS.includes(e.type))).toEqual([]);
  });

  it('claim by the holder of an assigned todo task moves it to in_progress without task.claimed', () => {
    const { a, project } = setup();
    const own = svc.tasks.create({ projectId: project.id, title: 'mine', agentId: a.id });
    svc.tasks.claim(own.id, a.id);
    expect(types(own.id)).not.toContain('task.claimed');
    expect(types(own.id)[0]).toBe('task.status_changed');
  });

  it('claim of a task held by a live agent throws ConflictError and writes nothing', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    const before = types(task.id);
    events.length = 0;
    expect(() => svc.tasks.claim(task.id, b.id)).toThrow(/^Task is held by alice \(last seen /);
    expect(() => svc.tasks.claim(task.id, b.id)).toThrow(ConflictError);
    expect(svc.tasks.get(task.id)?.assignedAgentId).toBe(a.id);
    expect(types(task.id)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('claim takes over a task held by a stale agent (payload previousAgentId, stale: true)', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    lastSeen(a.id, 16);
    const d = svc.tasks.claim(task.id, b.id);
    expect(d.assignedAgentId).toBe(b.id);
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'task.claimed',
      agentId: b.id,
      payload: { previousAgentId: a.id, stale: true },
    });
    // the claim refreshed bob, so alice cannot take it back while bob is live
    expect(() => svc.tasks.claim(task.id, a.id)).toThrow(/held by bob/);
  });

  it('claim rejects done and blocked tasks, and agents from another project', () => {
    const { a, project } = setup();
    const done = svc.tasks.create({ projectId: project.id, title: 'd', status: 'done' });
    const blocked = svc.tasks.create({ projectId: project.id, title: 'b', status: 'blocked' });
    expect(() => svc.tasks.claim(done.id, a.id)).toThrow('Task is done');
    expect(() => svc.tasks.claim(blocked.id, a.id)).toThrow('Task is blocked; set it to todo or in_progress first');
    const stranger = register('carol', 'other').agent;
    expect(() => svc.tasks.claim(blocked.id, stranger.id)).toThrow('Agent belongs to another project');
  });

  it('claim throws NotFoundError for unknown task or agent', () => {
    const { a, task } = setup();
    expect(() => svc.tasks.claim('nope', a.id)).toThrow(NotFoundError);
    expect(() => svc.tasks.claim(task.id, 'ghost')).toThrow(NotFoundError);
  });

  it('release unassigns, moves in_progress to todo, keeps blocked, appends the note', () => {
    const { a, project, task } = setup();
    svc.tasks.claim(task.id, a.id);
    events.length = 0;
    expect(svc.tasks.release(task.id, a.id, 'Stopped after step 2.')).toEqual({ taskId: task.id, status: 'todo' });
    const d = svc.tasks.get(task.id)!;
    expect(d).toMatchObject({ assignedAgentId: null, status: 'todo' });
    expect(d.notes).toMatch(/\] Stopped after step 2\.$/);
    const acts = svc.activity.listForTask(task.id, 3);
    expect(acts.map((x) => x.type).sort()).toEqual(['note.added', 'task.released', 'task.status_changed']);
    expect(acts.find((x) => x.type === 'task.released')?.payload).toEqual({ statusFrom: 'in_progress', statusTo: 'todo' });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id },
    ]);

    const blocked = svc.tasks.create({ projectId: project.id, title: 'b', agentId: a.id, status: 'blocked' });
    expect(svc.tasks.release(blocked.id, a.id)).toEqual({ taskId: blocked.id, status: 'blocked' });
    expect(svc.tasks.get(blocked.id)).toMatchObject({ assignedAgentId: null, status: 'blocked', notes: null });
    expect(types(blocked.id)).not.toContain('task.status_changed');
  });

  it('release leaves subtasks untouched', () => {
    const { a, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'with subs', subtasks: ['one'], agentId: a.id });
    svc.subtasks.update(t.subtasks[0]!.id, { status: 'in_progress' });
    svc.tasks.release(t.id, a.id);
    expect(svc.tasks.get(t.id)?.subtasks[0]?.status).toBe('in_progress');
  });

  it('release by a non-holder or of a done task throws ConflictError', () => {
    const { a, b, project, task } = setup();
    expect(() => svc.tasks.release(task.id, a.id)).toThrow('Task is not assigned to you');
    svc.tasks.claim(task.id, a.id);
    expect(() => svc.tasks.release(task.id, b.id)).toThrow('Task is not assigned to you');
    const done = svc.tasks.create({ projectId: project.id, title: 'd', agentId: a.id, status: 'done' });
    expect(() => svc.tasks.release(done.id, a.id)).toThrow('Task is done');
    expect(() => svc.tasks.release('nope', a.id)).toThrow(NotFoundError);
  });

  it('update with an agent actor cannot reassign a task held by a live agent; UI actor can', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    expect(() => svc.tasks.update(task.id, { assignedAgentId: b.id }, { agentId: b.id })).toThrow(
      'Task is held by alice; use claim_task',
    );
    expect(() => svc.tasks.update(task.id, { assignedAgentId: null }, { agentId: b.id })).toThrow(ConflictError);
    // other fields stay writable for any agent
    expect(svc.tasks.update(task.id, { title: 'T2' }, { agentId: b.id }).title).toBe('T2');
    // the holder may hand it over, a stale holder loses the protection, and the UI is never guarded
    expect(svc.tasks.update(task.id, { assignedAgentId: b.id }, { agentId: a.id }).assignedAgentId).toBe(b.id);
    lastSeen(b.id, 20);
    expect(svc.tasks.update(task.id, { assignedAgentId: a.id }, { agentId: a.id }).assignedAgentId).toBe(a.id);
    expect(svc.tasks.update(task.id, { assignedAgentId: null }).assignedAgentId).toBeNull();
  });

  it('register returns claimableTasks (unassigned, own, stale-held; no blocked/done/live-held) and otherOpenCount', () => {
    const { a, b, project } = setup();
    const p = project.id;
    svc.tasks.create({ projectId: p, title: 'unassigned' });
    svc.tasks.create({ projectId: p, title: 'live-held', agentId: b.id, status: 'in_progress' });
    const staleHeld = svc.tasks.create({ projectId: p, title: 'stale-held' });
    svc.tasks.create({ projectId: p, title: 'blocked', status: 'blocked' });
    svc.tasks.create({ projectId: p, title: 'done', status: 'done' });
    const carol = register('carol').agent;
    svc.tasks.claim(staleHeld.id, carol.id);
    svc.tasks.create({ projectId: p, title: 'own', agentId: a.id });
    lastSeen(carol.id, 30);

    const r = register('alice');
    expect(r.claimableTasks.map((t) => t.title)).toEqual(['own', 'T', 'unassigned', 'stale-held']);
    expect(r.otherOpenCount).toBe(2); // blocked + live-held
  });
});

describe('task dependencies', () => {
  const setup = () => {
    const { agent, project } = register();
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    events.length = 0;
    return { agent, project, a, b, actor: { agentId: agent.id } };
  };
  const depActs = (taskId: string) =>
    svc.activity.listForTask(taskId, 50).filter((x) => x.type === 'task.dependencies_changed');
  const edgeCount = () => sqlite.prepare('SELECT COUNT(*) FROM task_dependencies').pluck().get();

  it('create with blockedBy stores edges and returns blockedBy / isReady', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [b.id, a.id, b.id] });
    expect(c).toMatchObject({ blockedBy: [b.id, a.id], isReady: false });
    expect(c.blockedByTasks).toEqual([
      { id: b.id, title: 'B', status: 'todo' },
      { id: a.id, title: 'A', status: 'todo' },
    ]);
    expect(depActs(c.id).map((x) => x.payload)).toEqual([{ added: [b.id, a.id], removed: [] }]);
    const listed = svc.tasks.list(project.id);
    expect(listed.find((t) => t.id === a.id)).toMatchObject({ blockedBy: [], isReady: true });
    expect(listed.find((t) => t.id === c.id)).toMatchObject({ blockedBy: [b.id, a.id], isReady: false });
  });

  it('update blockedBy replaces the set and records task.dependencies_changed {added, removed}; same set is a no-op', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const d = svc.tasks.update(c.id, { blockedBy: [b.id] });
    expect(d.blockedBy).toEqual([b.id]);
    expect(depActs(c.id)[0]?.payload).toEqual({ added: [b.id], removed: [a.id] });
    events.length = 0;
    svc.tasks.update(c.id, { blockedBy: [b.id, b.id] });
    expect(depActs(c.id)).toHaveLength(2);
    expect(events).toEqual([]);
    expect(svc.tasks.update(c.id, { blockedBy: [] })).toMatchObject({ blockedBy: [], isReady: true });
  });

  it('rejects self, cross-project and unknown ids without writing', () => {
    const { a, b } = setup();
    const other = svc.tasks.create({ projectId: svc.projects.create({ name: 'other' }).id, title: 'X' });
    events.length = 0;
    expect(() => svc.tasks.update(a.id, { blockedBy: [a.id] })).toThrow(/cannot depend on itself/);
    expect(() => svc.tasks.update(a.id, { blockedBy: [b.id, other.id] })).toThrow(ConflictError);
    expect(() => svc.tasks.update(a.id, { blockedBy: [b.id, 'nope'] })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: a.projectId, title: 'Z', blockedBy: ['nope'] })).toThrow(NotFoundError);
    expect(svc.tasks.list(a.projectId).map((t) => t.title)).toEqual(['A', 'B']);
    expect(edgeCount()).toBe(0);
    expect(events).toEqual([]);
  });

  it('rejects a cycle A -> B -> C -> A with the path in the message', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C' });
    svc.tasks.update(a.id, { blockedBy: [b.id] });
    svc.tasks.update(b.id, { blockedBy: [c.id] });
    expect(() => svc.tasks.update(c.id, { blockedBy: [a.id] })).toThrow(
      `Dependency cycle: #${c.id} -> #${a.id} -> #${b.id} -> #${c.id}`,
    );
    expect(svc.tasks.get(c.id)?.blockedBy).toEqual([]);
  });

  it('isReady flips when a prerequisite becomes done or is reopened; emits task.changed for dependents', () => {
    const { project, a } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const dependentChanged = { type: 'task.changed', projectId: project.id, taskId: c.id };
    events.length = 0;
    svc.tasks.update(a.id, { status: 'done' });
    expect(svc.tasks.get(c.id)?.isReady).toBe(true);
    expect(events).toContainEqual(dependentChanged);
    events.length = 0;
    svc.tasks.update(a.id, { status: 'todo' });
    expect(svc.tasks.get(c.id)?.isReady).toBe(false);
    expect(events).toContainEqual(dependentChanged);
    events.length = 0;
    svc.tasks.update(a.id, { status: 'in_progress' });
    expect(events).not.toContainEqual(dependentChanged);
  });

  it('agent cannot move a not-ready task to in_progress (update, create with status, claim); UI actor can', () => {
    const { project, a, b, actor, agent } = setup();
    svc.tasks.update(b.id, { blockedBy: [a.id] });
    expect(() => svc.tasks.update(b.id, { status: 'in_progress' }, actor)).toThrow(
      `Task #${b.id} is waiting on: #${a.id} 'A' (todo); finish those first or pick a task with isReady: true`,
    );
    expect(() => svc.tasks.claim(b.id, agent.id)).toThrow(/waiting on/);
    expect(() =>
      svc.tasks.create(
        { projectId: project.id, title: 'D', status: 'in_progress', blockedBy: [a.id], agentId: agent.id },
        actor,
      ),
    ).toThrow(ConflictError);
    expect(svc.tasks.list(project.id).map((t) => t.title)).toEqual(['A', 'B']);
    expect(svc.tasks.get(b.id)?.status).toBe('todo');
    // Not gated: other statuses, assignment, and the UI.
    expect(svc.tasks.update(b.id, { status: 'blocked' }, actor).status).toBe('blocked');
    expect(svc.tasks.update(b.id, { assignedAgentId: agent.id }, actor).assignedAgentId).toBe(agent.id);
    expect(svc.tasks.update(b.id, { status: 'in_progress' })).toMatchObject({ status: 'in_progress', isReady: false });
    svc.tasks.update(a.id, { status: 'done' });
    svc.tasks.update(b.id, { status: 'todo' });
    expect(svc.tasks.claim(b.id, agent.id).status).toBe('in_progress');
  });

  it('subtask status change / sync by an agent on a not-ready todo task throws ConflictError and rolls back', () => {
    const { project, a, actor } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', subtasks: ['s1'], blockedBy: [a.id] });
    const s1 = c.subtasks[0]!;
    events.length = 0;
    expect(() => svc.subtasks.update(s1.id, { status: 'in_progress' }, actor)).toThrow(ConflictError);
    const items = [
      { title: 's1', status: 'done' as const },
      { title: 'new', status: 'todo' as const },
    ];
    expect(() => svc.subtasks.sync(c.id, { items }, actor)).toThrow(ConflictError);
    const after = svc.tasks.get(c.id)!;
    expect(after.status).toBe('todo');
    expect(after.subtasks.map((s) => [s.title, s.status])).toEqual([['s1', 'todo']]);
    expect(events).toEqual([]);
    // Non-status edits and the UI are not gated.
    expect(svc.subtasks.update(s1.id, { title: 'renamed' }, actor).title).toBe('renamed');
    svc.subtasks.update(s1.id, { status: 'in_progress' });
    expect(svc.tasks.get(c.id)?.status).toBe('in_progress');
  });

  it('deleting a prerequisite cascades edges, records activity on dependents and makes them ready', () => {
    const { project, a } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    events.length = 0;
    svc.tasks.delete(a.id);
    expect(svc.tasks.get(c.id)).toMatchObject({ blockedBy: [], isReady: true, blockedByTasks: [] });
    expect(depActs(c.id)[0]?.payload).toEqual({ added: [], removed: [a.id], reason: 'deleted' });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: c.id });
    expect(edgeCount()).toBe(0);
  });

  it('register lists only ready tasks in claimableTasks and counts the rest in otherOpenCount', () => {
    const { project, a } = setup();
    svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const r = register();
    expect(r.claimableTasks.map((t) => [t.title, t.isReady, t.blockedBy])).toEqual([
      ['A', true, []],
      ['B', true, []],
    ]);
    expect(r.otherOpenCount).toBe(1);
  });

  it('get returns blockedByTasks and blocks', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    svc.tasks.update(b.id, { blockedBy: [a.id] });
    svc.tasks.update(a.id, { status: 'done' });
    expect(svc.tasks.get(a.id)?.blocks).toEqual([
      { id: b.id, title: 'B', status: 'todo' },
      { id: c.id, title: 'C', status: 'todo' },
    ]);
    expect(svc.tasks.get(c.id)?.blockedByTasks).toEqual([{ id: a.id, title: 'A', status: 'done' }]);
  });
});
