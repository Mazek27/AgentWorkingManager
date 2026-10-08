import type { Timeline, TimelineLane, TimelineMarkerKind, TimelineSession } from '@awm/shared';
import { formatDuration } from './metrics';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * Window choices of the timeline page (URL `?range=`, hotkeys `1`-`4`); the axis tick step grows with the range.
 * `30d` stays under the server's 31-day cap (`TIMELINE_MAX_WINDOW_MS`): only `from` is sent, `to` is the server's now.
 */
export const TIMELINE_RANGES = [
  { id: '6h', label: '6h', ms: 6 * HOUR, tickMs: HOUR },
  { id: '24h', label: '24h', ms: DAY, tickMs: 3 * HOUR },
  { id: '7d', label: '7d', ms: 7 * DAY, tickMs: DAY },
  { id: '30d', label: '30d', ms: 30 * DAY, tickMs: 5 * DAY },
] as const;
export type TimelineRange = (typeof TIMELINE_RANGES)[number]['id'];
export const DEFAULT_TIMELINE_RANGE: TimelineRange = '24h';

export function parseTimelineRange(value: string | null | undefined): TimelineRange {
  return TIMELINE_RANGES.find((r) => r.id === value)?.id ?? DEFAULT_TIMELINE_RANGE;
}

const rangeOf = (range: TimelineRange) => TIMELINE_RANGES.find((r) => r.id === range)!;

/**
 * Query string of `GET /api/projects/:id/timeline` for a range ending now. Only `from` is sent: the server's
 * `to` defaults to its own now, so live sessions come back `open`.
 */
export function timelineSearch(range: TimelineRange, now: number = Date.now()): string {
  return `?${new URLSearchParams({ from: new Date(now - rangeOf(range).ms).toISOString() })}`;
}

/** Displayed window: slides with the client clock while the response covers "up to now" (live), else fixed. */
export function chartWindow(timeline: Pick<Timeline, 'from' | 'to' | 'now'>, tickNow: number): { fromMs: number; toMs: number; nowMs: number } {
  const fromMs = Date.parse(timeline.from);
  const toMs = Date.parse(timeline.to);
  const serverNow = Date.parse(timeline.now);
  if (toMs < serverNow) return { fromMs, toMs, nowMs: serverNow };
  const shift = Math.max(0, tickNow - serverNow);
  return { fromMs: fromMs + shift, toMs: toMs + shift, nowMs: serverNow + shift };
}

/** Position of `t` in `[fromMs, toMs]` as a percentage, clamped to 0-100. */
export function toPercent(t: number, fromMs: number, toMs: number): number {
  if (!(toMs > fromMs)) return 0;
  return Math.min(100, Math.max(0, ((t - fromMs) / (toMs - fromMs)) * 100));
}

/** Effective end of a bar: an open session keeps growing up to the (client) now. */
export function sessionEnd(session: Pick<TimelineSession, 'end' | 'open'>, nowMs: number): number {
  const end = Date.parse(session.end);
  return session.open ? Math.max(end, nowMs) : end;
}

/** `left` / `width` (percent) of a bar; zero-length bars get their minimum width from CSS. */
export function barLayout(
  session: Pick<TimelineSession, 'start' | 'end' | 'open'>,
  win: { fromMs: number; toMs: number; nowMs: number },
): { left: number; width: number } {
  const left = toPercent(Date.parse(session.start), win.fromMs, win.toMs);
  const right = toPercent(sessionEnd(session, win.nowMs), win.fromMs, win.toMs);
  return { left, width: Math.max(0, right - left) };
}

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Local `HH:MM`. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local `Mon 12`. */
export function formatDay(ms: number): string {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}`;
}

/** Tick step for a window: that of the shortest range covering it (that of the longest range beyond it). */
export function tickStep(spanMs: number): number {
  return TIMELINE_RANGES.find((r) => r.ms >= spanMs)?.tickMs ?? TIMELINE_RANGES[TIMELINE_RANGES.length - 1]!.tickMs;
}

/**
 * Axis ticks inside `[fromMs, toMs]` at multiples of `tickStep(span)` in local time (local midnights for day
 * steps, every `step / DAY` days from the first one). A tick at local midnight is labelled with the day, others
 * with the clock.
 */
export function axisTicks(fromMs: number, toMs: number): Array<{ at: number; left: number; label: string }> {
  const tickMs = tickStep(toMs - fromMs);
  const start = new Date(fromMs);
  start.setHours(0, 0, 0, 0);
  const ticks: Array<{ at: number; left: number; label: string }> = [];
  const push = (at: number) => {
    if (at < fromMs || at > toMs) return;
    const d = new Date(at);
    const midnight = d.getHours() === 0 && d.getMinutes() === 0;
    ticks.push({ at, left: toPercent(at, fromMs, toMs), label: midnight ? formatDay(at) : formatClock(at) });
  };
  if (tickMs >= DAY) {
    // Calendar days (DST-safe), `tickMs / DAY` apart.
    const days = Math.max(1, Math.round(tickMs / DAY));
    for (const d = new Date(start); d.getTime() <= toMs; d.setDate(d.getDate() + days)) push(d.getTime());
  } else {
    for (const day = new Date(start); day.getTime() <= toMs; day.setDate(day.getDate() + 1)) {
      const next = new Date(day);
      next.setDate(next.getDate() + 1);
      for (let at = day.getTime(); at < next.getTime(); at += tickMs) push(at);
    }
  }
  return ticks;
}

/** Accessible label of a bar: `alice, 14:02-14:37 (35m), 12 events`. */
export function sessionLabel(name: string, session: Pick<TimelineSession, 'start' | 'end' | 'open' | 'eventCount'>, nowMs: number): string {
  const start = Date.parse(session.start);
  const end = sessionEnd(session, nowMs);
  const span = `${formatClock(start)}-${session.open ? 'now' : formatClock(end)}`;
  const events = `${session.eventCount} ${session.eventCount === 1 ? 'event' : 'events'}`;
  return `${name}, ${span} (${formatDuration(end - start)}), ${events}`;
}

/** Duration of a session (an open one up to `nowMs`). */
export function sessionDurationMs(session: Pick<TimelineSession, 'start' | 'end' | 'open'>, nowMs: number): number {
  return Math.max(0, sessionEnd(session, nowMs) - Date.parse(session.start));
}

/**
 * Lane label subline: `4 sessions · 5h 40m` (count + summed duration). The UI lane (`agentId: null`) lists only
 * the count: its "sessions" are moments of edits, not working time. No session: `No sessions`.
 */
export function laneSummary(lane: Pick<TimelineLane, 'agentId' | 'sessions'>, nowMs: number): string {
  const n = lane.sessions.length;
  if (n === 0) return 'No sessions';
  const count = `${n} ${n === 1 ? 'session' : 'sessions'}`;
  if (lane.agentId === null) return count;
  const total = lane.sessions.reduce((sum, s) => sum + sessionDurationMs(s, nowMs), 0);
  return `${count} · ${formatDuration(total)}`;
}

/** `Mon 12 14:02` for windows over a day (a clock alone would be ambiguous), else `14:02`. */
export function formatWindowTime(ms: number, win: { fromMs: number; toMs: number }): string {
  return win.toMs - win.fromMs > DAY ? `${formatDay(ms)} ${formatClock(ms)}` : formatClock(ms);
}

/**
 * Heading of the selected-session panel: `main · 12:26 to now` / `main · 12:26 to 13:38` (with the day in
 * windows over 24 h).
 */
export function sessionTitle(name: string, session: Pick<TimelineSession, 'start' | 'end' | 'open'>, win: { fromMs: number; toMs: number; nowMs: number }): string {
  const start = formatWindowTime(Date.parse(session.start), win);
  const end = session.open ? 'now' : formatWindowTime(sessionEnd(session, win.nowMs), win);
  return `${name} · ${start} to ${end}`;
}

/** Subline of the selected-session panel: `1h 12m · 23 writes · still running`. */
export function sessionSubline(session: Pick<TimelineSession, 'start' | 'end' | 'open' | 'eventCount'>, nowMs: number): string {
  const writes = `${session.eventCount} ${session.eventCount === 1 ? 'write' : 'writes'}`;
  const parts = [formatDuration(sessionDurationMs(session, nowMs)), writes];
  if (session.open) parts.push('still running');
  return parts.join(' · ');
}

export type SessionTaskNote = { text: string; tone: 'green' | 'amber' | 'purple' };

const NOTE_OF: Record<TimelineMarkerKind, SessionTaskNote> = {
  done: { text: 'marked done', tone: 'green' },
  blocked: { text: 'marked blocked', tone: 'amber' },
  question: { text: 'asked a question', tone: 'purple' },
};
const NOTE_RANK: Record<TimelineMarkerKind, number> = { done: 3, blocked: 2, question: 1 };

/**
 * Right-hand notes of the "Tasks touched" list: what the lane's markers inside the session say about each task
 * (`marked done` > `marked blocked` / `subtask blocked` > `asked a question` when a task has several).
 */
export function sessionTaskNotes(
  lane: Pick<TimelineLane, 'markers'>,
  session: Pick<TimelineSession, 'start' | 'end' | 'open'>,
  nowMs: number,
): Map<string, SessionTaskNote> {
  const startMs = Date.parse(session.start);
  const endMs = sessionEnd(session, nowMs);
  const out = new Map<string, SessionTaskNote & { rank: number }>();
  for (const m of lane.markers) {
    if (!m.taskId) continue;
    const at = Date.parse(m.at);
    if (at < startMs || at > endMs) continue;
    const rank = NOTE_RANK[m.kind];
    const prev = out.get(m.taskId);
    if (prev && prev.rank >= rank) continue;
    const note = m.kind === 'blocked' && m.subtaskId ? { text: 'subtask blocked', tone: 'amber' as const } : NOTE_OF[m.kind];
    out.set(m.taskId, { ...note, rank });
  }
  return new Map([...out].map(([id, { text, tone }]) => [id, { text, tone }]));
}

export const MARKER_LABELS: Record<TimelineMarkerKind, string> = {
  done: 'Done',
  blocked: 'Blocked',
  question: 'Question asked',
};

/** Marker colours (design tokens, theme-aware; same hues as the status chips and agent dots). */
export const MARKER_CLASSES: Record<TimelineMarkerKind, string> = {
  done: 'bg-green',
  blocked: 'bg-amber',
  question: 'bg-purple',
};
