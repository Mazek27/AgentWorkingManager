import { describe, expect, it } from 'vitest';
import { computeMilestoneForecast, type ForecastRow } from './milestone-forecast.js';

const NOW = Date.parse('2026-10-09T12:00:00.000Z');
const CREATED = '2026-10-01T09:00:00.000Z';

const created = (taskId: string, createdAt = CREATED, status = 'todo'): ForecastRow => ({
  type: 'task.created',
  taskId,
  payload: { title: taskId, status },
  createdAt,
});
const moved = (taskId: string, createdAt: string, from: string, to: string): ForecastRow => ({
  type: 'task.status_changed',
  taskId,
  payload: { from, to },
  createdAt,
});

const task = (id: string, status = 'todo', createdAt = CREATED) => ({ id, status, createdAt });

/** 4 tasks from day 1; done on 10-03, 10-05 and 10-08. */
function base(dueDate: string | null, now = NOW) {
  return {
    milestone: { id: 'm1', name: 'v1', dueDate, createdAt: CREATED },
    tasks: [task('a', 'done'), task('b', 'done'), task('c', 'done'), task('d', 'in_progress')],
    rows: [
      created('a'),
      created('b'),
      created('c'),
      created('d'),
      moved('a', '2026-10-03T10:00:00.000Z', 'in_progress', 'done'),
      moved('b', '2026-10-05T10:00:00.000Z', 'in_progress', 'done'),
      moved('c', '2026-10-08T10:00:00.000Z', 'in_progress', 'done'),
      moved('d', '2026-10-08T11:00:00.000Z', 'todo', 'in_progress'),
    ],
    now,
  };
}

describe('computeMilestoneForecast', () => {
  it('builds daily open / done points from the milestone creation day to today', () => {
    const f = computeMilestoneForecast(base(null));
    expect(f.points).toHaveLength(9);
    expect(f.points[0]).toEqual({ date: '2026-10-01', total: 4, open: 4, done: 0 });
    expect(f.points[2]).toEqual({ date: '2026-10-03', total: 4, open: 3, done: 1 });
    expect(f.points[8]).toEqual({ date: '2026-10-09', total: 4, open: 1, done: 3 });
    expect(f.open).toBe(1);
    expect(f.uncertain).toBe(false);
    expect(f.generatedAt).toBe('2026-10-09T12:00:00.000Z');
  });

  it('projects the ETA linearly from the last 7 days and reports ok / at_risk / late against the due date', () => {
    const f = computeMilestoneForecast(base('2026-10-20'));
    expect(f.velocityPerDay).toBeCloseTo(3 / 7);
    expect(f.etaDate).toBe('2026-10-12');
    expect(f.risk).toBe('ok');
    expect(f.ideal).toEqual([
      { date: '2026-10-01', open: 4 },
      { date: '2026-10-20', open: 0 },
    ]);
    expect(computeMilestoneForecast(base('2026-10-13')).risk).toBe('ok');
    expect(computeMilestoneForecast(base('2026-10-12')).risk).toBe('at_risk');
    expect(computeMilestoneForecast(base('2026-10-11')).risk).toBe('late');
  });

  it('is late once the due date has passed with open work, and ok without a due date', () => {
    expect(computeMilestoneForecast(base('2026-10-08')).risk).toBe('late');
    const none = computeMilestoneForecast(base(null));
    expect(none.risk).toBe('ok');
    expect(none.ideal).toBeNull();
  });

  it('has no ETA and is at_risk when nothing was closed in the window', () => {
    const input = base('2026-10-20');
    input.rows = input.rows.filter((r) => r.type === 'task.created');
    input.tasks = input.tasks.map((t) => ({ ...t, status: 'todo' }));
    const f = computeMilestoneForecast(input);
    expect(f.velocityPerDay).toBe(0);
    expect(f.etaDate).toBeNull();
    expect(f.risk).toBe('at_risk');
  });

  it('reports today as the ETA and ok when nothing is open', () => {
    const input = base('2026-10-05');
    input.tasks = input.tasks.map((t) => ({ ...t, status: 'done' }));
    input.rows.push(moved('d', '2026-10-09T08:00:00.000Z', 'in_progress', 'done'));
    const f = computeMilestoneForecast(input);
    expect(f.open).toBe(0);
    expect(f.etaDate).toBe('2026-10-09');
    expect(f.risk).toBe('ok');
  });

  it('has no ETA for an empty milestone', () => {
    const f = computeMilestoneForecast({ milestone: base(null).milestone, tasks: [], rows: [], now: NOW });
    expect(f.etaDate).toBeNull();
    expect(f.risk).toBe('ok');
    expect(f.points.at(-1)).toEqual({ date: '2026-10-09', total: 0, open: 0, done: 0 });
  });

  it('marks fewer than 3 days of data as uncertain', () => {
    const f = computeMilestoneForecast({
      milestone: { id: 'm1', name: 'v1', dueDate: null, createdAt: '2026-10-08T09:00:00.000Z' },
      tasks: [task('a', 'todo', '2026-10-08T09:00:00.000Z')],
      rows: [created('a', '2026-10-08T09:00:00.000Z')],
      now: NOW,
    });
    expect(f.points).toHaveLength(2);
    expect(f.uncertain).toBe(true);
  });

  it('counts a task from the moment it moved into the milestone, and any non-done status as open', () => {
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('a', 'in_review'), task('x', 'todo')],
      rows: [
        created('a'),
        created('x', '2026-09-20T09:00:00.000Z'),
        {
          type: 'task.updated',
          taskId: 'x',
          payload: { changed: ['milestoneId'] },
          createdAt: '2026-10-04T08:00:00.000Z',
        },
        moved('a', '2026-10-02T08:00:00.000Z', 'todo', 'in_review'),
      ],
      now: NOW,
    });
    expect(f.points[0]).toMatchObject({ date: '2026-10-01', total: 1, open: 1 });
    expect(f.points.find((p) => p.date === '2026-10-04')).toMatchObject({ total: 2, open: 2 });
    expect(f.open).toBe(2);
  });

  it('treats a task reopened after done as open again', () => {
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('a', 'todo')],
      rows: [
        created('a'),
        moved('a', '2026-10-03T08:00:00.000Z', 'todo', 'done'),
        moved('a', '2026-10-06T08:00:00.000Z', 'done', 'todo'),
      ],
      now: NOW,
    });
    expect(f.points.find((p) => p.date === '2026-10-04')).toMatchObject({ done: 1, open: 0 });
    expect(f.points.at(-1)).toMatchObject({ done: 0, open: 1 });
  });
  it('does not count a task that was already done when it joined the milestone as velocity', () => {
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('a', 'done'), task('x', 'done'), task('d', 'todo')],
      rows: [
        created('a'),
        created('d'),
        moved('a', '2026-10-02T08:00:00.000Z', 'todo', 'done'),
        created('x', '2026-09-20T09:00:00.000Z', 'done'),
        {
          type: 'task.updated',
          taskId: 'x',
          payload: { changed: ['milestoneId'] },
          createdAt: '2026-10-07T08:00:00.000Z',
        },
      ],
      now: NOW,
    });
    expect(f.velocityPerDay).toBe(0);
    expect(f.etaDate).toBeNull();
  });

  it('counts a task that joined open and was closed inside the window', () => {
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('x', 'done'), task('d', 'todo')],
      rows: [
        created('d'),
        created('x', '2026-09-20T09:00:00.000Z'),
        {
          type: 'task.updated',
          taskId: 'x',
          payload: { changed: ['milestoneId'] },
          createdAt: '2026-10-07T08:00:00.000Z',
        },
        moved('x', '2026-10-08T08:00:00.000Z', 'todo', 'done'),
      ],
      now: NOW,
    });
    expect(f.velocityPerDay).toBeCloseTo(1 / 7);
  });

  describe('tasks that left the milestone ({from, to} rows)', () => {
    const move = (taskId: string, createdAt: string, from: string | null, to: string | null): ForecastRow => ({
      type: 'task.updated',
      taskId,
      payload: { changed: ['milestoneId'], milestoneId: { from, to } },
      createdAt,
    });

    it('counts a task between joining and leaving, not after', () => {
      const f = computeMilestoneForecast({
        milestone: base(null).milestone,
        tasks: [task('a', 'todo'), task('gone', 'todo')],
        rows: [created('a'), created('gone'), move('gone', '2026-10-05T08:00:00.000Z', 'm1', null)],
        now: NOW,
      });
      expect(f.points.find((p) => p.date === '2026-10-04')).toMatchObject({ total: 2, open: 2 });
      expect(f.points.find((p) => p.date === '2026-10-05')).toMatchObject({ total: 1, open: 1 });
      expect(f.open).toBe(1);
    });

    it('keeps a task that was done in the milestone as done until it leaves, and counts its throughput', () => {
      const f = computeMilestoneForecast({
        milestone: base(null).milestone,
        tasks: [task('a', 'todo'), task('gone', 'done')],
        rows: [
          created('a'),
          created('gone'),
          moved('gone', '2026-10-07T08:00:00.000Z', 'todo', 'done'),
          move('gone', '2026-10-08T08:00:00.000Z', 'm1', 'm2'),
        ],
        now: NOW,
      });
      expect(f.points.find((p) => p.date === '2026-10-07')).toMatchObject({ total: 2, done: 1, open: 1 });
      expect(f.points.find((p) => p.date === '2026-10-08')).toMatchObject({ total: 1, done: 0, open: 1 });
      expect(f.velocityPerDay).toBeCloseTo(1 / 7);
    });

    it('starts the count when a task moved in from another milestone; a re-join counts from the last join', () => {
      const f = computeMilestoneForecast({
        milestone: base(null).milestone,
        tasks: [task('x', 'todo', '2026-09-20T09:00:00.000Z')],
        rows: [
          created('x', '2026-09-20T09:00:00.000Z'),
          move('x', '2026-10-03T08:00:00.000Z', 'other', 'm1'),
          move('x', '2026-10-05T08:00:00.000Z', 'm1', null),
          move('x', '2026-10-07T08:00:00.000Z', null, 'm1'),
        ],
        now: NOW,
      });
      const at = (d: string) => f.points.find((p) => p.date === d)!.total;
      expect([at('2026-10-02'), at('2026-10-03'), at('2026-10-05'), at('2026-10-07')]).toEqual([0, 0, 0, 1]);
    });

    it('keeps a task that is currently in the milestone when an old server wrote a legacy row after the leave row', () => {
      const f = computeMilestoneForecast({
        milestone: base(null).milestone,
        tasks: [{ ...task('x', 'todo'), milestoneId: 'm1' }],
        rows: [
          created('x'),
          move('x', '2026-10-05T08:00:00.000Z', 'm1', null),
          {
            type: 'task.updated',
            taskId: 'x',
            payload: { changed: ['milestoneId'] },
            createdAt: '2026-10-06T08:00:00.000Z',
          },
        ],
        now: NOW,
      });
      expect(f.open).toBe(1);
      expect(f.points.find((p) => p.date === '2026-10-09')).toMatchObject({ total: 1, open: 1 });
    });
  });

  it('switches days on UTC midnight', () => {
    const rows = [
      created('a'),
      moved('a', '2026-10-05T23:59:59.999Z', 'todo', 'done'),
      created('b'),
      moved('b', '2026-10-06T00:00:00.000Z', 'todo', 'done'),
    ];
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('a', 'done'), task('b', 'done')],
      rows,
      now: NOW,
    });
    expect(f.points.find((p) => p.date === '2026-10-05')).toMatchObject({ done: 1, open: 1 });
    expect(f.points.find((p) => p.date === '2026-10-06')).toMatchObject({ done: 2, open: 0 });
  });

  it('caps the burn-down at 366 points, keeping the most recent days', () => {
    const f = computeMilestoneForecast({
      milestone: { id: 'm1', name: 'v1', dueDate: null, createdAt: '2024-01-01T00:00:00.000Z' },
      tasks: [task('a', 'todo', '2024-01-01T00:00:00.000Z')],
      rows: [created('a', '2024-01-01T00:00:00.000Z')],
      now: NOW,
    });
    expect(f.points).toHaveLength(366);
    expect(f.points.at(-1)!.date).toBe('2026-10-09');
    expect(f.points[0]!.date).toBe('2025-10-09');
    expect(f.points[0]).toMatchObject({ total: 1, open: 1 });
  });

  it('counts a task in review as open until it is approved (CONTRACT "Review gate")', () => {
    const rows = [
      created('a'),
      created('b'),
      moved('a', '2026-10-03T10:00:00.000Z', 'in_progress', 'in_review'),
      moved('b', '2026-10-04T10:00:00.000Z', 'in_progress', 'in_review'),
      moved('b', '2026-10-06T10:00:00.000Z', 'in_review', 'done'),
    ];
    const f = computeMilestoneForecast({
      milestone: base(null).milestone,
      tasks: [task('a', 'in_review'), task('b', 'done')],
      rows,
      now: NOW,
    });
    expect(f.points.find((p) => p.date === '2026-10-05')).toMatchObject({ open: 2, done: 0 });
    expect(f.points.at(-1)).toMatchObject({ open: 1, done: 1 });
    expect(f.open).toBe(1);
  });

  it('adds 30-minute buckets for a short milestone and none for a long one', () => {
    const now = Date.parse('2026-10-01T10:10:00.000Z');
    const f = computeMilestoneForecast({
      milestone: { id: 'm1', name: 'v1', dueDate: '2026-10-01', createdAt: '2026-10-01T09:05:00.000Z' },
      tasks: [task('a', 'done', '2026-10-01T09:10:00.000Z')],
      rows: [created('a', '2026-10-01T09:10:00.000Z'), moved('a', '2026-10-01T09:50:00.000Z', 'in_progress', 'done')],
      now,
    });
    const i = f.intraday!;
    expect(i.stepMinutes).toBe(30);
    expect(i.points.map((p) => p.at)).toEqual([
      '2026-10-01T09:00:00.000Z',
      '2026-10-01T09:30:00.000Z',
      '2026-10-01T10:00:00.000Z',
      '2026-10-01T10:30:00.000Z',
    ]);
    expect(i.points.map((p) => p.open)).toEqual([0, 1, 0, 0]);
    expect(i.ideal).toEqual([
      { at: '2026-10-01T09:00:00.000Z', open: 0 },
      { at: '2026-10-02T00:00:00.000Z', open: 0 },
    ]);
    expect(i.to).toBe('2026-10-02T00:00:00.000Z');
    expect(computeMilestoneForecast(base(null)).intraday).toBeNull();
  });
});
