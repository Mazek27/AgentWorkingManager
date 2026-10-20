import type { RegisterWorkerInput, ServerEvent, WorkerOutcome } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { runAsUser } from './request-user.js';
import { ABANDONED_ERROR, hostSlug, WORKER_OUTPUT_EVENT_THROTTLE_MS, workerAgentName } from './workers.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let clock: number;

/** Moves the fake clock forward (default 1 s), so rows get distinct timestamps. */
const tick = (ms = 1000) => {
  clock += ms;
  vi.setSystemTime(clock);
};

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

const base: RegisterWorkerInput = { project: 'demo', host: 'Build Box', slot: 1, version: '0.50.0' };

/** A registered worker plus a task it holds. */
const setup = (input: Partial<RegisterWorkerInput> = {}) => {
  const reg = svc.workers.register({ ...base, ...input });
  const task = svc.tasks.create({ projectId: reg.projectId, title: 'Fix login' });
  svc.tasks.claim(task.id, reg.agentId);
  tick();
  events.length = 0;
  return { ...reg, task };
};

const workerActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 100)
    .filter((a) => a.type.startsWith('worker.'))
    .reverse()
    .map((a) => ({ type: a.type, taskId: a.taskId, agentId: a.agentId, payload: a.payload }));

const eventTypes = () => events.filter((e) => e.type !== 'activity.added').map((e) => `${e.type}:${e.taskId ?? ''}`);

/** Opens and finishes one run of `agentId` on `taskId` with `outcome`. */
const runOnce = (agentId: string, taskId: string, outcome: WorkerOutcome, escalated?: boolean) => {
  const run = svc.workers.startRun(agentId, { taskId });
  tick();
  svc.workers.updateRun(run.id, { outcome, ...(escalated ? { escalated } : {}) }, agentId);
  tick();
  return run;
};

describe('workers service: register / stopped / list', () => {
  it('registers the slot agent worker-<host>-<slot> (implementer), upserts the row and records worker.started', () => {
    svc.labels.create(svc.projects.create({ name: 'demo' }).id, { name: 'ready-for-agent' });
    events.length = 0;
    const r = svc.workers.register({ ...base, label: 'READY-for-agent', pid: 42, config: { model: 'opus' } });
    expect(r.agentName).toBe('worker-build-box-1');
    expect(r.reviewRequired).toBe(false);
    expect(r.labelId).not.toBeNull();
    const agent = svc.agents.mustGet(r.agentId);
    expect(agent).toMatchObject({ name: 'worker-build-box-1', role: 'implementer', projectId: r.projectId });
    expect(svc.workers.list()).toEqual([
      expect.objectContaining({
        agent: expect.objectContaining({ id: r.agentId }),
        host: 'Build Box',
        slot: 1,
        pid: 42,
        version: '0.50.0',
        labelId: r.labelId,
        labelName: 'ready-for-agent',
        config: { model: 'opus' },
        stoppedAt: null,
        currentRun: null,
      }),
    ]);
    expect(workerActivity(r.projectId)).toEqual([
      {
        type: 'worker.started',
        taskId: null,
        agentId: r.agentId,
        payload: { agentId: r.agentId, host: 'Build Box', slot: 1, version: '0.50.0', label: 'ready-for-agent' },
      },
    ]);
    expect(eventTypes()).toEqual(expect.arrayContaining(['worker.changed:', 'agent.changed:']));
  });

  it('re-registering is an upsert: same agent, stoppedAt cleared, fields replaced; a pause survives', () => {
    const first = svc.workers.register(base);
    svc.workers.stopped(first.agentId, 'SIGTERM');
    svc.agents.setPaused(first.agentId, true, 'lunch', undefined);
    tick();
    const again = svc.workers.register({ ...base, version: '0.51.0', project: first.projectId });
    expect(again.agentId).toBe(first.agentId);
    expect(svc.workers.list()).toHaveLength(1);
    expect(svc.workers.list()[0]).toMatchObject({ version: '0.51.0', stoppedAt: null, labelId: null, labelName: null });
    expect(svc.agents.mustGet(first.agentId).pausedAt).not.toBeNull();
    expect(workerActivity(first.projectId).map((a) => a.type)).toEqual([
      'worker.started',
      'worker.stopped',
      'worker.started',
    ]);
  });

  it('an unknown label is a NotFoundError and writes nothing; a hidden project is a ForbiddenError', () => {
    svc.projects.create({ name: 'demo' });
    expect(() => svc.workers.register({ ...base, label: 'nope' })).toThrow(NotFoundError);
    expect(svc.agents.list()).toEqual([]);
    expect(svc.workers.list({ includeStopped: true })).toEqual([]);
    const owner = svc.users.create({ name: 'Olga' }).user;
    const outsider = svc.users.create({ name: 'Zofia' }).user;
    const p = runAsUser({ id: owner.id, name: 'Olga', role: 'member' }, () => svc.projects.create({ name: 'secret' }));
    svc.access.setVisibility(p.id, 'restricted');
    expect(() =>
      runAsUser({ id: outsider.id, name: 'Zofia', role: 'member' }, () =>
        svc.workers.register({ ...base, project: 'secret' }),
      ),
    ).toThrow(ForbiddenError);
  });

  it('stopped sets stoppedAt once and records worker.stopped; list hides stopped workers unless includeStopped', () => {
    const a = svc.workers.register(base);
    const b = svc.workers.register({ ...base, slot: 2 });
    events.length = 0;
    svc.workers.stopped(a.agentId, 'SIGINT');
    svc.workers.stopped(a.agentId, 'again');
    expect(workerActivity(a.projectId).filter((x) => x.type === 'worker.stopped')).toEqual([
      { type: 'worker.stopped', taskId: null, agentId: a.agentId, payload: { agentId: a.agentId, reason: 'SIGINT' } },
    ]);
    expect(eventTypes()).toEqual(['worker.changed:']);
    expect(svc.workers.list().map((w) => w.agent.id)).toEqual([b.agentId]);
    expect(svc.workers.list({ includeStopped: true }).map((w) => w.slot)).toEqual([1, 2]);
    expect(svc.workers.list({ projectId: 'other', includeStopped: true })).toEqual([]);
    expect(() => svc.workers.stopped('nope', 'x')).toThrow(NotFoundError);
    // A normal agent is not a worker.
    const plain = svc.agents.register({ name: 'alice', project: 'demo' }).agent;
    expect(() => svc.workers.stopped(plain.id, 'x')).toThrow(new NotFoundError('Worker', plain.id));
  });

  it('builds agent names from a host slug', () => {
    expect(hostSlug('  My_Mac.local ')).toBe('my-mac.local');
    expect(hostSlug('###')).toBe('host');
    expect(workerAgentName('ci', 3)).toBe('worker-ci-3');
  });
});

describe('workers service: runs', () => {
  it('startRun opens a run in phase claim, records worker.phase and lists it as the current run', () => {
    const { agentId, projectId, task } = setup();
    const run = svc.workers.startRun(agentId, { taskId: task.id, branch: 'awm/x', worktree: '/r/.claude/worktrees/x' });
    expect(run).toMatchObject({
      agentId,
      projectId,
      taskId: task.id,
      attempt: 1,
      phase: 'claim',
      branch: 'awm/x',
      worktree: '/r/.claude/worktrees/x',
      outcome: null,
      escalated: false,
      finishedAt: null,
    });
    expect(workerActivity(projectId).at(-1)).toEqual({
      type: 'worker.phase',
      taskId: task.id,
      agentId,
      payload: { runId: run.id, phase: 'claim', from: null, attempt: 1 },
    });
    expect(eventTypes()).toEqual(expect.arrayContaining([`worker.changed:${task.id}`, `task.changed:${task.id}`]));
    expect(svc.workers.list()[0]!.currentRun).toMatchObject({ id: run.id, taskTitle: 'Fix login' });
    expect(svc.workers.runsOf(task.id).map((r) => r.id)).toEqual([run.id]);
  });

  it('allows one open run per agent and only on a task assigned to it', () => {
    const { agentId, projectId, task } = setup();
    const other = svc.tasks.create({ projectId, title: 'Other' });
    expect(() => svc.workers.startRun(agentId, { taskId: other.id })).toThrow(/not assigned to worker/);
    expect(() => svc.workers.startRun(agentId, { taskId: 'nope' })).toThrow(new NotFoundError('Task', 'nope'));
    expect(() => svc.workers.startRun('nope', { taskId: task.id })).toThrow(new NotFoundError('Worker', 'nope'));
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    svc.tasks.update(other.id, { assignedAgentId: agentId });
    expect(() => svc.workers.startRun(agentId, { taskId: other.id })).toThrow(
      new ConflictError(`Worker ${agentId} already has an open run: ${run.id}`),
    );
    svc.workers.updateRun(run.id, { outcome: 'in_review' }, agentId);
    expect(svc.workers.startRun(agentId, { taskId: other.id }).attempt).toBe(1);
  });

  it('counts failed / timeout / abandoned attempts, never interrupted / stopped / usage_limit / in_review', () => {
    const { agentId, task } = setup();
    runOnce(agentId, task.id, 'failed');
    runOnce(agentId, task.id, 'interrupted');
    runOnce(agentId, task.id, 'stopped');
    runOnce(agentId, task.id, 'usage_limit');
    runOnce(agentId, task.id, 'timeout');
    runOnce(agentId, task.id, 'in_review');
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    expect(run.attempt).toBe(3);
    expect(svc.workers.runsOf(task.id).map((r) => r.attempt)).toEqual([3, 3, 2, 2, 2, 2, 1]);
  });

  it('starts counting fresh after an escalated run', () => {
    const { agentId, task } = setup();
    runOnce(agentId, task.id, 'failed');
    runOnce(agentId, task.id, 'failed');
    const last = runOnce(agentId, task.id, 'failed', true);
    expect(last.attempt).toBe(3);
    expect(svc.workers.getRun(last.id)!.escalated).toBe(true);
    expect(svc.workers.startRun(agentId, { taskId: task.id }).attempt).toBe(1);
  });

  it('starts counting fresh after the task was sent back from review (task.returned)', () => {
    const { agentId, projectId, task } = setup();
    expect(svc.workers.register({ ...base }).reviewRequired).toBe(false);
    svc.projects.update(projectId, { reviewRequired: true });
    expect(svc.workers.register({ ...base }).reviewRequired).toBe(true);
    runOnce(agentId, task.id, 'failed');
    runOnce(agentId, task.id, 'timeout');
    expect(svc.workers.startRun(agentId, { taskId: task.id }).attempt).toBe(3);
    svc.workers.updateRun(svc.workers.runsOf(task.id)[0]!.id, { outcome: 'stopped' }, agentId);
    svc.tasks.update(task.id, { status: 'in_review' }, { agentId });
    tick();
    svc.tasks.returnFromReview(task.id, { comment: 'Add tests' });
    tick();
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    expect(run.attempt).toBe(1);
  });

  it('updateRun: a phase change records worker.phase with from; other fields record nothing; an outcome finishes the run', () => {
    const { agentId, projectId, task } = setup();
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    tick();
    events.length = 0;
    const agentPhase = svc.workers.updateRun(run.id, { phase: 'agent', sessionId: 'sess-1' }, agentId);
    expect(agentPhase).toMatchObject({ phase: 'agent', sessionId: 'sess-1', phaseAt: new Date(clock).toISOString() });
    expect(eventTypes()).toEqual(expect.arrayContaining([`worker.changed:${task.id}`, `task.changed:${task.id}`]));
    tick();
    // Same phase: no activity row.
    svc.workers.updateRun(run.id, { phase: 'agent', branch: 'awm/fix' }, agentId);
    tick();
    const done = svc.workers.updateRun(
      run.id,
      { phase: 'pr', prUrl: 'https://github.com/o/r/pull/1', outcome: 'in_review' },
      agentId,
    );
    expect(done).toMatchObject({ outcome: 'in_review', finishedAt: new Date(clock).toISOString(), branch: 'awm/fix' });
    expect(
      workerActivity(projectId)
        .filter((a) => a.taskId === task.id)
        .map((a) => [a.type, a.payload]),
    ).toEqual([
      ['worker.phase', { runId: run.id, phase: 'claim', from: null, attempt: 1 }],
      ['worker.phase', { runId: run.id, phase: 'agent', from: 'claim', attempt: 1 }],
      ['worker.phase', { runId: run.id, phase: 'pr', from: 'agent', attempt: 1 }],
      [
        'worker.run_finished',
        {
          runId: run.id,
          outcome: 'in_review',
          attempt: 1,
          error: null,
          exitCode: null,
          prUrl: 'https://github.com/o/r/pull/1',
          escalated: false,
        },
      ],
    ]);
    expect(svc.workers.list()[0]!.currentRun).toBeNull();
  });

  it('a finished run is immutable; only the run agent may update; unknown run is a NotFoundError', () => {
    const { agentId, projectId, task } = setup();
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    const bob = svc.agents.register({ name: 'bob', project: projectId }).agent;
    expect(() => svc.workers.updateRun(run.id, { phase: 'agent' }, bob.id)).toThrow(ConflictError);
    expect(() => svc.workers.updateRun(run.id, { phase: 'agent' }, undefined)).toThrow(ConflictError);
    expect(() => svc.workers.updateRun('nope', { phase: 'agent' }, agentId)).toThrow(
      new NotFoundError('Worker run', 'nope'),
    );
    svc.workers.updateRun(run.id, { outcome: 'failed', error: 'tests failed' }, agentId);
    expect(() => svc.workers.updateRun(run.id, { escalated: true }, agentId)).toThrow(
      `Worker run ${run.id} is finished (failed)`,
    );
    expect(() => svc.workers.updateRun(run.id, { outcome: 'in_review' }, agentId)).toThrow(ConflictError);
    expect(svc.workers.getRun(run.id)).toMatchObject({ outcome: 'failed', error: 'tests failed', escalated: false });
  });

  it('throttles lastOutputAt-only updates: stored every time, at most one worker.changed per 60 s, no activity', () => {
    const { agentId, projectId, task } = setup();
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    const activityBefore = workerActivity(projectId).length;
    const workerEvents = () => events.filter((e) => e.type === 'worker.changed' || e.type === 'task.changed');
    events.length = 0;
    tick(5_000);
    svc.workers.updateRun(run.id, { lastOutputAt: new Date(clock).toISOString() }, agentId);
    expect(workerEvents()).toEqual([]);
    tick(WORKER_OUTPUT_EVENT_THROTTLE_MS);
    const at = new Date(clock).toISOString();
    expect(svc.workers.updateRun(run.id, { lastOutputAt: at }, agentId).lastOutputAt).toBe(at);
    expect(workerEvents()).toEqual([{ type: 'worker.changed', projectId, taskId: task.id }]);
    tick(10_000);
    const later = new Date(clock).toISOString();
    svc.workers.updateRun(run.id, { lastOutputAt: later }, agentId);
    expect(workerEvents()).toHaveLength(1);
    expect(svc.workers.getRun(run.id)!.lastOutputAt).toBe(later);
    expect(workerActivity(projectId)).toHaveLength(activityBefore);
    // Any other field is not throttled.
    svc.workers.updateRun(run.id, { lastOutputAt: later, sessionId: 's' }, agentId);
    expect(workerEvents()).toHaveLength(3);
  });

  it('runsOf lists newest first and 404s an unknown or deleted task', () => {
    const { agentId, task } = setup();
    const a = runOnce(agentId, task.id, 'failed');
    const b = runOnce(agentId, task.id, 'interrupted');
    expect(svc.workers.runsOf(task.id).map((r) => r.id)).toEqual([b.id, a.id]);
    expect(() => svc.workers.runsOf('nope')).toThrow(NotFoundError);
    svc.tasks.delete(task.id);
    expect(() => svc.workers.runsOf(task.id)).toThrow(NotFoundError);
  });
});

describe('workers service: exit code, task key and recent runs', () => {
  it('stores exitCode with the outcome, records it in worker.run_finished and 409s it without an outcome', () => {
    const { agentId, projectId, task } = setup();
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    tick();
    expect(() => svc.workers.updateRun(run.id, { exitCode: 1 }, agentId)).toThrow(ConflictError);
    expect(svc.workers.getRun(run.id)?.exitCode).toBeNull();
    const fin = svc.workers.updateRun(run.id, { outcome: 'failed', exitCode: 3 }, agentId);
    expect(fin.exitCode).toBe(3);
    const finished = workerActivity(projectId).find((a) => a.type === 'worker.run_finished');
    expect(finished?.payload).toMatchObject({ outcome: 'failed', exitCode: 3 });
    // Without an exit code the column stays NULL.
    const second = runOnce(agentId, task.id, 'interrupted');
    expect(svc.workers.getRun(second.id)?.exitCode).toBeNull();
    expect(svc.workers.runsOf(task.id).map((r) => r.exitCode)).toEqual([null, 3]);
  });

  it('list adds taskKey to the current run and recentRuns (finished, newest first, capped); taskKey is null without a project key', () => {
    const { agentId, projectId, task } = setup();
    for (let i = 0; i < 7; i++) {
      const run = svc.workers.startRun(agentId, { taskId: task.id });
      tick();
      svc.workers.updateRun(run.id, { outcome: 'interrupted', exitCode: i }, agentId);
      tick();
    }
    const open = svc.workers.startRun(agentId, { taskId: task.id });
    const [w] = svc.workers.list();
    expect(w!.currentRun).toMatchObject({ id: open.id, taskTitle: 'Fix login' });
    expect(w!.currentRun!.taskKey).toMatch(/^[A-Z0-9]+-\d+$/);
    expect(w!.recentRuns).toHaveLength(5);
    expect(w!.recentRuns.map((r) => r.exitCode)).toEqual([6, 5, 4, 3, 2]);
    expect(w!.recentRuns.every((r) => r.outcome !== null && r.taskTitle === 'Fix login')).toBe(true);

    sqlite.prepare('UPDATE projects SET key = NULL WHERE id = ?').run(projectId);
    const [after] = svc.workers.list();
    expect(after!.currentRun!.taskKey).toBeNull();
    expect(after!.recentRuns[0]!.taskKey).toBeNull();
  });

  it('the recentRuns query reads idx_worker_runs_finished (no scan of worker_runs, no temp sort)', () => {
    const { agentId, task } = setup();
    runOnce(agentId, task.id, 'interrupted');
    const prepare = vi.spyOn(sqlite, 'prepare');
    svc.workers.list();
    const recent = prepare.mock.calls
      .map(([q]) => String(q))
      .find((q) => /"outcome" is not null/i.test(q) && /\blimit\b/i.test(q));
    prepare.mockRestore();
    expect(recent).toBeDefined();
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${recent}`).all(agentId, 5) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join('\n');
    expect(plan).toMatch(/SEARCH (worker_runs|"worker_runs") USING INDEX idx_worker_runs_finished \(agent_id=\?\)/);
    expect(plan).not.toMatch(/SCAN (worker_runs|"worker_runs")/);
    expect(plan).not.toContain('TEMP B-TREE');
  });
});

describe('workers service: lease (stale sweep)', () => {
  it('the stale sweep abandons the open run in the same transaction; the next run counts it', () => {
    const { agentId, projectId, task } = setup();
    const other = setup({ slot: 2 });
    const run = svc.workers.startRun(agentId, { taskId: task.id });
    const otherRun = svc.workers.startRun(other.agentId, { taskId: other.task.id });
    tick(20 * 60_000);
    svc.agents.touch(other.agentId);
    events.length = 0;
    const swept = svc.agents.sweepStale(15 * 60_000);
    expect(swept.agentIds).toEqual([agentId]);
    const abandoned = svc.workers.getRun(run.id)!;
    expect(abandoned).toMatchObject({
      outcome: 'abandoned',
      error: ABANDONED_ERROR,
      finishedAt: svc.agents.mustGet(agentId).staleAt,
    });
    expect(svc.workers.getRun(otherRun.id)!.outcome).toBeNull();
    expect(workerActivity(projectId).at(-1)).toEqual({
      type: 'worker.run_finished',
      taskId: task.id,
      agentId,
      payload: {
        runId: run.id,
        outcome: 'abandoned',
        attempt: 1,
        error: ABANDONED_ERROR,
        exitCode: null,
        prUrl: null,
        escalated: false,
      },
    });
    expect(eventTypes()).toEqual(
      expect.arrayContaining([`worker.changed:${task.id}`, `task.changed:${task.id}`, 'agent.changed:']),
    );
    // The task is orphaned and claimable again; the worker resumes and the abandoned run counts.
    expect(svc.tasks.mustGet(task.id).orphaned).toBe(true);
    svc.agents.touch(agentId);
    expect(svc.workers.startRun(agentId, { taskId: task.id }).attempt).toBe(2);
    // A second sweep finds nothing new.
    expect(svc.workers.abandonRunsOf(other.agentId)).toEqual([otherRun.id]);
    expect(svc.workers.abandonRunsOf(other.agentId)).toEqual([]);
  });

  it('a failing hook rolls the whole sweep back', () => {
    const { agentId } = setup();
    svc.workers.startRun(agentId, { taskId: svc.tasks.list(svc.workers.list()[0]!.projectId)[0]!.id });
    svc.agents.onStale(() => {
      throw new Error('boom');
    });
    tick(20 * 60_000);
    expect(() => svc.agents.sweepStale(15 * 60_000)).toThrow('boom');
    expect(svc.agents.mustGet(agentId).staleAt).toBeNull();
    expect(svc.workers.list()[0]!.currentRun).not.toBeNull();
  });
});
