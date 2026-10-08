import { describe, expect, it } from 'vitest';
import {
  METRICS_RANGES,
  formatDuration,
  metricsSearch,
  parseMetricsRange,
  proportionPct,
  sharesText,
  sortByTotal,
  statusShares,
  tasksFooter,
  topN,
  totalMs,
} from './metrics';

describe('formatDuration', () => {
  it('formats minutes, hours and days', () => {
    expect(formatDuration(0)).toBe('<1m');
    expect(formatDuration(59_999)).toBe('<1m');
    expect(formatDuration(42 * 60_000)).toBe('42m');
    expect(formatDuration(65 * 60_000)).toBe('1h 05m');
    expect(formatDuration((3 * 24 + 4) * 3_600_000)).toBe('3d 04h');
    expect(formatDuration(-5)).toBe('<1m');
  });
});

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

describe('statusShares', () => {
  it('splits into percentages and handles zero', () => {
    expect(statusShares({ todo: 1, in_progress: 1, blocked: 0, done: 2 })).toEqual({ todo: 25, in_progress: 25, blocked: 0, done: 50 });
    expect(statusShares({ todo: 0, in_progress: 0, blocked: 0, done: 0 })).toEqual({ todo: 0, in_progress: 0, blocked: 0, done: 0 });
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
