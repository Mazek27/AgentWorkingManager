import {
  METRICS_EFFORT_STEPS_MAX,
  METRICS_THROUGHPUT_WEEKS_DEFAULT,
  METRICS_UI_AGENT_NAME,
  ProjectMetricsSchema,
  resolveMetricsWindow,
  SESSION_GAP_MS,
  type ServerEvent,
  type Status,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { computeEffort, computeMetrics, type MetricsInput, type MetricsRow, median } from './metrics.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const at = (min: number) => iso(T0 + min * MIN);

const A = { agentId: 'a1', agentName: 'alice' };
const B = { agentId: 'b1', agentName: 'bob' };
const UI = { agentId: null, agentName: null };
type Who = typeof A | typeof UI;

function row(min: number, type: MetricsRow['type'], who: Who, extra: Partial<MetricsRow> = {}): MetricsRow {
  return { type, taskId: null, subtaskId: null, payload: {}, createdAt: at(min), ...who, ...extra };
}
const created = (min: number, taskId: string, who: Who = A, status?: Status) =>
  row(min, 'task.created', who, { taskId, payload: { title: taskId, subtaskCount: 0, ...(status ? { status } : {}) } });
const moved = (min: number, taskId: string, from: Status, to: Status, who: Who = A) =>
  row(min, 'task.status_changed', who, { taskId, payload: { from, to } });
const subCreated = (min: number, taskId: string, subtaskId: string, who: Who = A, status?: Status) =>
  row(min, 'subtask.created', who, { taskId, subtaskId, payload: { title: subtaskId, ...(status ? { status } : {}) } });
const subMoved = (min: number, taskId: string, subtaskId: string, from: Status, to: Status, who: Who = A) =>
  row(min, 'subtask.status_changed', who, { taskId, subtaskId, payload: { from, to } });

const task = (id: string, status: Status, createdMin = 0, archivedAt: string | null = null) => ({
  id,
  title: id,
  status,
  createdAt: at(createdMin),
  archivedAt,
});

function input(over: Partial<MetricsInput>): MetricsInput {
  return {
    projectId: 'p1',
    rows: [],
    tasks: [],
    subtasks: [],
    agents: [],
    from: at(0),
    to: at(24 * 60),
    now: T0 + 24 * HOUR,
    ...over,
  };
}

describe('computeMetrics: time in status', () => {
  it('metrics: time in status sums through todo/in_progress/blocked/done', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 't1'),
          moved(10, 't1', 'todo', 'in_progress'),
          moved(40, 't1', 'in_progress', 'blocked'),
          moved(55, 't1', 'blocked', 'in_progress'),
          moved(70, 't1', 'in_progress', 'done'),
        ],
        tasks: [task('t1', 'done')],
        now: T0 + 100 * MIN,
        to: at(100),
      }),
    );
    expect(m.tasks).toHaveLength(1);
    expect(m.tasks[0]!.statusMs).toEqual({
      todo: 10 * MIN,
      in_progress: 45 * MIN,
      in_review: 0,
      blocked: 15 * MIN,
      done: 30 * MIN,
    });
    expect(m.totals.statusMs).toEqual(m.tasks[0]!.statusMs);
    ProjectMetricsSchema.parse(m);
  });

  it('metrics: open interval uses current status and runs to now', () => {
    // The in_progress -> blocked row is missing: the current status (blocked) wins for the open interval.
    const m = computeMetrics(
      input({
        rows: [created(0, 't1'), moved(10, 't1', 'todo', 'in_progress')],
        tasks: [task('t1', 'blocked')],
        now: T0 + 60 * MIN,
      }),
    );
    expect(m.tasks[0]!.statusMs).toEqual({ todo: 10 * MIN, in_progress: 0, in_review: 0, blocked: 50 * MIN, done: 0 });
    expect(m.tasks[0]!.status).toBe('blocked');
  });

  it('metrics: window clips intervals at from/to', () => {
    const m = computeMetrics(
      input({
        rows: [created(0, 't1'), moved(60, 't1', 'todo', 'in_progress'), moved(180, 't1', 'in_progress', 'done')],
        tasks: [task('t1', 'done')],
        from: at(30),
        to: at(120),
        now: T0 + 1000 * MIN,
      }),
    );
    expect(m.tasks[0]!.statusMs).toEqual({ todo: 30 * MIN, in_progress: 60 * MIN, in_review: 0, blocked: 0, done: 0 });
    // Completed after the window: no credit in it.
    expect(m.totals.tasksCompleted).toBe(0);
  });

  it('omits tasks with no time in the window, keeps those that changed in it', () => {
    const m = computeMetrics(
      input({
        rows: [created(0, 'old'), created(2000, 'later')],
        tasks: [task('old', 'todo'), task('later', 'todo', 2000)],
        from: at(0),
        to: at(60),
        now: T0 + 3000 * MIN,
      }),
    );
    expect(m.tasks.map((t) => t.id)).toEqual(['old']);
  });

  it('metrics: task created with non-todo status (payload.status) starts there', () => {
    const m = computeMetrics(
      input({
        rows: [created(0, 'withStatus', A, 'blocked'), created(0, 'legacy')],
        tasks: [task('withStatus', 'blocked'), task('legacy', 'blocked')],
        now: T0 + 60 * MIN,
        to: at(60),
      }),
    );
    const by = Object.fromEntries(m.tasks.map((t) => [t.id, t.statusMs]));
    expect(by.withStatus).toMatchObject({ blocked: 60 * MIN, todo: 0 });
    // Legacy row without payload.status: assumed todo, then healed by the current status on the open interval.
    expect(by.legacy).toMatchObject({ blocked: 60 * MIN, todo: 0 });
    const legacyHealed = computeMetrics(
      input({
        rows: [created(0, 'legacy'), moved(20, 'legacy', 'blocked', 'in_progress')],
        tasks: [task('legacy', 'in_progress')],
        now: T0 + 60 * MIN,
        to: at(60),
      }),
    );
    expect(legacyHealed.tasks[0]!.statusMs).toMatchObject({ todo: 20 * MIN, in_progress: 40 * MIN });
  });

  it('treats claim / release rows as transitions (duplicates with status_changed are harmless)', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 't1'),
          row(10, 'task.claimed', A, { taskId: 't1', payload: { previousAgentId: null, stale: false } }),
          moved(10, 't1', 'todo', 'in_progress'),
          row(30, 'task.released', A, { taskId: 't1', payload: { statusFrom: 'in_progress', statusTo: 'todo' } }),
        ],
        tasks: [task('t1', 'todo')],
        now: T0 + 60 * MIN,
        to: at(60),
      }),
    );
    expect(m.tasks[0]!.statusMs).toEqual({ todo: 40 * MIN, in_progress: 20 * MIN, in_review: 0, blocked: 0, done: 0 });
  });

  it('starts pre-activity tasks at tasks.createdAt', () => {
    const m = computeMetrics(
      input({ rows: [], tasks: [task('t1', 'in_progress', 30)], now: T0 + 90 * MIN, to: at(90) }),
    );
    expect(m.tasks[0]!.statusMs).toMatchObject({ in_progress: 60 * MIN, todo: 0 });
  });

  it('metrics: task delete closes task and cascaded subtasks', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 't1'),
          subCreated(0, 't1', 's1'),
          moved(10, 't1', 'todo', 'in_progress'),
          subMoved(10, 't1', 's1', 'todo', 'in_progress'),
          row(40, 'task.deleted', UI, { taskId: 't1', payload: { title: 't1' } }),
        ],
        tasks: [],
        subtasks: [],
        now: T0 + 100 * MIN,
        to: at(100),
        includeSubtasks: true,
      }),
    );
    expect(m.tasks[0]).toMatchObject({ id: 't1', deleted: true, status: 'in_progress' });
    expect(m.tasks[0]!.statusMs).toEqual({ todo: 10 * MIN, in_progress: 30 * MIN, in_review: 0, blocked: 0, done: 0 });
    expect(m.tasks[0]!.subtasks).toEqual([
      {
        id: 's1',
        title: 's1',
        status: 'in_progress',
        deleted: true,
        statusMs: { todo: 10 * MIN, in_progress: 30 * MIN, in_review: 0, blocked: 0, done: 0 },
      },
    ]);
  });

  it('metrics: subtask detail only with includeSubtasks', () => {
    const base = input({
      rows: [created(0, 't1'), subCreated(0, 't1', 's2', A, 'done'), subCreated(0, 't1', 's1')],
      tasks: [task('t1', 'todo')],
      subtasks: [
        { id: 's1', taskId: 't1', title: 's1', status: 'todo', position: 1, createdAt: at(0) },
        { id: 's2', taskId: 't1', title: 's2', status: 'done', position: 2, createdAt: at(0) },
      ],
      to: at(60),
      now: T0 + 60 * MIN,
    });
    expect(computeMetrics(base).tasks[0]).not.toHaveProperty('subtasks');
    const subs = computeMetrics({ ...base, includeSubtasks: true }).tasks[0]!.subtasks!;
    expect(subs.map((s) => [s.id, s.status])).toEqual([
      ['s1', 'todo'],
      ['s2', 'done'],
    ]);
    expect(subs[1]!.statusMs.done).toBe(60 * MIN);
  });

  it('excludes archived tasks from the list unless includeArchived, totals keep them', () => {
    const base = input({
      rows: [created(0, 'live'), created(0, 'arch', A, 'done')],
      tasks: [task('live', 'todo'), task('arch', 'done', 0, at(30))],
      to: at(60),
      now: T0 + 60 * MIN,
    });
    const m = computeMetrics(base);
    expect(m.tasks.map((t) => t.id)).toEqual(['live']);
    expect(m.totals.statusMs).toMatchObject({ todo: 60 * MIN, done: 60 * MIN });
    expect(m.totals.taskCount).toBe(2);
    const all = computeMetrics({ ...base, includeArchived: true });
    expect(all.tasks.find((t) => t.id === 'arch')).toMatchObject({ archived: true });
  });

  it('caps tasks[] at 200, most recent activity first', () => {
    const rows: MetricsRow[] = [];
    const tasks = [];
    for (let i = 0; i < 205; i++) {
      rows.push(created(i, `t${String(i).padStart(3, '0')}`));
      tasks.push(task(`t${String(i).padStart(3, '0')}`, 'todo', i));
    }
    const m = computeMetrics(input({ rows, tasks, to: at(300), now: T0 + 300 * MIN }));
    expect(m.tasks).toHaveLength(200);
    expect(m.tasks[0]!.id).toBe('t204');
    expect(m.totals.taskCount).toBe(205);
  });
});

describe('computeMetrics: agents', () => {
  it('metrics: sessions split on SESSION_GAP_MS and on re-register', () => {
    const gap = SESSION_GAP_MS / MIN;
    const m = computeMetrics(
      input({
        rows: [
          row(0, 'agent.registered', A),
          row(10, 'note.added', A, { taskId: 't1' }),
          row(20, 'note.added', A, { taskId: 't1' }), // session 1: 0..20
          row(20 + gap + 1, 'note.added', A, { taskId: 't1' }),
          row(20 + gap + 6, 'note.added', A, { taskId: 't1' }), // session 2: 5 min
          row(20 + gap + 10, 'agent.registered', A),
          row(20 + gap + 12, 'note.added', A, { taskId: 't1' }), // session 3: 2 min
        ],
        agents: [{ id: 'a1', name: 'alice', lastSeenAt: at(20 + gap + 12) }],
      }),
    );
    expect(m.agents).toEqual([
      {
        agentId: 'a1',
        name: 'alice',
        sessions: 3,
        totalSessionMs: 27 * MIN,
        longestSessionMs: 20 * MIN,
        tasksCompleted: 0,
        subtasksCompleted: 0,
        lastActiveAt: at(20 + gap + 12),
      },
    ]);
  });

  it('metrics: latest session extended by agent.lastSeenAt', () => {
    const rows = [row(0, 'agent.registered', A), row(10, 'note.added', A)];
    const within = computeMetrics(
      input({ rows, agents: [{ id: 'a1', name: 'alice', lastSeenAt: at(10 + SESSION_GAP_MS / MIN) }] }),
    );
    expect(within.agents[0]!.totalSessionMs).toBe(10 * MIN + SESSION_GAP_MS);
    const beyond = computeMetrics(
      input({ rows, agents: [{ id: 'a1', name: 'alice', lastSeenAt: at(11 + SESSION_GAP_MS / MIN) }] }),
    );
    expect(beyond.agents[0]!.totalSessionMs).toBe(10 * MIN);
    expect(beyond.agents[0]!.lastActiveAt).toBe(at(11 + SESSION_GAP_MS / MIN));
  });

  it('agent.stale ends the session at the payload lastSeenAt; sweep rows are not activity', () => {
    const m = computeMetrics(
      input({
        rows: [
          row(0, 'agent.registered', A),
          row(5, 'note.added', A),
          row(25, 'agent.stale', A, { payload: { name: 'alice', lastSeenAt: at(8), orphanedTaskCount: 1 } }),
          row(25, 'task.orphaned', A, { taskId: 't1', payload: {} }),
          row(40, 'agent.resumed', A, { payload: {} }),
          row(45, 'note.added', A),
        ],
        agents: [{ id: 'a1', name: 'alice', lastSeenAt: at(45) }],
      }),
    );
    expect(m.agents[0]).toMatchObject({ sessions: 2, totalSessionMs: 8 * MIN + 5 * MIN, longestSessionMs: 8 * MIN });
  });

  it('metrics: completion counts only latest done transition of currently-done tasks', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 'redone'),
          moved(10, 'redone', 'todo', 'in_progress', A),
          moved(20, 'redone', 'in_progress', 'done', A),
          moved(30, 'redone', 'done', 'in_progress', B),
          moved(40, 'redone', 'in_progress', 'done', B),
          created(0, 'reopened'),
          moved(10, 'reopened', 'todo', 'done', A),
          moved(20, 'reopened', 'done', 'todo', A),
          created(0, 'sub-parent'),
          subCreated(0, 'sub-parent', 's1'),
          subMoved(15, 'sub-parent', 's1', 'todo', 'done', B),
        ],
        tasks: [task('redone', 'done'), task('reopened', 'todo'), task('sub-parent', 'in_progress')],
        subtasks: [{ id: 's1', taskId: 'sub-parent', title: 's1', status: 'done', position: 1, createdAt: at(0) }],
      }),
    );
    expect(m.totals).toMatchObject({ tasksCompleted: 1, subtasksCompleted: 1 });
    const by = Object.fromEntries(m.agents.map((a) => [a.name, a]));
    expect(by.bob).toMatchObject({ tasksCompleted: 1, subtasksCompleted: 1 });
    expect(by.alice).toMatchObject({ tasksCompleted: 0, subtasksCompleted: 0 });
  });

  it('review gate: an approved task is credited to the agent who moved it to in_review (the latest submission)', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 'gated'),
          moved(10, 'gated', 'todo', 'in_review', A),
          moved(20, 'gated', 'in_review', 'in_progress', UI), // sent back
          moved(30, 'gated', 'in_progress', 'in_review', B),
          moved(40, 'gated', 'in_review', 'done', UI), // the human approves
          created(0, 'direct'),
          moved(10, 'direct', 'todo', 'in_review', A),
          moved(20, 'direct', 'in_review', 'todo', UI),
          moved(30, 'direct', 'todo', 'done', UI), // done without passing review: the human's
        ],
        tasks: [task('gated', 'done'), task('direct', 'done')],
      }),
    );
    expect(m.totals.tasksCompleted).toBe(2);
    const by = Object.fromEntries(m.agents.map((a) => [a.name, a]));
    expect(by.bob).toMatchObject({ tasksCompleted: 1 });
    expect(by.alice).toMatchObject({ tasksCompleted: 0 });
    expect(by[METRICS_UI_AGENT_NAME]).toMatchObject({ tasksCompleted: 1 });
  });

  it('counts completions of deleted tasks for the agent', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 't1'),
          moved(10, 't1', 'todo', 'done', A),
          row(20, 'task.deleted', UI, { taskId: 't1', payload: { title: 't1' } }),
        ],
      }),
    );
    expect(m.agents.find((a) => a.agentId === 'a1')).toMatchObject({ tasksCompleted: 1 });
    expect(m.tasks[0]).toMatchObject({ deleted: true, status: 'done' });
  });

  it('metrics: UI actor grouped as null agent', () => {
    const m = computeMetrics(
      input({ rows: [created(0, 't1', UI), moved(5, 't1', 'todo', 'done', UI)], tasks: [task('t1', 'done')] }),
    );
    expect(m.agents).toEqual([
      expect.objectContaining({
        agentId: null,
        name: METRICS_UI_AGENT_NAME,
        sessions: 1,
        totalSessionMs: 5 * MIN,
        tasksCompleted: 1,
      }),
    ]);
  });

  it('ignores auto-archive sweep rows for the UI pseudo agent', () => {
    const m = computeMetrics(input({ rows: [row(5, 'task.archived', UI, { taskId: 't1', payload: { auto: true } })] }));
    expect(m.agents).toEqual([]);
  });
});

describe('computeMetrics: throughput and byAgent', () => {
  const D = 24 * 60; // minutes per day; T0 is Thursday 2026-01-01, the next ISO week starts Monday 2026-01-05 (4 * D)

  it('buckets created / completed per UTC ISO week, independent of the window; deleted excluded, archived included', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 't1'),
          moved(5 * D, 't1', 'todo', 'done', A),
          // Reopened, then done again: counted once, at the latest done, credited to its last finisher.
          created(0, 't2'),
          moved(1 * D, 't2', 'todo', 'done', A),
          moved(2 * D, 't2', 'done', 'todo', A),
          moved(5 * D + 60, 't2', 'todo', 'done', B),
          created(4 * D, 't3'),
          // Deleted: neither created nor completed.
          created(1 * D, 't4'),
          moved(1 * D + 10, 't4', 'todo', 'done', A),
          row(3 * D, 'task.deleted', UI, { taskId: 't4', payload: { title: 't4' } }),
          // Archived: still counted.
          created(1 * D, 't5', UI),
          moved(2 * D, 't5', 'todo', 'done', UI),
        ],
        tasks: [
          task('t1', 'done'),
          task('t2', 'done'),
          { ...task('t3', 'todo', 4 * D), assignedAgentId: 'a1' },
          task('t5', 'done', 1 * D, at(3 * D)),
          { ...task('t6', 'in_progress', -30 * D), assignedAgentId: 'b1' }, // created before the span
          { ...task('t7', 'todo', 0, at(1 * D)), assignedAgentId: 'a1' }, // archived: not open
          task('t8', 'blocked'), // unassigned: no row
        ],
        agents: [{ id: 'a1', name: 'Alice', lastSeenAt: at(0) }],
        // A window that contains none of it: throughput ignores from/to.
        from: at(-60 * D),
        to: at(-59 * D),
        now: T0 + 6 * D * MIN,
        weeks: 2,
      }),
    );
    ProjectMetricsSchema.parse(m);
    expect(m.totals.tasksCompleted).toBe(0);
    expect(m.throughput).toEqual({
      weeks: 2,
      buckets: [
        { weekStart: '2025-12-29', created: 5, completed: 1, partial: false },
        { weekStart: '2026-01-05', created: 1, completed: 2, partial: true },
      ],
    });
    expect(m.byAgent).toEqual([
      { agentId: 'a1', name: 'Alice', open: 1, done: 1 },
      { agentId: 'b1', name: 'bob', open: 1, done: 1 },
      { agentId: null, name: METRICS_UI_AGENT_NAME, open: 0, done: 1 },
    ]);
  });

  it('byAgent: done only inside the span, review-gate credit, sorted by done then open then name', () => {
    const m = computeMetrics(
      input({
        rows: [
          created(0, 'old'),
          moved(1 * D, 'old', 'todo', 'done', UI), // before the 1-week span
          created(0, 'gated'),
          moved(4 * D, 'gated', 'todo', 'in_review', B),
          moved(5 * D, 'gated', 'in_review', 'done', UI), // approval credits bob
        ],
        tasks: [
          task('old', 'done'),
          task('gated', 'done'),
          { ...task('a', 'todo'), assignedAgentId: 'a1' },
          { ...task('b', 'todo'), assignedAgentId: 'a1' },
          { ...task('c', 'todo'), assignedAgentId: 'z1' },
        ],
        agents: [
          { id: 'a1', name: 'alice', lastSeenAt: at(0) },
          { id: 'z1', name: 'zed', lastSeenAt: at(0) },
        ],
        now: T0 + 6 * D * MIN,
        to: at(6 * D),
        weeks: 1,
      }),
    );
    expect(m.throughput.buckets).toEqual([{ weekStart: '2026-01-05', created: 0, completed: 1, partial: true }]);
    expect(m.byAgent).toEqual([
      { agentId: 'b1', name: 'bob', open: 0, done: 1 },
      { agentId: 'a1', name: 'alice', open: 2, done: 0 },
      { agentId: 'z1', name: 'zed', open: 1, done: 0 },
    ]);
  });

  it('defaults to METRICS_THROUGHPUT_WEEKS_DEFAULT zero-filled buckets', () => {
    const m = computeMetrics(input({}));
    expect(m.throughput.weeks).toBe(METRICS_THROUGHPUT_WEEKS_DEFAULT);
    expect(m.throughput.buckets).toHaveLength(METRICS_THROUGHPUT_WEEKS_DEFAULT);
    expect(m.throughput.buckets.every((b) => b.created === 0 && b.completed === 0)).toBe(true);
    expect(m.byAgent).toEqual([]);
  });
});

describe('computeMetrics: cycle time', () => {
  it('metrics: median cycle time', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(3); // (2 + 3) / 2 = 2.5 -> 3
    const rows: MetricsRow[] = [];
    [10, 20, 60].forEach((d, i) => {
      rows.push(
        created(0, `t${i}`),
        moved(10, `t${i}`, 'todo', 'in_progress'),
        moved(10 + d, `t${i}`, 'in_progress', 'done'),
      );
    });
    rows.push(created(0, 'direct'), moved(30, 'direct', 'todo', 'done')); // never in progress: no cycle
    const m = computeMetrics(
      input({ rows, tasks: [0, 1, 2].map((i) => task(`t${i}`, 'done')).concat(task('direct', 'done')) }),
    );
    expect(m.totals.cycleMs).toEqual({ count: 3, medianMs: 20 * MIN, avgMs: 30 * MIN });
    expect(m.totals.tasksCompleted).toBe(4);
    expect(computeMetrics(input({})).totals.cycleMs).toEqual({ count: 0, medianMs: null, avgMs: null });
  });
});

describe('resolveMetricsWindow', () => {
  const now = T0 + 100 * 24 * HOUR;
  it('defaults to the last 30 days and validates the range', () => {
    expect(resolveMetricsWindow({}, now)).toEqual({ from: iso(now - 30 * 24 * HOUR), to: iso(now) });
    expect(resolveMetricsWindow({ from: at(10), to: at(10) }, now)).toHaveProperty('error');
    expect(resolveMetricsWindow({ from: iso(now - 367 * 24 * HOUR) }, now)).toHaveProperty('error');
    expect(resolveMetricsWindow({ from: iso(now - 366 * 24 * HOUR) }, now)).not.toHaveProperty('error');
  });
});

describe('computeMetrics: lead time and wip', () => {
  it('leadMs = createdAt -> latest done of tasks completed in the window; wip = current non-archived in_progress', () => {
    const rows: MetricsRow[] = [
      created(0, 'a'),
      moved(10, 'a', 'todo', 'in_progress'),
      moved(50, 'a', 'in_progress', 'done'),
    ];
    rows.push(created(5, 'b'), moved(20, 'b', 'todo', 'done'));
    const tasks = [
      task('a', 'done', 0),
      task('b', 'done', 5),
      task('c', 'in_progress', 0),
      task('d', 'in_progress', 0, at(30)),
      task('e', 'todo', 0),
    ];
    const m = computeMetrics(input({ rows, tasks }));
    expect(m.totals.leadMs).toEqual({ count: 2, medianMs: 32.5 * MIN, avgMs: 32.5 * MIN });
    expect(m.totals.wip).toBe(1);
    expect(computeMetrics(input({})).totals.leadMs).toEqual({ count: 0, medianMs: null, avgMs: null });
    expect(computeMetrics(input({})).totals.wip).toBe(0);
  });
});

describe('computeEffort', () => {
  const sub = (id: string, title: string, effort: MetricsInput['subtasks'][number]['effort']) => ({
    id,
    taskId: 't1',
    title,
    status: 'done' as Status,
    position: 1,
    createdAt: at(0),
    effort,
  });
  const eff = (
    min: number,
    seconds: number,
    agentId: string | null,
    tokens: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; model?: string } = {},
  ) => ({
    seconds,
    measuredAt: at(min),
    agentId,
    ...tokens,
  });
  const agents = [{ id: 'a1', name: 'alice', lastSeenAt: at(0) }];

  it('groups steps by trimmed lower-cased title (latest original title), most total time first; agents by agentId', () => {
    const m = computeEffort(
      [
        sub('s1', 'Write tests', eff(10, 60, 'a1', { inputTokens: 100, outputTokens: 10 })),
        sub('s2', ' write TESTS ', eff(20, 120, 'a1')),
        sub('s3', 'Review', eff(30, 600, null, { inputTokens: 50 })),
        sub('s4', 'Ghost', eff(40, 5, 'gone')),
        sub('s5', 'Unmeasured', null),
      ],
      agents,
      T0,
      T0 + 24 * HOUR,
    );
    expect(m.steps).toEqual([
      {
        title: 'Review',
        count: 1,
        totalSeconds: 600,
        avgSeconds: 600,
        avgInputTokens: 50,
        avgOutputTokens: null,
        model: null,
      },
      // Token averages cover only the entries with tokens.
      {
        title: 'write TESTS',
        count: 2,
        totalSeconds: 180,
        avgSeconds: 90,
        avgInputTokens: 100,
        avgOutputTokens: 10,
        model: null,
      },
      {
        title: 'Ghost',
        count: 1,
        totalSeconds: 5,
        avgSeconds: 5,
        avgInputTokens: null,
        avgOutputTokens: null,
        model: null,
      },
    ]);
    expect(m.agents).toEqual([
      {
        agentId: null,
        name: METRICS_UI_AGENT_NAME,
        count: 1,
        totalSeconds: 600,
        avgSeconds: 600,
        avgInputTokens: 50,
        avgOutputTokens: null,
        costUsd: null,
      },
      {
        agentId: 'a1',
        name: 'alice',
        count: 2,
        totalSeconds: 180,
        avgSeconds: 90,
        avgInputTokens: 100,
        avgOutputTokens: 10,
        costUsd: null,
      },
      {
        agentId: 'gone',
        name: 'gone',
        count: 1,
        totalSeconds: 5,
        avgSeconds: 5,
        avgInputTokens: null,
        avgOutputTokens: null,
        costUsd: null,
      },
    ]);
  });

  it('step model: most used model of the group, ties go to the most recently measured, null without any', () => {
    const m = computeEffort(
      [
        sub('s1', 'Build', eff(10, 10, 'a1', { model: 'haiku' })),
        sub('s2', 'build', eff(11, 10, 'a1', { model: 'opus' })),
        sub('s3', 'BUILD', eff(12, 10, 'a1', { model: 'opus' })),
        sub('s4', 'Tie', eff(10, 10, 'a1', { model: 'haiku' })),
        sub('s5', 'tie', eff(20, 10, 'a1', { model: 'opus' })),
        sub('s6', 'Plain', eff(10, 10, 'a1')),
      ],
      agents,
      T0,
      T0 + HOUR,
    );
    const model = (t: string) => m.steps.find((x) => x.title.toLowerCase() === t)?.model;
    expect(model('build')).toBe('opus');
    expect(model('tie')).toBe('opus');
    expect(model('plain')).toBeNull();
  });

  it('groups models (token sums, most output first, unknown last)', () => {
    const m = computeEffort(
      [
        sub(
          's1',
          'a',
          eff(10, 60, 'a1', { inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, model: 'claude-haiku-4-5' }),
        ),
        sub('s2', 'b', eff(11, 120, 'a1', { inputTokens: 200, outputTokens: 500, model: 'claude-opus-4-1' })),
        sub(
          's3',
          'c',
          eff(12, 30, 'a1', { inputTokens: 50, outputTokens: 5, cacheReadTokens: 10, model: 'claude-haiku-4-5' }),
        ),
        sub('s4', 'd', eff(13, 40, 'a1', { model: 'claude-haiku-4-5' })),
        sub('s5', 'e', eff(14, 90, 'a1', { inputTokens: 1, outputTokens: 9999 })),
      ],
      agents,
      T0,
      T0 + HOUR,
    );
    expect(m.models).toEqual([
      {
        model: 'claude-opus-4-1',
        count: 1,
        totalSeconds: 120,
        avgSeconds: 120,
        withTokens: 1,
        inputTokens: 200,
        outputTokens: 500,
        cacheReadTokens: 0,
        costUsd: 0.0405,
      },
      // Entries without tokens count for time only.
      {
        model: 'claude-haiku-4-5',
        count: 3,
        totalSeconds: 130,
        avgSeconds: 43,
        withTokens: 2,
        inputTokens: 150,
        outputTokens: 15,
        cacheReadTokens: 1010,
        costUsd: 0.0003,
      },
      {
        model: null,
        count: 1,
        totalSeconds: 90,
        avgSeconds: 90,
        withTokens: 1,
        inputTokens: 1,
        outputTokens: 9999,
        cacheReadTokens: 0,
        costUsd: null,
      },
    ]);
  });

  it('counts only effort measured inside the window; caps the steps', () => {
    const inside = computeEffort(
      [sub('s1', 'a', eff(10, 1, 'a1')), sub('s2', 'b', eff(120, 1, 'a1'))],
      agents,
      T0,
      T0 + 60 * MIN,
    );
    expect(inside.steps.map((s) => s.title)).toEqual(['a']);
    expect(inside.agents).toHaveLength(1);
    const many = Array.from({ length: METRICS_EFFORT_STEPS_MAX + 5 }, (_, i) =>
      sub(`s${i}`, `step ${i}`, eff(1, i + 1, 'a1')),
    );
    const capped = computeEffort(many, agents, T0, T0 + HOUR);
    expect(capped.steps).toHaveLength(METRICS_EFFORT_STEPS_MAX);
    expect(capped.steps[0]!.totalSeconds).toBe(METRICS_EFFORT_STEPS_MAX + 5);
  });

  it('computeMetrics without effort gives empty lists', () => {
    const e = computeMetrics(input({})).effort;
    expect(e).toMatchObject({ steps: [], agents: [], models: [] });
    expect(e.cost).toMatchObject({ totalUsd: 0, pricedEntries: 0, unpricedEntries: 0, tasks: [], source: 'default' });
  });

  describe('cost', () => {
    const csub = (id: string, taskId: string, effort: MetricsInput['subtasks'][number]['effort']) => ({
      id,
      taskId,
      title: id,
      status: 'done' as Status,
      position: 1,
      createdAt: iso(T0),
      effort,
    });
    const ceff = (
      agentId: string | null,
      tokens: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; model?: string },
    ) => ({
      seconds: 10,
      measuredAt: iso(T0 + MIN),
      agentId,
      ...tokens,
    });
    const agents = [{ id: 'a1', name: 'alice', lastSeenAt: iso(T0) }];
    const tasks = [
      {
        id: 't1',
        title: 'One',
        taskKey: 'AWM-1',
        status: 'done' as Status,
        createdAt: iso(T0),
        archivedAt: null,
        budgetUsd: 5,
      },
      { id: 't2', title: 'Two', taskKey: null, status: 'done' as Status, createdAt: iso(T0), archivedAt: null },
    ];
    // sonnet-5: 2 / 10 / 0.2 per 1M; haiku-4-5: 1 / 5 / 0.1 per 1M
    const subs = [
      csub(
        's1',
        't1',
        ceff('a1', {
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 1_000_000,
          model: 'claude-sonnet-5',
        }),
      ), // 2 + 1 + 0.2 = 3.2
      csub('s2', 't2', ceff(null, { inputTokens: 1_000_000, model: 'claude-haiku-4-5[1m]' })), // 1
      csub('s3', 't2', ceff('a1', { inputTokens: 500, model: 'mystery-model' })), // unpriced
      csub('s4', 't2', ceff('a1', { inputTokens: 500 })), // unknown model: unpriced
      csub('s5', 't2', ceff('a1', { model: 'claude-sonnet-5' })), // no tokens: not counted
    ];

    it('prices entries per model, agent and task; counts unpriced ones', () => {
      const m = computeEffort(subs, agents, T0, T0 + HOUR, tasks);
      expect(m.cost.totalUsd).toBe(4.2);
      expect(m.cost.pricedEntries).toBe(2);
      expect(m.cost.unpricedEntries).toBe(2);
      expect(m.cost.source).toBe('default');
      expect(m.cost.tasks).toEqual([
        { taskId: 't1', taskKey: 'AWM-1', title: 'One', costUsd: 3.2, budgetUsd: 5 },
        { taskId: 't2', taskKey: null, title: 'Two', costUsd: 1, budgetUsd: null },
      ]);
      const byModel = Object.fromEntries(m.models.map((x) => [String(x.model), x.costUsd]));
      expect(byModel).toEqual({ 'claude-sonnet-5': 3.2, 'claude-haiku-4-5[1m]': 1, 'mystery-model': null, null: null });
      const byAgent = Object.fromEntries(m.agents.map((x) => [x.name, x.costUsd]));
      expect(byAgent).toEqual({ alice: 3.2, [METRICS_UI_AGENT_NAME]: 1 });
      expect(m.cost.prices.find((p) => p.model === 'claude-sonnet-5')).toEqual({
        model: 'claude-sonnet-5',
        input: 2,
        output: 10,
        cacheRead: 0.2,
      });
      expect(m.cost.prices.map((p) => p.model)).toEqual([...m.cost.prices.map((p) => p.model)].sort());
    });

    it('uses an injected price table and keeps only the top 10 tasks', () => {
      const many = Array.from({ length: 12 }, (_, i) =>
        csub(`x${i}`, `task${i}`, ceff('a1', { inputTokens: (i + 1) * 1000, model: 'custom-m' })),
      );
      const m = computeEffort(many, agents, T0, T0 + HOUR, [], {
        prices: { 'custom-': { input: 1000, output: 0 } },
        source: 'env',
      });
      expect(m.cost.source).toBe('env');
      expect(m.cost.tasks).toHaveLength(10);
      expect(m.cost.tasks[0]).toMatchObject({ taskId: 'task11', taskKey: null, title: 'task11', costUsd: 12 });
      expect(m.cost.prices).toEqual([{ model: 'custom-', input: 1000, output: 0, cacheRead: 100 }]);
    });
  });
});

describe('computeMetrics: estimates', () => {
  it('groups completed tasks with an estimate per template and per completing agent; ratio buckets and median', () => {
    const tpl = (min: number, taskId: string, template: string) =>
      row(min, 'task.created', A, { taskId, payload: { title: taskId, subtaskCount: 0, template } });
    const m = computeMetrics(
      input({
        rows: [
          tpl(0, 't1', 'bug'),
          moved(10, 't1', 'todo', 'in_progress'),
          moved(40, 't1', 'in_progress', 'done'), // 30 min vs S (30): 1.0
          tpl(0, 't2', 'bug'),
          moved(10, 't2', 'todo', 'in_progress', B),
          moved(250, 't2', 'in_progress', 'done', B), // 240 min vs M (120): 2.0
          created(0, 't3'),
          moved(10, 't3', 'todo', 'in_progress'),
          moved(20, 't3', 'in_progress', 'done'), // 10 min vs 60: 0.17
          created(0, 't4'),
          moved(10, 't4', 'todo', 'in_progress'),
          moved(20, 't4', 'in_progress', 'done'), // no estimate: skipped
        ],
        tasks: [
          { ...task('t1', 'done'), estimate: 'S' },
          { ...task('t2', 'done'), estimate: 'M' },
          { ...task('t3', 'done'), estimate: 60 },
          task('t4', 'done'),
        ],
        agents: [{ id: 'a1', name: 'alice', lastSeenAt: at(0) }],
      }),
    );
    expect(m.estimates.total).toMatchObject({
      count: 3,
      medianRatio: 1,
      estimateMinutes: 210,
      actualMinutes: 280,
      buckets: [1, 0, 1, 0, 1],
    });
    expect(m.estimates.templates.map((g) => [g.key, g.name, g.count, g.medianRatio])).toEqual([
      ['bug', 'bug', 2, 1.5],
      [null, 'No template', 1, 0.17],
    ]);
    expect(m.estimates.agents.map((g) => [g.key, g.name, g.count])).toEqual([
      ['a1', 'alice', 2],
      ['b1', 'bob', 1],
    ]);
    expect(ProjectMetricsSchema.parse(m)).toBeTruthy();
  });

  it('empty without estimates', () => {
    expect(computeMetrics(input({})).estimates).toEqual({
      total: {
        key: null,
        name: 'All',
        count: 0,
        medianRatio: 0,
        estimateMinutes: 0,
        actualMinutes: 0,
        buckets: [0, 0, 0, 0, 0],
      },
      templates: [],
      agents: [],
    });
  });
});

describe('metrics service', () => {
  let svc: Services;
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  let events: ServerEvent[];

  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    const bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    svc = createServices(opened.db, bus);
  });
  afterEach(() => sqlite.close());

  const window = (nowMs = Date.now()) => ({ from: iso(nowMs - 24 * HOUR), to: iso(nowMs) });

  it('services: created payloads carry status', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', status: 'blocked', subtasks: ['a'] });
    svc.subtasks.add(t.id, { titles: ['b'] });
    svc.subtasks.sync(t.id, { items: [{ title: 'c', status: 'done' }] });
    const rows = svc.activity.listForProject(project.id, 50).filter((r) => r.type.endsWith('.created') && r.taskId);
    const payloads = Object.fromEntries(rows.map((r) => [String(r.payload.title), r.payload.status]));
    expect(payloads).toEqual({ T: 'blocked', a: 'todo', b: 'todo', c: 'done' });
  });

  it('metrics: unknown project -> NotFoundError', () => {
    expect(() => svc.metrics.forProject('nope', window())).toThrow(NotFoundError);
  });

  it('computes from real rows; the window never starts before the project', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.claim(t.id, agent.id);
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    const m = svc.metrics.forProject(project.id, { ...window(Date.now() + 1000), includeSubtasks: true });
    ProjectMetricsSchema.parse(m);
    expect(m.from).toBe(project.createdAt);
    expect(m.totals.tasksCompleted).toBe(1);
    expect(m.agents.find((a) => a.agentId === agent.id)).toMatchObject({
      name: 'alice',
      tasksCompleted: 1,
      sessions: 1,
    });
    expect(m.tasks.map((x) => x.id)).toEqual([t.id]);
    expect(m.throughput.buckets.at(-1)).toMatchObject({ created: 1, completed: 1, partial: true });
  });

  it('byAgent: open tasks by assignee from the task rows; weeks option', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const open = svc.tasks.create({ projectId: project.id, title: 'Open' });
    svc.tasks.claim(open.id, agent.id);
    svc.tasks.create({ projectId: project.id, title: 'Unassigned' });
    const m = svc.metrics.forProject(project.id, { ...window(Date.now() + 1000), weeks: 3 });
    ProjectMetricsSchema.parse(m);
    expect(m.throughput).toMatchObject({ weeks: 3 });
    expect(m.throughput.buckets).toHaveLength(3);
    expect(m.throughput.buckets.at(-1)).toMatchObject({ created: 2, completed: 0 });
    expect(m.byAgent).toEqual([{ agentId: agent.id, name: 'alice', open: 1, done: 0 }]);
  });

  it('effort: live subtasks of the project measured in the window', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['Plan', 'Build', 'Trashed'] });
    const [plan, build, trashed] = t.subtasks;
    svc.subtasks.update(
      plan!.id,
      { effort: { seconds: 40, inputTokens: 400, outputTokens: 40, model: 'claude-sonnet-4-5' } },
      { agentId: agent.id },
    );
    svc.subtasks.update(build!.id, { effort: { seconds: 80 } }, { agentId: agent.id });
    svc.subtasks.update(trashed!.id, { effort: { seconds: 999 } }, { agentId: agent.id });
    svc.subtasks.delete(trashed!.id);
    const m = svc.metrics.forProject(project.id, window(Date.now() + 1000));
    ProjectMetricsSchema.parse(m);
    expect(m.effort.steps.map((s) => [s.title, s.totalSeconds])).toEqual([
      ['Build', 80],
      ['Plan', 40],
    ]);
    expect(m.effort.agents).toEqual([
      {
        agentId: agent.id,
        name: 'alice',
        count: 2,
        totalSeconds: 120,
        avgSeconds: 60,
        avgInputTokens: 400,
        avgOutputTokens: 40,
        costUsd: 0.0018,
      },
    ]);
    expect(m.effort.cost?.tasks).toEqual([
      { taskId: t.id, taskKey: expect.stringMatching(/-1$/), title: 'T', costUsd: 0.0018, budgetUsd: null },
    ]);
    expect(m.effort.models.map((x) => [x.model, x.count, x.outputTokens])).toEqual([
      ['claude-sonnet-4-5', 1, 40],
      [null, 1, 0],
    ]);
    // A window that ends before the measurements has none.
    const past = svc.metrics.forProject(project.id, {
      from: project.createdAt,
      to: iso(Date.parse(project.createdAt) + 1),
    });
    expect(past.effort).toMatchObject({ steps: [], agents: [], models: [] });
  });

  it('metrics: read does not write activity or emit events', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'demo' });
    svc.tasks.create({ projectId: project.id, title: 'T' });
    const count = () => sqlite.prepare('select count(*) as n from activity').get() as { n: number };
    const before = count().n;
    events.length = 0;
    svc.metrics.forProject(project.id, window());
    expect(count().n).toBe(before);
    expect(events).toEqual([]);
  });
});
