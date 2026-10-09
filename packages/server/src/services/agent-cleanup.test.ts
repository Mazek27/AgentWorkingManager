import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_CLEANUP, UpdateProjectInput, type ServerEvent } from '@awm/shared';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { isActorActivity } from './sessions.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const MIN = 60_000;
const register = (name: string, project = 'demo') => svc.agents.register({ name, project });
/** Moves an agent's lastSeenAt `minutesAgo` into the past. */
const lastSeen = (agentId: string, minutesAgo: number) =>
  sqlite.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run(new Date(Date.now() - minutesAgo * MIN).toISOString(), agentId);
const enable = (projectId: string, patch: Partial<typeof DEFAULT_AGENT_CLEANUP> = {}) =>
  svc.projects.update(projectId, { agentCleanup: { enabled: true, ...patch } });
const types = (projectId: string) => svc.activity.listForProject(projectId, 100).map((a) => a.type);
const latest = (projectId: string, type: string) => svc.activity.listForProject(projectId, 100).find((a) => a.type === type);

describe('agentCleanup setting', () => {
  it('defaults to off / 30 min / on task done; a partial update merges and records project.updated once', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(p.agentCleanup).toEqual(DEFAULT_AGENT_CLEANUP);
    expect(DEFAULT_AGENT_CLEANUP).toEqual({ enabled: false, idleMinutes: 30, onTaskDone: true });

    const updated = svc.projects.update(p.id, { agentCleanup: { enabled: true, idleMinutes: 45 } });
    expect(updated.agentCleanup).toEqual({ enabled: true, idleMinutes: 45, onTaskDone: true });
    expect(svc.projects.mustGet(p.id).agentCleanup).toEqual({ enabled: true, idleMinutes: 45, onTaskDone: true });
    expect(latest(p.id, 'project.updated')?.payload).toEqual({ changed: ['agentCleanup'] });

    // Same values: no-op (no activity).
    const before = types(p.id);
    svc.projects.update(p.id, { agentCleanup: { idleMinutes: 45 } });
    expect(types(p.id)).toEqual(before);
  });

  it('validates idleMinutes as an integer in 1..10080', () => {
    expect(UpdateProjectInput.safeParse({ agentCleanup: { idleMinutes: 0 } }).success).toBe(false);
    expect(UpdateProjectInput.safeParse({ agentCleanup: { idleMinutes: 10_081 } }).success).toBe(false);
    expect(UpdateProjectInput.safeParse({ agentCleanup: { idleMinutes: 1.5 } }).success).toBe(false);
    expect(UpdateProjectInput.safeParse({ agentCleanup: { idleMinutes: 10_080, onTaskDone: false } }).success).toBe(true);
    expect(UpdateProjectInput.safeParse({ agentCleanup: { enabled: 'yes' } }).success).toBe(false);
  });
});

describe('agents.sweepRemoved (idle)', () => {
  it('removes only agents of enabled projects past idleMinutes, once, with agent.removed {reason: idle}', () => {
    const a = register('alice').agent;
    const b = register('bob').agent;
    const other = register('carol', 'other').agent; // project with cleanup off
    enable(a.projectId, { idleMinutes: 30 });
    lastSeen(a.id, 31);
    lastSeen(b.id, 29);
    lastSeen(other.id, 600);
    const seenAt = svc.agents.get(a.id)!.lastSeenAt;
    events.length = 0;

    const nowMs = Date.now();
    expect(svc.agents.sweepRemoved(nowMs)).toEqual({ agentIds: [a.id] });
    expect(svc.agents.get(a.id)?.removedAt).toBe(new Date(nowMs).toISOString());
    expect(svc.agents.get(b.id)?.removedAt).toBeNull();
    expect(svc.agents.get(other.id)?.removedAt).toBeNull();
    expect(latest(a.projectId, 'agent.removed')).toMatchObject({
      agentId: a.id,
      agentName: 'alice',
      taskId: null,
      payload: { name: 'alice', reason: 'idle', lastSeenAt: seenAt, idleMinutes: 30 },
    });
    expect(events).toContainEqual({ type: 'agent.changed', projectId: a.projectId });
    expect(types(other.projectId)).not.toContain('agent.removed');

    // Idempotent: nothing new to remove -> no writes, no events.
    const before = types(a.projectId);
    events.length = 0;
    expect(svc.agents.sweepRemoved()).toEqual({ agentIds: [] });
    expect(types(a.projectId)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('does nothing while no project has cleanup enabled', () => {
    const a = register('alice').agent;
    lastSeen(a.id, 10_000);
    events.length = 0;
    expect(svc.agents.sweepRemoved()).toEqual({ agentIds: [] });
    expect(svc.agents.get(a.id)?.removedAt).toBeNull();
    expect(events).toEqual([]);
  });

  it('agent.removed is a sweep row, not the agent’s own activity (sessions / metrics)', () => {
    expect(isActorActivity({ type: 'agent.removed', agentId: 'a', payload: {} })).toBe(false);
    expect(isActorActivity({ type: 'agent.restored', agentId: 'a', payload: {} })).toBe(true);
  });
});

describe('removed agents in lists', () => {
  it('list hides removed agents unless includeRemoved; liveAgents and the overview leave them out', () => {
    const a = register('alice').agent;
    const b = register('bob').agent;
    enable(a.projectId, { idleMinutes: 1 });
    lastSeen(a.id, 1.5); // still within the live window (2 min), but past idleMinutes
    svc.agents.sweepRemoved();

    expect(svc.agents.list(a.projectId).map((x) => x.id)).toEqual([b.id]);
    expect(svc.agents.list().map((x) => x.id)).toEqual([b.id]);
    expect(svc.agents.list(a.projectId, { includeRemoved: true }).map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(svc.agents.list(undefined, { includeRemoved: true })).toHaveLength(2);
    expect(svc.overview.get().agents.map((x) => x.id)).toEqual([b.id]);

    // bob's register result lists live agents; removed alice is not among them (no restore: bob called, not alice).
    expect(register('bob').liveAgents).toEqual([]);
    expect(svc.agents.get(a.id)?.removedAt).not.toBeNull();
  });

  it('a task keeps its removed assignee (assignedAgent still resolves)', () => {
    const { agent, project } = register('alice');
    const task = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'T' }).id, agent.id);
    enable(project.id);
    lastSeen(agent.id, 31);
    svc.agents.sweepRemoved();
    const t = svc.tasks.get(task.id)!;
    expect(t.assignedAgentId).toBe(agent.id);
    expect(t.assignedAgent).toMatchObject({ id: agent.id, removedAt: expect.any(String) });
  });
});

describe('restoring a removed agent', () => {
  const removed = () => {
    const { agent, project } = register('alice');
    enable(project.id);
    lastSeen(agent.id, 31);
    svc.agents.sweepRemoved();
    const removedAt = svc.agents.get(agent.id)!.removedAt;
    expect(removedAt).toEqual(expect.any(String));
    events.length = 0;
    return { agent, project, removedAt };
  };

  it('touch (any agent call) restores it with agent.restored {name, removedSince}', () => {
    const { agent, project, removedAt } = removed();
    const back = svc.agents.touch(agent.id);
    expect(back?.removedAt).toBeNull();
    expect(Date.now() - Date.parse(back!.lastSeenAt)).toBeLessThan(5000);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.restored',
      agentId: agent.id,
      payload: { name: 'alice', removedSince: removedAt },
    });
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
    expect(svc.agents.list(project.id).map((x) => x.id)).toEqual([agent.id]);

    // A second touch is the fast path again: no activity.
    const before = types(project.id);
    svc.agents.touch(agent.id);
    expect(types(project.id)).toEqual(before);
  });

  it('a mutation with the agent as actor restores it', () => {
    const { agent, project } = removed();
    const task = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.addNote(task.id, { text: 'back' }, { agentId: agent.id });
    expect(svc.agents.get(agent.id)?.removedAt).toBeNull();
  });

  it('the heartbeat keeps a removed agent removed but bumps lastSeenAt', () => {
    const { agent, project } = removed();
    const before = types(project.id);
    const hb = svc.agents.heartbeat(agent.id);
    expect(hb.removedAt).not.toBeNull();
    expect(Date.now() - Date.parse(hb.lastSeenAt)).toBeLessThan(5000);
    expect(types(project.id)).toEqual(before);
    // Fresh lastSeenAt: the idle sweep does not remove it again (it is still removed, nothing to do).
    expect(svc.agents.sweepRemoved()).toEqual({ agentIds: [] });
  });

  it('register restores it under the same agentId with agent.restored', () => {
    const { agent, project, removedAt } = removed();
    const r = register('alice');
    expect(r.agent.id).toBe(agent.id);
    expect(r.agent.removedAt).toBeNull();
    expect(latest(project.id, 'agent.restored')?.payload).toEqual({ name: 'alice', removedSince: removedAt });
    expect(types(project.id).slice(0, 2)).toEqual(['agent.restored', 'agent.registered']); // newest first
  });

  it('a stale and removed agent records both agent.resumed and agent.restored on its next call', () => {
    const { agent, project } = removed();
    svc.agents.sweepStale(15 * MIN);
    expect(svc.agents.get(agent.id)?.staleAt).toEqual(expect.any(String));
    svc.agents.touch(agent.id);
    expect(svc.agents.get(agent.id)).toMatchObject({ staleAt: null, removedAt: null });
    expect(types(project.id).slice(0, 2)).toEqual(['agent.restored', 'agent.resumed']);
  });

  it('the heartbeat of a stale and removed agent resumes it but keeps it removed', () => {
    const { agent, project } = removed();
    svc.agents.sweepStale(15 * MIN);
    svc.agents.heartbeat(agent.id);
    expect(svc.agents.get(agent.id)).toMatchObject({ staleAt: null, removedAt: expect.any(String) });
    expect(types(project.id)[0]).toBe('agent.resumed');
  });
});

describe('removal when the task is done (onTaskDone)', () => {
  const setup = (cleanup: Partial<typeof DEFAULT_AGENT_CLEANUP> | null = {}) => {
    const { agent, project } = register('alice');
    if (cleanup) enable(project.id, cleanup);
    const task = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'T' }).id, agent.id);
    events.length = 0;
    return { agent, project, task, actor: { agentId: agent.id } };
  };

  it('the agent finishing its only open task is removed, and its next call restores it', () => {
    const { agent, project, task, actor } = setup();
    svc.tasks.update(task.id, { status: 'done' }, actor);
    const after = svc.agents.get(agent.id)!;
    expect(after.removedAt).toEqual(expect.any(String));
    expect(latest(project.id, 'agent.removed')).toMatchObject({
      agentId: agent.id,
      payload: { name: 'alice', reason: 'task_done', taskId: task.id },
    });
    expect(types(project.id).slice(0, 2)).toEqual(['agent.removed', 'task.status_changed']);
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
    expect(svc.agents.list(project.id)).toEqual([]);

    svc.agents.touch(agent.id);
    expect(svc.agents.get(agent.id)?.removedAt).toBeNull();
    expect(latest(project.id, 'agent.restored')?.payload).toMatchObject({ name: 'alice', removedSince: after.removedAt });
  });

  it('also when the UI (no actor) marks it done, and through move()', () => {
    const { agent, project, task } = setup();
    svc.tasks.update(task.id, { status: 'done' });
    expect(svc.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));

    register('alice'); // back
    const second = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'T2' }).id, agent.id);
    svc.tasks.move(second.id, { status: 'done' }, { agentId: agent.id });
    expect(svc.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
  });

  it('keeps the agent while it has another open task (deleted and done tasks do not count)', () => {
    const { agent, project, task, actor } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'other', agentId: agent.id, status: 'blocked' });
    svc.tasks.create({ projectId: project.id, title: 'old', agentId: agent.id, status: 'done' });
    svc.tasks.update(task.id, { status: 'done' }, actor);
    expect(svc.agents.get(agent.id)?.removedAt).toBeNull();
    expect(types(project.id)).not.toContain('agent.removed');

    svc.tasks.delete(other.id); // soft delete: no longer an open task
    const third = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'third' }).id, agent.id);
    svc.tasks.update(third.id, { status: 'done' }, actor);
    expect(svc.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
  });

  it('nothing happens with onTaskDone off, with cleanup disabled, or for an unassigned task', () => {
    const off = setup({ onTaskDone: false });
    svc.tasks.update(off.task.id, { status: 'done' }, off.actor);
    expect(svc.agents.get(off.agent.id)?.removedAt).toBeNull();

    svc.projects.update(off.project.id, { agentCleanup: { enabled: false, onTaskDone: true } });
    const t = svc.tasks.claim(svc.tasks.create({ projectId: off.project.id, title: 'T2' }).id, off.agent.id);
    svc.tasks.update(t.id, { status: 'done' }, off.actor);
    expect(svc.agents.get(off.agent.id)?.removedAt).toBeNull();

    enable(off.project.id, { onTaskDone: true });
    const free = svc.tasks.create({ projectId: off.project.id, title: 'free' });
    svc.tasks.update(free.id, { status: 'done' }, off.actor);
    expect(svc.agents.get(off.agent.id)?.removedAt).toBeNull();
    expect(types(off.project.id)).not.toContain('agent.removed');
  });

  it('a removed agent that finishes another task is restored by the call, then removed again', () => {
    const { agent, project, actor } = setup();
    lastSeen(agent.id, 31);
    svc.agents.sweepRemoved();
    expect(svc.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
    const [open] = svc.tasks.list(project.id, { status: ['in_progress'] });
    svc.tasks.update(open!.id, { status: 'done' }, actor);
    expect(svc.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
    expect(types(project.id).slice(0, 3)).toEqual(['agent.removed', 'task.status_changed', 'agent.restored']);
  });
});
