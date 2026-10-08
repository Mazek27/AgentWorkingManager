import type { Timeline, TimelineMarkerKind, TimelineSession } from '@awm/shared';
import { formatDuration } from './metrics';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Window choices of the timeline page (URL `?range=`); the axis tick step grows with the range. */
export const TIMELINE_RANGES = [
  { id: '1h', label: '1 h', ms: HOUR, tickMs: 10 * MIN },
  { id: '6h', label: '6 h', ms: 6 * HOUR, tickMs: HOUR },
  { id: '24h', label: '24 h', ms: DAY, tickMs: 3 * HOUR },
  { id: '7d', label: '7 d', ms: 7 * DAY, tickMs: DAY },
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

/** Tick step for a window: that of the shortest range covering it (daily beyond 7 days). */
export function tickStep(spanMs: number): number {
  return TIMELINE_RANGES.find((r) => r.ms >= spanMs)?.tickMs ?? DAY;
}

/**
 * Axis ticks inside `[fromMs, toMs]` at multiples of `tickStep(span)` in local time (midnights for days).
 * A tick at local midnight is labelled with the day, others with the clock.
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
    // Calendar days (DST-safe).
    for (const d = new Date(start); d.getTime() <= toMs; d.setDate(d.getDate() + 1)) push(d.getTime());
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

export const MARKER_LABELS: Record<TimelineMarkerKind, string> = {
  done: 'Done',
  blocked: 'Blocked',
  question: 'Question asked',
};

/** Marker colours (theme-aware via the `.dark` class; same palette as the status badges). */
export const MARKER_CLASSES: Record<TimelineMarkerKind, string> = {
  done: 'bg-emerald-500 dark:bg-emerald-400',
  blocked: 'bg-amber-500 dark:bg-amber-400',
  question: 'bg-violet-500 dark:bg-violet-400',
};
