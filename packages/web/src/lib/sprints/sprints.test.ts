import type { SprintWithStats } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  daysLeft,
  daysLeftLabel,
  formatHours,
  formatSprintRange,
  hoursLeft,
  isSprintBehind,
  parseSprintMode,
  plannedHoursFooter,
  sprintHoursCaption,
  sprintOptions,
  sprintProgress,
  sprintTaskSplit,
  sprintTasksCaption,
  todayLocal,
} from './sprints';

const stats = { total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 };
const sprint = (id: string, name: string, state: SprintWithStats['state'], startDate: string): SprintWithStats => ({
  id,
  projectId: 'p1',
  name,
  goal: null,
  startDate,
  endDate: '2026-12-31',
  state,
  startedAt: null,
  completedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  stats,
  completedStats: null,
});

describe('daysLeft', () => {
  it('counts whole days to the end date, across month and year ends', () => {
    expect(daysLeft('2026-10-26', '2026-10-13')).toBe(13);
    expect(daysLeft('2026-10-13', '2026-10-13')).toBe(0);
    expect(daysLeft('2026-10-10', '2026-10-13')).toBe(-3);
    expect(daysLeft('2027-01-02', '2026-12-30')).toBe(3);
  });
  it('labels it', () => {
    expect(daysLeftLabel('2026-10-26', '2026-10-13')).toBe('13 days left');
    expect(daysLeftLabel('2026-10-14', '2026-10-13')).toBe('1 day left');
    expect(daysLeftLabel('2026-10-13', '2026-10-13')).toBe('ends today');
    expect(daysLeftLabel('2026-10-10', '2026-10-13')).toBe('ended 3 days ago');
  });
  it('todayLocal formats the local day', () => {
    expect(todayLocal(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
  });
});

describe('sprintProgress', () => {
  it('gives count and minutes percentages', () => {
    expect(sprintProgress({ total: 4, done: 1, estimatedMinutes: 240, doneMinutes: 60 })).toEqual({
      countPercent: 25,
      minutesPercent: 25,
    });
  });
  it('is 0 / null for an empty or unestimated sprint', () => {
    expect(sprintProgress({ total: 0, done: 0, estimatedMinutes: 0, doneMinutes: 0 })).toEqual({
      countPercent: 0,
      minutesPercent: null,
    });
  });
});

describe('formatting', () => {
  it('formats the range', () => {
    expect(formatSprintRange('2026-10-13', '2026-10-26')).toBe('Oct 13 - Oct 26, 2026');
    expect(formatSprintRange('2026-12-28', '2027-01-10')).toBe('Dec 28, 2026 - Jan 10, 2027');
  });
  it('formats hours', () => {
    expect(formatHours(0)).toBe('0h');
    expect(formatHours(120)).toBe('2h');
    expect(formatHours(132)).toBe('2h12');
    expect(formatHours(45)).toBe('45m');
  });
});

describe('parseSprintMode', () => {
  it('defaults to overview', () => {
    expect(parseSprintMode(null)).toBe('overview');
    expect(parseSprintMode('x')).toBe('overview');
    expect(parseSprintMode('planning')).toBe('planning');
  });
});

describe('sprintOptions', () => {
  const list = [
    sprint('c', 'S0', 'completed', '2026-09-01'),
    sprint('p2', 'S3', 'planned', '2026-11-10'),
    sprint('a', 'S1', 'active', '2026-10-01'),
    sprint('p1', 'S2', 'planned', '2026-10-20'),
  ];
  it('lists active, planned by start date', () => {
    expect(sprintOptions(list).map((o) => o.value)).toEqual(['a', 'p1', 'p2']);
  });
  it('adds the current completed sprint as a disabled option', () => {
    expect(sprintOptions(list, 'c').at(-1)).toEqual({ value: 'c', label: 'S0 (completed)', disabled: true });
    expect(sprintOptions(list, 'a')).toHaveLength(3);
  });
});

describe('isSprintBehind', () => {
  const s = (over: Partial<Pick<SprintWithStats, 'state' | 'endDate'>> = {}, done = 2, total = 8) => ({
    state: 'active' as const,
    endDate: '2026-10-14',
    stats: { total, done, open: total - done, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 },
    ...over,
  });

  it('is behind with fewer than a third done and one day or less left', () => {
    expect(isSprintBehind(s(), '2026-10-13')).toBe(true); // 1 day left
    expect(isSprintBehind(s(), '2026-10-14')).toBe(true); // ends today
    expect(isSprintBehind(s(), '2026-10-16')).toBe(true); // overdue
  });

  it('is not behind with more than one day left or a third or more done', () => {
    expect(isSprintBehind(s(), '2026-10-12')).toBe(false); // 2 days left
    expect(isSprintBehind(s({}, 3, 9), '2026-10-14')).toBe(false); // exactly a third
    expect(isSprintBehind(s({}, 8, 8), '2026-10-14')).toBe(false);
  });

  it('never flags a planned / completed sprint or one without tasks', () => {
    expect(isSprintBehind(s({ state: 'completed' }), '2026-10-14')).toBe(false);
    expect(isSprintBehind(s({ state: 'planned' as never }), '2026-10-14')).toBe(false);
    expect(isSprintBehind(s({}, 0, 0), '2026-10-14')).toBe(false);
  });
});

describe('overview helpers', () => {
  it('hoursLeft never goes negative', () => {
    expect(hoursLeft({ estimatedMinutes: 600, doneMinutes: 240 })).toBe(360);
    expect(hoursLeft({ estimatedMinutes: 60, doneMinutes: 90 })).toBe(0);
  });
  it('splits tasks into planned and completed', () => {
    const t = (id: string, status: 'todo' | 'in_progress' | 'in_review' | 'blocked' | 'done') => ({ id, status });
    const r = sprintTaskSplit([
      t('a', 'done'),
      t('b', 'todo'),
      t('c', 'in_progress'),
      t('d', 'in_review'),
      t('e', 'blocked'),
    ]);
    expect(r.planned.map((x) => x.id)).toEqual(['b', 'c', 'd', 'e']);
    expect(r.completed.map((x) => x.id)).toEqual(['a']);
    expect(r.inProgress).toBe(2);
    expect(r.toDo).toBe(2);
    expect(sprintTaskSplit([])).toEqual({ planned: [], completed: [], inProgress: 0, toDo: 0 });
  });
  it('builds the captions', () => {
    expect(sprintTasksCaption({ total: 31, done: 18 }, 5)).toBe('Tasks: 18 of 31 done · 5 in progress · 8 to do');
    expect(sprintTasksCaption({ total: 3, done: 3 }, 2)).toBe('Tasks: 3 of 3 done · 2 in progress · 0 to do');
    expect(sprintHoursCaption({ estimatedMinutes: 41 * 60, doneMinutes: 22 * 60 })).toBe(
      'Hours: 22h of 41h estimated work done · 19h left',
    );
  });
  it('sums the planned footer from estimates', () => {
    const e = 120;
    expect(plannedHoursFooter([{ estimate: e }, { estimate: null }, { estimate: e }])).toEqual({
      estimatedMinutes: 240,
      unestimated: 1,
    });
  });
});
