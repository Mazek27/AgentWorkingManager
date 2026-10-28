import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let clock: number;

const MIN = 60_000;
const STALE_MS = 15 * MIN;

const tick = (ms: number) => {
  clock += ms;
  vi.setSystemTime(clock);
};
const now = () => new Date(clock);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = Date.parse('2026-10-13T08:00:00.000Z');
  vi.setSystemTime(clock);
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  sqlite.close();
  vi.useRealTimers();
});

/** Project `demo` (auto-resume as given), marker label `agent-ready`, two worker slots and a task alice holds. */
const setup = (autoResume: { enabled: boolean; delayMin?: number; maxAttempts?: number }) => {
  const project = svc.projects.create({ name: 'demo' });
  svc.projects.update(project.id, { autoResume: { delayMin: 30, maxAttempts: 2, ...autoResume } });
  const label = svc.labels.create(project.id, { name: 'agent-ready' });
  const w1 = svc.workers.register({ project: 'demo', host: 'box', slot: 1, version: '0.60.0', label: 'agent-ready' });
  const w2 = svc.workers.register({ project: 'demo', host: 'box', slot: 2, version: '0.60.0', label: 'agent-ready' });
  const alice = svc.agents.register({ name: 'alice', project: 'demo' }).agent;
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
  svc.tasks.claim(task.id, alice.id);
  expect(svc.tasks.get(task.id).status).toBe('in_progress');
  return { project, label, w1: w1.agentId, w2: w2.agentId, alice: alice.id, task };
};

/** Lets `holder` go stale while the `live` agents keep beating; returns the holder's staleAt. */
const goStale = (holder: string, live: string[]) => {
  tick(STALE_MS + MIN);
  for (const id of live) svc.agents.heartbeat(id);
  svc.agents.sweepStale(STALE_MS);
  const staleAt = svc.agents.mustGet(holder).staleAt;
  expect(staleAt).not.toBeNull();
  return staleAt!;
};

const autoActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 200)
    .filter((a) => a.type.startsWith('task.auto_resume'))
    .reverse()
    .map((a) => ({ type: a.type, taskId: a.taskId, agentId: a.agentId, payload: a.payload }));

const notes = (taskId: string) => svc.noteEntries.list(taskId).entries.map((e) => e.body);
const labelNames = (taskId: string) => svc.tasks.get(taskId).labels.map((l) => l.name);

describe('auto-resume service', () => {
  it('leaves a project with auto-resume off untouched', () => {
    const { project, alice, w1, w2, task } = setup({ enabled: false });
    goStale(alice, [w1, w2]);
    tick(60 * MIN);
    expect(svc.autoResume.runDue(now())).toEqual({ resumed: [], gaveUp: [], skipped: [] });
    expect(autoActivity(project.id)).toEqual([]);
    expect(labelNames(task.id)).toEqual([]);
  });

  it('hands over after delayMin, once per staleness, then gives up after maxAttempts', () => {
    const { project, label, alice, w1, w2, task } = setup({ enabled: true });
    goStale(alice, [w1, w2]);

    // Before the delay: nothing.
    tick(20 * MIN);
    expect(svc.autoResume.runDue(now())).toEqual({ resumed: [], gaveUp: [], skipped: [] });

    // After the delay: label added, note, attempt 1/2.
    tick(10 * MIN);
    events.length = 0;
    expect(svc.autoResume.runDue(now()).resumed).toEqual([task.id]);
    expect(labelNames(task.id)).toEqual(['agent-ready']);
    expect(notes(task.id)).toContain('auto-resumed by AWM (attempt 1/2)');
    expect(autoActivity(project.id)).toEqual([
      {
        type: 'task.auto_resumed',
        taskId: task.id,
        agentId: null,
        payload: { attempt: 1, maxAttempts: 2, labelId: label.id, labelAdded: true, staleAgentId: alice },
      },
    ]);
    expect(events.some((e) => e.type === 'task.changed' && e.taskId === task.id)).toBe(true);
    const detail = svc.tasks.get(task.id);
    expect(detail.status).toBe('in_progress');
    expect(detail.assignedAgentId).toBe(alice);

    // Next tick: already handed over, no duplicate.
    tick(MIN);
    expect(svc.autoResume.runDue(now()).resumed).toEqual([]);
    expect(autoActivity(project.id)).toHaveLength(1);

    // Worker slot 1 picks it up and goes stale too: attempt 2 (label already there), through slot 2.
    svc.tasks.claim(task.id, w1);
    goStale(w1, [w2]);
    tick(30 * MIN);
    expect(svc.autoResume.runDue(now()).resumed).toEqual([task.id]);
    expect(notes(task.id)).toContain('auto-resumed by AWM (attempt 2/2)');
    expect(autoActivity(project.id)[1]).toMatchObject({
      type: 'task.auto_resumed',
      payload: { attempt: 2, maxAttempts: 2, labelId: label.id, labelAdded: false, staleAgentId: w1 },
    });
    expect(svc.autoResume.runDue(now()).resumed).toEqual([]);

    // Slot 2 takes it and goes stale: out of attempts, gives up once and removes the label it added.
    svc.tasks.claim(task.id, w2);
    goStale(w2, []);
    tick(30 * MIN);
    expect(svc.autoResume.runDue(now())).toEqual({ resumed: [], gaveUp: [task.id], skipped: [] });
    expect(labelNames(task.id)).toEqual([]);
    expect(notes(task.id)).toContain('auto-resume gave up after 2/2 attempts; the task stays orphaned');
    expect(autoActivity(project.id)[2]).toEqual({
      type: 'task.auto_resume_gave_up',
      taskId: task.id,
      agentId: null,
      payload: { attempts: 2, maxAttempts: 2, removedLabelIds: [label.id] },
    });
    const after = svc.tasks.get(task.id);
    expect(after.status).toBe('in_progress');
    expect(after.assignedAgentId).toBe(w2);

    tick(60 * MIN);
    expect(svc.autoResume.runDue(now())).toEqual({ resumed: [], gaveUp: [], skipped: [] });
    expect(autoActivity(project.id)).toHaveLength(3);
  });

  it('skips the task when no live worker with a marker label runs (nothing written, not counted)', () => {
    const { project, alice, w1, w2, task } = setup({ enabled: true, maxAttempts: 1 });
    svc.workers.stopped(w1, 'shutdown');
    svc.workers.stopped(w2, 'shutdown');
    goStale(alice, [w1, w2]);
    tick(30 * MIN);
    expect(svc.autoResume.runDue(now())).toEqual({ resumed: [], gaveUp: [], skipped: [task.id] });
    expect(autoActivity(project.id)).toEqual([]);
    expect(labelNames(task.id)).toEqual([]);
    expect(notes(task.id)).toEqual([]);
  });

  it('keeps a marker label a human had put on the task when giving up', () => {
    const { project, label, alice, w1, w2, task } = setup({ enabled: true, maxAttempts: 1 });
    svc.tasks.update(task.id, { labelIds: [label.id] });
    goStale(alice, [w1, w2]);
    tick(30 * MIN);
    expect(svc.autoResume.runDue(now()).resumed).toEqual([task.id]);
    svc.tasks.claim(task.id, w1);
    goStale(w1, [w2]);
    tick(30 * MIN);
    expect(svc.autoResume.runDue(now()).gaveUp).toEqual([task.id]);
    expect(labelNames(task.id)).toEqual(['agent-ready']);
    expect(autoActivity(project.id).at(-1)?.payload).toEqual({ attempts: 1, maxAttempts: 1, removedLabelIds: [] });
  });
});
