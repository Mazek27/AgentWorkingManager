import { describe, expect, it } from 'vitest';
import { computeThroughput, throughputSpanStart, weekStartOf } from './throughput.js';

// 2026-10-14 is a Wednesday; its week starts Monday 2026-10-12.
const NOW = Date.parse('2026-10-14T12:00:00Z');

describe('computeThroughput', () => {
  it('returns exactly `weeks` zero-filled buckets, oldest first', () => {
    const r = computeThroughput([], [], 4, NOW);
    expect(r).toHaveLength(4);
    expect(r.map((b) => b.weekStart)).toEqual(['2026-09-21', '2026-09-28', '2026-10-05', '2026-10-12']);
    expect(r.every((b) => b.created === 0 && b.completed === 0)).toBe(true);
  });

  it('flags only the last bucket as partial', () => {
    const r = computeThroughput([], [], 3, NOW);
    expect(r.map((b) => b.partial)).toEqual([false, false, true]);
  });

  it('puts Monday 00:00Z in the new week and Sunday 23:59:59Z in the previous', () => {
    const r = computeThroughput(['2026-10-12T00:00:00Z', '2026-10-11T23:59:59Z'], ['2026-10-05T00:00:00Z'], 2, NOW);
    expect(r[1]).toMatchObject({ weekStart: '2026-10-12', created: 1, completed: 0 });
    expect(r[0]).toMatchObject({ weekStart: '2026-10-05', created: 1, completed: 1 });
  });

  it('ignores future, too-old and invalid timestamps', () => {
    const r = computeThroughput(
      ['2026-10-14T12:00:01Z', '2026-10-04T23:59:59Z', 'nope'],
      ['2027-01-01T00:00:00Z'],
      2,
      NOW,
    );
    expect(r.reduce((n, b) => n + b.created + b.completed, 0)).toBe(0);
  });

  it('counts a timestamp equal to now in the last bucket', () => {
    const r = computeThroughput([new Date(NOW).toISOString()], [], 1, NOW);
    expect(r[0]!.created).toBe(1);
  });

  it('formats weekStart as YYYY-MM-DD', () => {
    for (const b of computeThroughput([], [], 26, NOW)) expect(b.weekStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('exposes helpers', () => {
    expect(new Date(weekStartOf(Date.parse('2026-10-18T23:59:59Z'))).toISOString()).toBe('2026-10-12T00:00:00.000Z');
    expect(throughputSpanStart(1, NOW)).toBe(Date.parse('2026-10-12T00:00:00Z'));
  });
});
