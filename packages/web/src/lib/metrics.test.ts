import { describe, expect, it } from 'vitest';
import { formatDuration, metricsSearch, statusShares } from './metrics';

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
    expect(metricsSearch('24h', true, now)).toBe(
      '?from=2026-01-30T00%3A00%3A00.000Z&to=2026-01-31T00%3A00%3A00.000Z&includeSubtasks=true',
    );
    expect(metricsSearch('all', false, now)).toContain('from=2025-01-30');
  });
});

describe('statusShares', () => {
  it('splits into percentages and handles zero', () => {
    expect(statusShares({ todo: 1, in_progress: 1, blocked: 0, done: 2 })).toEqual({ todo: 25, in_progress: 25, blocked: 0, done: 50 });
    expect(statusShares({ todo: 0, in_progress: 0, blocked: 0, done: 0 })).toEqual({ todo: 0, in_progress: 0, blocked: 0, done: 0 });
  });
});
