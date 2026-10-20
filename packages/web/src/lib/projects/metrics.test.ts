import { describe, expect, it } from 'vitest';
import {
  barTitle,
  donePerWeek,
  estimateAccuracyPct,
  formatDays,
  METRICS_RANGES,
  metricsSearch,
  parseMetricsRange,
  proportionPct,
  sharesText,
  sortByTotal,
  tasksFooter,
  topN,
  totalMs,
} from './metrics';

describe('metricsSearch', () => {
  const now = Date.parse('2026-01-31T00:00:00.000Z');
  it('omits from for the server default and adds includeSubtasks on demand', () => {
    expect(metricsSearch('30d', false, now)).toBe('');
    expect(metricsSearch('7d', true, now)).toBe(
      '?from=2026-01-24T00%3A00%3A00.000Z&to=2026-01-31T00%3A00%3A00.000Z&includeSubtasks=true',
    );
    expect(metricsSearch('all', false, now)).toContain('from=2025-01-30');
  });

  it('offers 7d / 30d / All and falls back to 30d', () => {
    expect(METRICS_RANGES.map((r) => r.id)).toEqual(['7d', '30d', 'all']);
    expect(parseMetricsRange('7d')).toBe('7d');
    expect(parseMetricsRange('all')).toBe('all');
    expect(parseMetricsRange('24h')).toBe('30d');
    expect(parseMetricsRange(null)).toBe('30d');
  });
});

const ms = (todo: number, in_progress: number, blocked: number, done = 0) => ({ todo, in_progress, blocked, done });

describe('totalMs / sortByTotal / topN', () => {
  it('sums the statuses and sorts longest first, keeping the order of ties', () => {
    expect(totalMs(ms(1, 2, 3, 4))).toBe(10);
    const tasks = [
      { id: 'a', statusMs: ms(1, 1, 0) },
      { id: 'b', statusMs: ms(5, 0, 0) },
      { id: 'c', statusMs: ms(0, 2, 0) },
      { id: 'd', statusMs: ms(0, 0, 5) },
    ];
    const sorted = sortByTotal(tasks);
    expect(sorted.map((t) => t.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(tasks.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(topN(sorted, 2).map((t) => t.id)).toEqual(['b', 'd']);
    expect(topN(sorted, 10)).toHaveLength(4);
    expect(topN(sorted, 0)).toEqual([]);
  });
});

describe('sharesText', () => {
  it('lists whole-percent shares of the statuses with time, in bar order', () => {
    expect(sharesText(ms(41, 44, 15))).toBe('41% todo · 44% in progress · 15% blocked');
    expect(sharesText(ms(0, 30, 0, 10))).toBe('75% in progress · 25% done');
    expect(sharesText(ms(2, 1, 0))).toBe('67% todo · 33% in progress');
    expect(sharesText(ms(0, 0, 0))).toBe('');
  });
});

describe('proportionPct / tasksFooter', () => {
  it('scales a bar to the longest task', () => {
    expect(proportionPct(50, 100)).toBe(50);
    expect(proportionPct(100, 100)).toBe(100);
    expect(proportionPct(1, 3)).toBe(33.3);
    expect(proportionPct(0, 100)).toBe(0);
    expect(proportionPct(5, 0)).toBe(0);
  });

  it('describes how many tasks are listed', () => {
    expect(tasksFooter(5, 24)).toBe('Showing 5 of 24 tasks, longest first.');
    expect(tasksFooter(24, 24)).toBe('All 24 tasks, longest first.');
    expect(tasksFooter(1, 1)).toBe('All 1 task, longest first.');
    expect(tasksFooter(0, 0)).toBe('All 0 tasks, longest first.');
  });
});

describe('barTitle', () => {
  it('names the statuses with time, in bar order, with their durations', () => {
    const H = 3_600_000;
    expect(barTitle(ms(5 * H, 15 * H, 30 * H))).toBe('To do: 5h 00m · In progress: 15h 00m · Blocked: 1d 06h');
    expect(barTitle(ms(0, 0, 0, 65 * 60_000))).toBe('Done: 1h 05m');
    expect(barTitle(ms(0, 0, 0))).toBe('');
  });
});

describe('KPI helpers', () => {
  const wk = (completed: number, partial = false) => ({ completed, partial });
  it('donePerWeek averages the full weeks only', () => {
    expect(donePerWeek([wk(4), wk(5), wk(2), wk(99, true)])).toBe(3.7);
    expect(donePerWeek([wk(3, true)])).toBeNull();
    expect(donePerWeek([])).toBeNull();
  });
  it('estimateAccuracyPct is the 0.8-1.25x share', () => {
    expect(estimateAccuracyPct({ count: 0, buckets: [0, 0, 0, 0, 0] })).toBeNull();
    expect(estimateAccuracyPct({ count: 8, buckets: [1, 1, 5, 1, 0] })).toBe(63);
  });
  it('formatDays', () => {
    expect(formatDays(2.1 * 24 * 3_600_000)).toBe('2.1d');
    expect(formatDays(24 * 3_600_000)).toBe('1.0d');
    expect(formatDays(5.4 * 3_600_000)).toBe('5.4h');
    expect(formatDays(25 * 60_000)).toBe('25m');
    expect(formatDays(0)).toBe('0m');
    expect(formatDays(null)).toBe('–');
  });
});
