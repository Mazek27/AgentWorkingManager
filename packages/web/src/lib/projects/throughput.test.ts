import type { ThroughputWeek } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  barGeometry,
  lineGeometry,
  movingAverage,
  parseMetricsWeeks,
  throughputIsEmpty,
  weekLabel,
} from './throughput';

const week = (weekStart: string, created: number, completed: number, partial = false): ThroughputWeek => ({
  weekStart,
  created,
  completed,
  partial,
});
const buckets = [
  week('2026-09-14', 2, 4),
  week('2026-09-21', 3, 2),
  week('2026-09-28', 0, 6),
  week('2026-10-05', 5, 0, true),
];

describe('throughput helpers', () => {
  it('parses the weeks param with 8 as the default', () => {
    expect(parseMetricsWeeks('12')).toBe('12');
    expect(parseMetricsWeeks('26')).toBe('26');
    expect(parseMetricsWeeks('7')).toBe('8');
    expect(parseMetricsWeeks(null)).toBe('8');
  });

  it('computes a trailing moving average', () => {
    expect(movingAverage([4, 2, 6, 0, 8], 4)).toEqual([4, 3, 4, 3, 4]);
    expect(movingAverage([], 4)).toEqual([]);
  });

  it('labels a week as d MMM in UTC', () => {
    expect(weekLabel('2026-10-05')).toBe('5 Oct');
    expect(weekLabel('2026-01-26')).toBe('26 Jan');
  });

  it('detects an all-zero series', () => {
    expect(throughputIsEmpty([week('2026-10-05', 0, 0)])).toBe(true);
    expect(throughputIsEmpty(buckets)).toBe(false);
  });

  it('builds bar geometry: one bar per week, zero bars have no height, partial flagged', () => {
    const g = barGeometry(buckets);
    expect(g.bars).toHaveLength(4);
    expect(g.yMax).toBe(6);
    expect(g.bars[2]!.height).toBeGreaterThan(g.bars[0]!.height);
    expect(g.bars[3]!.height).toBe(0);
    expect(g.bars[3]!.partial).toBe(true);
    expect(g.average.split(' ')).toHaveLength(4);
  });

  it('compact charts are shorter and label fewer weeks', () => {
    const many = Array.from({ length: 26 }, (_, i) => week(`2026-04-${String(i + 1).padStart(2, '0')}`, 1, 1));
    expect(barGeometry(many, { compact: true }).size.height).toBeLessThan(barGeometry(many).size.height);
    expect(barGeometry(many, { compact: true }).xLabels.length).toBeLessThan(barGeometry(many).xLabels.length);
    expect(barGeometry(many).xLabels.at(-1)!.text).toBe(weekLabel(many.at(-1)!.weekStart));
  });

  it('builds line geometry on one scale', () => {
    const g = lineGeometry(buckets);
    expect(g.created.split(' ')).toHaveLength(4);
    expect(g.completed.split(' ')).toHaveLength(4);
    expect(g.yMax).toBe(6);
    expect(g.lastCreated).not.toBeNull();
  });
});
