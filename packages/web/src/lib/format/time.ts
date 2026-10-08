/** Relative and clock-time formatters (all local time). */

const DAY = 24 * 60 * 60 * 1000;

/** `just now`, `42s ago`, `4m ago`, `3h ago`, `2d ago`, then the local date (30 days and older); `''` for a bad date. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

/**
 * Overview / agent-line age: `now` under a minute, then `timeAgo` without ` ago` (`4m`, `3h`, `2d`).
 * Unlike `compactAgo` it never shows seconds (10-59 s is `now`, not `42s`).
 */
export function shortAgo(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  if (now - t < 60_000) return 'now';
  return timeAgo(iso, now).replace(/ ago$/, '');
}

/**
 * Inbox list-row age: `timeAgo` without ` ago`, `now` for `just now` (under 10 s). Unlike `shortAgo` it keeps
 * seconds (`42s`) between 10 and 59 s.
 */
export function compactAgo(iso: string, now: number = Date.now()): string {
  const t = timeAgo(iso, now);
  return t === 'just now' ? 'now' : t.replace(/ ago$/, '');
}

/** Absolute local date and time (the tooltip of a relative time). */
export function absoluteTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

/** Local time of day (`toLocaleTimeString`, e.g. the next delivery attempt). */
export function localClockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString();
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

/** `Mon 12 14:02` for windows over a day (a clock alone would be ambiguous), else `14:02`. */
export function formatWindowTime(ms: number, win: { fromMs: number; toMs: number }): string {
  return win.toMs - win.fromMs > DAY ? `${formatDay(ms)} ${formatClock(ms)}` : formatClock(ms);
}
