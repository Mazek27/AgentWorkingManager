import { describe, expect, it } from 'vitest';
import {
  axisTicks,
  barLayout,
  chartWindow,
  formatClock,
  parseTimelineRange,
  sessionLabel,
  tickStep,
  timelineSearch,
  toPercent,
} from './timeline';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Local times, so the tests do not depend on the machine's time zone.
const local = (h: number, m = 0, day = 15) => new Date(2026, 0, day, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('parseTimelineRange / timelineSearch', () => {
  it('falls back to 24h and sends only from', () => {
    expect(parseTimelineRange('6h')).toBe('6h');
    expect(parseTimelineRange('bogus')).toBe('24h');
    expect(parseTimelineRange(null)).toBe('24h');
    const now = Date.parse('2026-01-31T12:00:00.000Z');
    expect(timelineSearch('1h', now)).toBe('?from=2026-01-31T11%3A00%3A00.000Z');
  });
});

describe('toPercent / barLayout', () => {
  const win = { fromMs: 0, toMs: 100 * MIN, nowMs: 100 * MIN };
  it('clamps to 0-100 and handles an empty window', () => {
    expect(toPercent(50 * MIN, 0, 100 * MIN)).toBe(50);
    expect(toPercent(-5, 0, 100)).toBe(0);
    expect(toPercent(500, 0, 100)).toBe(100);
    expect(toPercent(5, 10, 10)).toBe(0);
  });

  it('places closed, zero-length and open bars', () => {
    expect(barLayout({ start: iso(10 * MIN), end: iso(30 * MIN), open: false }, win)).toEqual({ left: 10, width: 20 });
    expect(barLayout({ start: iso(40 * MIN), end: iso(40 * MIN), open: false }, win)).toEqual({ left: 40, width: 0 });
    // An open bar grows to the client's now even when the server's end is older.
    expect(barLayout({ start: iso(80 * MIN), end: iso(85 * MIN), open: true }, win)).toEqual({ left: 80, width: 20 });
  });
});

describe('chartWindow', () => {
  const t = { from: iso(0), to: iso(HOUR), now: iso(HOUR) };
  it('slides a live window with the client clock', () => {
    expect(chartWindow(t, HOUR + 30_000)).toEqual({ fromMs: 30_000, toMs: HOUR + 30_000, nowMs: HOUR + 30_000 });
    expect(chartWindow(t, HOUR - 5)).toEqual({ fromMs: 0, toMs: HOUR, nowMs: HOUR });
  });
  it('keeps a past window fixed', () => {
    expect(chartWindow({ ...t, now: iso(2 * HOUR) }, 3 * HOUR)).toEqual({ fromMs: 0, toMs: HOUR, nowMs: 2 * HOUR });
  });
});

describe('axisTicks', () => {
  it('picks the step from the window length', () => {
    expect(tickStep(HOUR)).toBe(10 * MIN);
    expect(tickStep(6 * HOUR)).toBe(HOUR);
    expect(tickStep(24 * HOUR)).toBe(3 * HOUR);
    expect(tickStep(7 * 24 * HOUR)).toBe(24 * HOUR);
    expect(tickStep(31 * 24 * HOUR)).toBe(24 * HOUR);
  });

  it('aligns ticks to local clock multiples and labels midnight with the day', () => {
    const ticks = axisTicks(local(10, 5), local(11, 5));
    expect(ticks.map((t) => t.label)).toEqual(['10:10', '10:20', '10:30', '10:40', '10:50', '11:00']);
    expect(ticks[0]!.left).toBeCloseTo(100 / 12, 5);

    const day = axisTicks(local(20), local(20, 0, 16));
    expect(day.map((t) => t.label)).toEqual(['21:00', 'Fri 16', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00']);
    expect(day.every((t) => t.left >= 0 && t.left <= 100)).toBe(true);

    const week = axisTicks(local(12, 0, 10), local(12, 0, 17));
    expect(week).toHaveLength(7);
    expect(week[0]!.label).toBe('Sun 11');
  });
});

describe('sessionLabel', () => {
  it('describes span, duration and events', () => {
    const s = { start: iso(local(14, 2)), end: iso(local(14, 37)), open: false, eventCount: 12 };
    expect(sessionLabel('alice', s, local(15))).toBe('alice, 14:02-14:37 (35m), 12 events');
    expect(sessionLabel('bob', { ...s, end: s.start, eventCount: 1 }, local(15))).toBe('bob, 14:02-14:02 (<1m), 1 event');
    expect(sessionLabel('carol', { ...s, open: true }, local(15))).toBe('carol, 14:02-now (58m), 12 events');
    expect(formatClock(local(9, 7))).toBe('09:07');
  });
});
