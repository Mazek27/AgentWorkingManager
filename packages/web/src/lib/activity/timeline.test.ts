import { TIMELINE_MAX_WINDOW_MS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { formatClock, formatWindowTime } from '@/lib/format';
import {
  axisTicks,
  BAR_TONE_CLASSES,
  BAR_TONE_LABELS,
  barLabel,
  barLayout,
  barTone,
  chartWindow,
  DEFAULT_TIMELINE_RANGE,
  LANE_STATE_WORD,
  laneKey,
  laneState,
  laneSummary,
  mergeShortParts,
  parseTimelineRange,
  partLabel,
  rangeFromMs,
  sessionLabel,
  sessionParts,
  sessionSubline,
  sessionTaskNotes,
  sessionTitle,
  settleOpenSessions,
  subtractSpans,
  TIMELINE_RANGES,
  tickStep,
  timelineSearch,
  toPercent,
  uncoveredWaiting,
  waitingLabel,
  waitingSpans,
} from './timeline';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Local times, so the tests do not depend on the machine's time zone.
const local = (h: number, m = 0, day = 15) => new Date(2026, 0, day, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('parseTimelineRange / rangeFromMs / timelineSearch', () => {
  it('offers Today/3d/7d/30d and falls back to today (also for the retired 6h / 24h)', () => {
    expect(TIMELINE_RANGES.map((r) => r.id)).toEqual(['today', '3d', '7d', '30d']);
    expect(TIMELINE_RANGES.map((r) => r.label)).toEqual(['Today', '3d', '7d', '30d']);
    expect(TIMELINE_RANGES.map((r) => r.tip)).toEqual(['Since midnight', 'Last 3 days', 'Last 7 days', 'Last 30 days']);
    expect(DEFAULT_TIMELINE_RANGE).toBe('today');
    expect(parseTimelineRange('3d')).toBe('3d');
    expect(parseTimelineRange('30d')).toBe('30d');
    expect(parseTimelineRange('6h')).toBe('today');
    expect(parseTimelineRange('24h')).toBe('today');
    expect(parseTimelineRange('bogus')).toBe('today');
    expect(parseTimelineRange(null)).toBe('today');
  });

  it('starts today at local midnight and the others a fixed length before now', () => {
    const now = local(14, 30);
    expect(rangeFromMs('today', now)).toBe(local(0));
    expect(rangeFromMs('today', local(0))).toBe(local(0));
    expect(rangeFromMs('3d', now)).toBe(now - 3 * 24 * HOUR);
    expect(rangeFromMs('30d', now)).toBe(now - 30 * 24 * HOUR);
  });

  it('sends only from', () => {
    const now = Date.parse('2026-01-31T12:00:00.000Z');
    expect(timelineSearch('7d', now)).toBe('?from=2026-01-24T12%3A00%3A00.000Z');
    expect(timelineSearch('30d', now)).toBe('?from=2026-01-01T12%3A00%3A00.000Z');
    expect(timelineSearch('today', local(14, 30))).toBe(`?${new URLSearchParams({ from: iso(local(0)) })}`);
  });

  it('keeps every range under the server cap (to = server now, which is at most seconds after from was computed)', () => {
    for (const r of TIMELINE_RANGES) expect((r.ms ?? 24 * HOUR) + 60_000).toBeLessThanOrEqual(TIMELINE_MAX_WINDOW_MS);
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

describe('settleOpenSessions', () => {
  const NOW = 10 * HOUR;
  const open = {
    start: iso(NOW - HOUR),
    end: iso(NOW - 5 * MIN),
    open: true,
    eventCount: 4,
    taskIds: ['b', 'a'],
    segments: [
      { taskId: 'a', start: iso(NOW - HOUR), end: iso(NOW - 30 * MIN), eventCount: 2 },
      { taskId: 'b', start: iso(NOW - 30 * MIN), end: iso(NOW - 5 * MIN), eventCount: 2 },
    ],
  };
  const lane = (lastSeenAt: string | null, staleAt: string | null = null) => ({
    agentId: 'ag',
    name: 'alice',
    live: true,
    lastSeenAt,
    staleAt,
    eventCount: 4,
    sessions: [open],
    markers: [],
  });

  it('keeps a live agent open (it grows with nowMs) and returns the same object', () => {
    const tl = { lanes: [lane(iso(NOW - MIN))] };
    expect(settleOpenSessions(tl, NOW)).toBe(tl);
    expect(barLayout(open, { fromMs: 0, toMs: 20 * HOUR, nowMs: NOW + 10 * MIN }).width).toBeCloseTo(
      (70 / (20 * 60)) * 100,
    );
  });

  it('closes the open session at lastSeenAt once the agent is no longer live, last segment with it', () => {
    const seen = iso(NOW - 3 * MIN);
    const out = settleOpenSessions({ lanes: [lane(seen)] }, NOW);
    expect(out.lanes[0]!.sessions[0]).toMatchObject({ open: false, end: seen });
    expect(out.lanes[0]!.sessions[0]!.segments!.map((g) => g.end)).toEqual([iso(NOW - 30 * MIN), seen]);
  });

  it('closes on a stale lane and drops segments starting after the close; never ends before the start', () => {
    const out = settleOpenSessions({ lanes: [lane(iso(NOW - 40 * MIN), iso(NOW - MIN))] }, NOW);
    expect(out.lanes[0]!.sessions[0]).toMatchObject({ open: false, end: iso(NOW - 40 * MIN) });
    expect(out.lanes[0]!.sessions[0]!.segments).toHaveLength(1);
    const early = settleOpenSessions({ lanes: [lane(iso(NOW - 2 * HOUR), iso(NOW))] }, NOW);
    expect(early.lanes[0]!.sessions[0]!.end).toBe(open.start);
  });
});

describe('axisTicks', () => {
  it('picks the smallest whole-hour / whole-day step giving at most ~10 labels', () => {
    expect(tickStep(HOUR)).toBe(HOUR);
    expect(tickStep(8 * HOUR)).toBe(HOUR);
    expect(tickStep(10 * HOUR)).toBe(HOUR);
    expect(tickStep(17 * HOUR)).toBe(2 * HOUR);
    expect(tickStep(24 * HOUR)).toBe(3 * HOUR);
    expect(tickStep(3 * 24 * HOUR)).toBe(24 * HOUR);
    expect(tickStep(7 * 24 * HOUR)).toBe(24 * HOUR);
    expect(tickStep(30 * 24 * HOUR)).toBe(5 * 24 * HOUR);
    expect(tickStep(365 * 24 * HOUR)).toBe(7 * 24 * HOUR);
  });

  it('aligns ticks to local clock multiples and labels midnight with the day', () => {
    const ticks = axisTicks(local(10, 5), local(14, 5));
    expect(ticks.map((t) => t.label)).toEqual(['11:00', '12:00', '13:00', '14:00']);
    expect(ticks[0]!.left).toBeCloseTo((55 / 240) * 100, 5);

    // Today at 17:20: a 2-hour step from midnight.
    const today = axisTicks(local(0), local(17, 20));
    expect(today.map((t) => t.label)).toEqual([
      'Thu 15',
      '02:00',
      '04:00',
      '06:00',
      '08:00',
      '10:00',
      '12:00',
      '14:00',
      '16:00',
    ]);
    expect(today[0]!.left).toBe(0);

    const day = axisTicks(local(20), local(20, 0, 16));
    expect(day.map((t) => t.label)).toEqual(['21:00', 'Fri 16', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00']);
    expect(day.every((t) => t.left >= 0 && t.left <= 100)).toBe(true);

    const three = axisTicks(local(12, 0, 12), local(12, 0, 15));
    expect(three.map((t) => t.label)).toEqual(['Tue 13', 'Wed 14', 'Thu 15']);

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
    const marker = (
      h: number,
      m: number,
      kind: 'done' | 'blocked' | 'question' | 'in_review',
      taskId: string | null,
      subtaskId: string | null = null,
    ) => ({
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
    expect(sessionTaskNotes(lane, { ...s, open: true }, day.nowMs).get('t4')).toEqual({
      text: 'marked done',
      tone: 'green',
    });
  });
});

describe('sessionLabel', () => {
  it('describes span, duration and events', () => {
    const s = { start: iso(local(14, 2)), end: iso(local(14, 37)), open: false, eventCount: 12 };
    expect(sessionLabel('alice', s, local(15))).toBe('alice, 14:02-14:37 (35m), 12 events');
    expect(sessionLabel('bob', { ...s, end: s.start, eventCount: 1 }, local(15))).toBe(
      'bob, 14:02-14:02 (<1m), 1 event',
    );
    expect(sessionLabel('carol', { ...s, open: true }, local(15))).toBe('carol, 14:02-now (58m), 12 events');
    expect(formatClock(local(9, 7))).toBe('09:07');
  });
});

describe('laneState', () => {
  const now = local(15);
  it('is ui for the UI lane, else the agent state', () => {
    expect(laneState({ agentId: null, lastSeenAt: null, staleAt: null }, now)).toBe('ui');
    expect(laneState({ agentId: 'a', lastSeenAt: iso(now - MIN), staleAt: null }, now)).toBe('live');
    expect(laneState({ agentId: 'a', lastSeenAt: iso(now - 2 * HOUR), staleAt: null }, now)).toBe('idle');
    expect(laneState({ agentId: 'a', lastSeenAt: null, staleAt: null }, now)).toBe('idle');
    expect(laneState({ agentId: 'a', lastSeenAt: null, staleAt: iso(now - HOUR) }, now)).toBe('stale');
    expect(laneState({ agentId: 'a', lastSeenAt: iso(now - MIN), staleAt: iso(now - MIN) }, now)).toBe('stale');
    expect(LANE_STATE_WORD).toEqual({
      live: 'Live',
      idle: 'Idle',
      stale: 'Stale',
      ui: 'UI edits',
      waiting: 'Waiting on you',
    });
  });

  it('is waiting on a waitingOnHuman lane: ui > stale > waiting > live / idle', () => {
    const seen = iso(now - MIN);
    expect(laneState({ agentId: 'a', lastSeenAt: seen, staleAt: null, waitingOnHuman: true }, now)).toBe('waiting');
    expect(laneState({ agentId: 'a', lastSeenAt: null, staleAt: null, waitingOnHuman: true }, now)).toBe('waiting');
    expect(laneState({ agentId: 'a', lastSeenAt: seen, staleAt: iso(now - MIN), waitingOnHuman: true }, now)).toBe(
      'stale',
    );
    expect(laneState({ agentId: null, lastSeenAt: null, staleAt: null, waitingOnHuman: true }, now)).toBe('ui');
    expect(laneState({ agentId: 'a', lastSeenAt: seen, staleAt: null, waitingOnHuman: false }, now)).toBe('live');
  });
});

describe('sessionParts / partLabel', () => {
  const seg = (taskId: string | null, a: number, b: number) => ({ taskId, start: iso(a), end: iso(b), eventCount: 3 });
  const _keys = new Map([['t1', 'AWM-277']]);
  it('splits a session with 2+ segments (the last one inherits open), else nothing', () => {
    expect(sessionParts({ open: true })).toEqual([]);
    expect(sessionParts({ open: true, segments: [seg('t1', local(12), local(13))] })).toEqual([]);
    const parts = sessionParts({
      open: true,
      segments: [seg('t1', local(12), local(13)), seg(null, local(13), local(14))],
    });
    expect(parts.map((p) => p.open)).toEqual([false, true]);
    expect(
      sessionParts({ open: false, segments: [seg('t1', 0, HOUR), seg('t2', HOUR, 2 * HOUR)] }).map((p) => p.open),
    ).toEqual([false, false]);
  });

  it('folds sub-minute segments into a neighbour and falls back to one bar when only one part is left', () => {
    // 20s blip on t2 between two t1 stretches: folded, the t1 stretches join into one part, so one bar.
    const blip = [
      seg('t1', local(12), local(12, 30)),
      seg('t2', local(12, 30), local(12, 30) + 20_000),
      seg('t1', local(12, 30) + 20_000, local(13)),
    ];
    expect(sessionParts({ open: false, segments: blip })).toEqual([]);
    // every segment under a minute: nothing to split
    expect(sessionParts({ open: false, segments: [seg('t1', 0, 10_000), seg('t2', 10_000, 30_000)] })).toEqual([]);
    // short segments in between long ones keep the long parts, with the events summed
    const parts = sessionParts({
      open: false,
      segments: [
        seg('t1', local(12), local(13)),
        seg('t2', local(13), local(13) + 30_000),
        seg('t3', local(13) + 30_000, local(14)),
      ],
    });
    expect(parts.map((p) => [p.taskId, p.eventCount])).toEqual([
      ['t1', 6],
      ['t3', 3],
    ]);
    expect(parts[0]!.end).toBe(iso(local(13) + 30_000));
    expect(parts[1]!.start).toBe(iso(local(13) + 30_000));
  });

  it('keeps the growing last segment of an open session even when it just started', () => {
    const parts = sessionParts({
      open: true,
      segments: [seg('t1', local(12), local(13)), seg('t2', local(13), local(13))],
    });
    expect(parts.map((p) => [p.taskId, p.open])).toEqual([
      ['t1', false],
      ['t2', true],
    ]);
  });
});

describe('mergeShortParts', () => {
  const part = (taskId: string | null, a: number, b: number, open = false) => ({
    taskId,
    start: iso(a),
    end: iso(b),
    eventCount: 1,
    open,
  });
  it('folds into the longer neighbour (the earlier one on a tie), shortest first', () => {
    const merged = mergeShortParts([
      part('a', 0, 5 * MIN),
      part('b', 5 * MIN, 5 * MIN + 1_000),
      part('c', 5 * MIN + 1_000, 15 * MIN),
    ]);
    expect(merged.map((p) => [p.taskId, p.start, p.end, p.eventCount])).toEqual([
      ['a', iso(0), iso(5 * MIN), 1],
      ['c', iso(5 * MIN), iso(15 * MIN), 2],
    ]);
    const tie = mergeShortParts([
      part('a', 0, 2 * MIN),
      part('b', 2 * MIN, 2 * MIN + 1_000),
      part('c', 2 * MIN + 1_000, 4 * MIN + 1_000),
    ]);
    expect(tie.map((p) => p.taskId)).toEqual(['a', 'c']);
    expect(tie[0]!.end).toBe(iso(2 * MIN + 1_000));
  });

  it('folds a run of blips at the edges and leaves long parts and a lone part alone', () => {
    const merged = mergeShortParts([
      part('x', 0, 5_000),
      part('y', 5_000, 10_000),
      part('a', 10_000, 10 * MIN),
      part('b', 10 * MIN, 20 * MIN),
    ]);
    expect(merged.map((p) => [p.taskId, p.start, p.eventCount])).toEqual([
      ['a', iso(0), 3],
      ['b', iso(10 * MIN), 1],
    ]);
    expect(mergeShortParts([part('a', 0, 1_000)])).toHaveLength(1);
    expect(mergeShortParts([part('a', 0, MIN), part('b', MIN, 2 * MIN)])).toHaveLength(2);
  });
});

describe('sessionParts labels', () => {
  const seg = (taskId: string | null, a: number, b: number) => ({ taskId, start: iso(a), end: iso(b), eventCount: 3 });
  const keys = new Map([['t1', 'AWM-277']]);

  it('labels with the segment key and duration, the duration alone for null / unknown tasks', () => {
    const now = local(15);
    expect(partLabel({ ...seg('t1', local(12), local(14, 14)), open: false }, keys, now)).toBe('AWM-277 · 2h14');
    expect(partLabel({ ...seg(null, local(12), local(14, 14)), open: false }, keys, now)).toBe('2h14');
    expect(partLabel({ ...seg('zz', local(12), local(14, 14)), open: false }, keys, now)).toBe('2h14');
    // the last segment of an open session grows with the clock
    expect(partLabel({ ...seg('t1', local(14), local(14)), open: true }, keys, now)).toBe('AWM-277 · 1h00');
  });
});

describe('waiting spans', () => {
  const now = local(15);
  const w = (a: number, b: number | null) => ({
    questionId: 'q',
    taskId: 't',
    subtaskId: null,
    start: iso(a),
    end: b === null ? null : iso(b),
  });
  const sess = (a: number, b: number, open = false) => ({
    start: iso(a),
    end: iso(b),
    open,
    eventCount: 1,
    taskIds: [],
  });
  it('subtractSpans removes covered parts', () => {
    expect(
      subtractSpans({ from: 0, to: 10 }, [
        { from: 2, to: 4 },
        { from: 3, to: 6 },
        { from: 12, to: 14 },
      ]),
    ).toEqual([
      { from: 0, to: 2 },
      { from: 6, to: 10 },
    ]);
    expect(subtractSpans({ from: 0, to: 10 }, [{ from: -1, to: 11 }])).toEqual([]);
  });

  it('runs an open span to now and keeps only the parts no session covers', () => {
    expect(waitingSpans({ waiting: [w(local(13), null)] }, now)).toEqual([{ from: local(13), to: now }]);
    expect(waitingSpans({}, now)).toEqual([]);
    const lane = {
      waiting: [w(local(12), local(14)), w(local(14, 30), null)],
      sessions: [sess(local(11), local(12, 30)), sess(local(14, 45), local(15), true)],
    };
    expect(uncoveredWaiting(lane, now)).toEqual([
      { from: local(12, 30), to: local(14) },
      { from: local(14, 30), to: local(14, 45) },
    ]);
    expect(waitingLabel({ from: local(12, 30), to: local(15, 15) })).toBe('waiting on human · 2h45');
  });
});

describe('barLabel', () => {
  const s = { start: iso(local(12)), end: iso(local(14, 14)), open: false, taskIds: ['t2', 't1'] };
  const keys = new Map([
    ['t1', 'AWM-276'],
    ['t2', 'AWM-277'],
  ]);
  it('shows the most recent task key and the compact duration', () => {
    expect(barLabel(s, keys, local(15))).toBe('AWM-277 · 2h14');
    expect(barLabel({ ...s, open: true, end: iso(local(12, 30)) }, keys, local(12, 45))).toBe('AWM-277 · 45m');
  });
  it('shows only the duration without a task or a known key', () => {
    expect(barLabel({ ...s, taskIds: [] }, keys, local(15))).toBe('2h14');
    expect(barLabel({ ...s, taskIds: ['gone'] }, keys, local(15))).toBe('2h14');
    expect(barLabel({ ...s, end: s.start, taskIds: [] }, keys, local(15))).toBe('<1m');
  });
});

describe('barTone', () => {
  const now = local(15);
  const s = { start: iso(local(12)), end: iso(local(13)), open: false };
  const marker = (h: number, kind: 'done' | 'blocked' | 'question' | 'in_review', taskId: string | null = 't1') => ({
    at: iso(local(h, 30)),
    kind,
    taskId,
    subtaskId: null,
  });
  const lane = (
    markers: ReturnType<typeof marker>[],
    extra: Partial<{ agentId: string | null; staleAt: string | null }> = {},
  ) => ({
    agentId: 'a',
    lastSeenAt: iso(now - MIN),
    staleAt: null,
    markers,
    ...extra,
  });

  it('is ui on the UI lane and progress while open', () => {
    expect(barTone(lane([marker(12, 'done')], { agentId: null }), s, now)).toBe('ui');
    expect(barTone(lane([marker(12, 'done')]), { ...s, open: true }, now)).toBe('progress');
  });

  it('takes the highest-ranked marker inside the session', () => {
    expect(barTone(lane([marker(12, 'question'), marker(12, 'done')]), s, now)).toBe('done');
    expect(barTone(lane([marker(12, 'in_review')]), s, now)).toBe('done');
    expect(barTone(lane([marker(12, 'question'), marker(12, 'blocked')]), s, now)).toBe('blocked');
    expect(barTone(lane([marker(12, 'question', null)]), s, now)).toBe('waiting');
    // Markers outside the session do not count.
    expect(barTone(lane([marker(11, 'done'), marker(13, 'blocked')]), s, now)).toBe('progress');
  });

  it('falls back to blocked on a stale lane, else progress', () => {
    expect(barTone(lane([], { staleAt: iso(now - HOUR) }), s, now)).toBe('blocked');
    expect(barTone(lane([]), s, now)).toBe('progress');
  });

  it('has classes and legend labels for every tone', () => {
    expect(Object.keys(BAR_TONE_CLASSES).sort()).toEqual(Object.keys(BAR_TONE_LABELS).sort());
    expect(BAR_TONE_LABELS).toEqual({
      progress: 'In progress',
      done: 'Done',
      waiting: 'Waiting on human',
      blocked: 'Blocked',
      ui: 'UI edits',
    });
  });
});
