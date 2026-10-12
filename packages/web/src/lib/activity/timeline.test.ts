import { describe, expect, it } from 'vitest';
import { TIMELINE_MAX_WINDOW_MS } from '@awm/shared';
import {
  TIMELINE_RANGES,
  axisTicks,
  barLayout,
  chartWindow,
  laneKey,
  laneSummary,
  parseTimelineRange,
  sessionLabel,
  sessionSubline,
  sessionTaskNotes,
  sessionTitle,
  tickStep,
  timelineSearch,
  toPercent,
} from './timeline';
import { formatClock, formatWindowTime } from '@/lib/format';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Local times, so the tests do not depend on the machine's time zone.
const local = (h: number, m = 0, day = 15) => new Date(2026, 0, day, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('parseTimelineRange / timelineSearch', () => {
  it('falls back to 24h and sends only from', () => {
    expect(TIMELINE_RANGES.map((r) => r.id)).toEqual(['6h', '24h', '7d', '30d']);
    expect(parseTimelineRange('6h')).toBe('6h');
    expect(parseTimelineRange('30d')).toBe('30d');
    expect(parseTimelineRange('1h')).toBe('24h');
    expect(parseTimelineRange('bogus')).toBe('24h');
    expect(parseTimelineRange(null)).toBe('24h');
    const now = Date.parse('2026-01-31T12:00:00.000Z');
    expect(timelineSearch('6h', now)).toBe('?from=2026-01-31T06%3A00%3A00.000Z');
    expect(timelineSearch('30d', now)).toBe('?from=2026-01-01T12%3A00%3A00.000Z');
  });

  it('keeps every range under the server cap (to = server now, which is at most seconds after from was computed)', () => {
    for (const r of TIMELINE_RANGES) expect(r.ms + 60_000).toBeLessThanOrEqual(TIMELINE_MAX_WINDOW_MS);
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
    expect(tickStep(HOUR)).toBe(HOUR);
    expect(tickStep(6 * HOUR)).toBe(HOUR);
    expect(tickStep(24 * HOUR)).toBe(3 * HOUR);
    expect(tickStep(7 * 24 * HOUR)).toBe(24 * HOUR);
    expect(tickStep(30 * 24 * HOUR)).toBe(5 * 24 * HOUR);
    expect(tickStep(31 * 24 * HOUR)).toBe(5 * 24 * HOUR);
  });

  it('aligns ticks to local clock multiples and labels midnight with the day', () => {
    const ticks = axisTicks(local(10, 5), local(14, 5));
    expect(ticks.map((t) => t.label)).toEqual(['11:00', '12:00', '13:00', '14:00']);
    expect(ticks[0]!.left).toBeCloseTo((55 / 240) * 100, 5);

    const day = axisTicks(local(20), local(20, 0, 16));
    expect(day.map((t) => t.label)).toEqual(['21:00', 'Fri 16', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00']);
    expect(day.every((t) => t.left >= 0 && t.left <= 100)).toBe(true);

    const week = axisTicks(local(12, 0, 10), local(12, 0, 17));
    expect(week).toHaveLength(7);
    expect(week[0]!.label).toBe('Sun 11');

    // 30 days: a tick every 5 calendar days from the local midnight of `from`.
    const month = axisTicks(local(12, 0, 1), new Date(2026, 0, 31, 12).getTime());
    expect(month.map((t) => t.label)).toEqual(['Tue 6', 'Sun 11', 'Fri 16', 'Wed 21', 'Mon 26', 'Sat 31']);
  });
});

describe('laneKey', () => {
  it('is the agent id, or `ui` for the UI lane', () => {
    expect(laneKey({ agentId: 'a1' })).toBe('a1');
    expect(laneKey({ agentId: null })).toBe('ui');
  });
});

describe('laneSummary', () => {
  const now = local(15);
  const s = (startH: number, endH: number, open = false) => ({
    start: iso(local(startH)),
    end: iso(local(endH)),
    open,
    eventCount: 1,
    taskIds: [],
  });
  it('counts sessions and sums their durations (open ones up to now)', () => {
    expect(laneSummary({ agentId: 'a1', sessions: [s(9, 11), s(12, 13, true)] }, now)).toBe('2 sessions · 5h 00m');
    expect(laneSummary({ agentId: 'a1', sessions: [s(9, 9, false)] }, now)).toBe('1 session · <1m');
    expect(laneSummary({ agentId: 'a1', sessions: [] }, now)).toBe('No sessions');
  });
  it('lists only the count for the UI lane', () => {
    expect(laneSummary({ agentId: null, sessions: [s(9, 9), s(10, 10)] }, now)).toBe('2 sessions');
  });
});

describe('session panel text', () => {
  const day = { fromMs: local(0), toMs: local(15), nowMs: local(15) };
  const week = { fromMs: local(15, 0, 8), toMs: local(15), nowMs: local(15) };
  const s = { start: iso(local(12, 26)), end: iso(local(13, 38)), open: false, eventCount: 23 };

  it('titles with clock times in a day window and adds the day beyond it', () => {
    expect(sessionTitle('main', s, day)).toBe('main · 12:26 to 13:38');
    expect(sessionTitle('main', { ...s, open: true }, day)).toBe('main · 12:26 to now');
    expect(sessionTitle('main', s, week)).toBe('main · Thu 15 12:26 to Thu 15 13:38');
    expect(formatWindowTime(local(9, 7), day)).toBe('09:07');
  });

  it('sublines duration, writes and the running state', () => {
    expect(sessionSubline(s, day.nowMs)).toBe('1h 12m · 23 writes');
    expect(sessionSubline({ ...s, open: true }, day.nowMs)).toBe('2h 34m · 23 writes · still running');
    expect(sessionSubline({ ...s, end: s.start, eventCount: 1 }, day.nowMs)).toBe('<1m · 1 write');
  });

  it('derives per-task notes from the markers inside the session', () => {
    const marker = (h: number, m: number, kind: 'done' | 'blocked' | 'question' | 'in_review', taskId: string | null, subtaskId: string | null = null) => ({
      at: iso(local(h, m)),
      kind,
      taskId,
      subtaskId,
    });
    const lane = {
      markers: [
        marker(12, 30, 'question', 't1'),
        marker(13, 0, 'done', 't1'),
        marker(13, 10, 'blocked', 't2', 'sub'),
        marker(13, 20, 'question', 't3'),
        marker(14, 0, 'done', 't4'), // after the session
        marker(12, 0, 'done', 't5'), // before the session
        marker(13, 30, 'done', null),
        marker(13, 25, 'in_review', 't6'),
      ],
    };
    const notes = sessionTaskNotes(lane, s, day.nowMs);
    expect([...notes]).toEqual([
      ['t1', { text: 'marked done', tone: 'green' }],
      ['t2', { text: 'subtask blocked', tone: 'amber' }],
      ['t3', { text: 'asked a question', tone: 'purple' }],
      ['t6', { text: 'ready for review', tone: 'purple' }],
    ]);
    // An open session extends to now, so a later marker counts.
    expect(sessionTaskNotes(lane, { ...s, open: true }, day.nowMs).get('t4')).toEqual({ text: 'marked done', tone: 'green' });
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
