import type { Timeline, TimelineLane, TimelineMarkerKind, TimelineSession } from '@awm/shared';
import { agentState } from '@/lib/agents/agents';
import {
  countLabel,
  formatClock,
  formatCompactDuration,
  formatDay,
  formatDuration,
  formatWindowTime,
} from '@/lib/format';

/** The displayed window of the chart (`chartWindow`): epoch ms bounds plus the clock the bars run up to. */
export type Win = { fromMs: number; toMs: number; nowMs: number };
/** Selected bar: lane key (agent id, `ui`) + session start, so a refetch that reorders lanes keeps it. */
export type ActiveSession = { lane: string; session: string; pinned: boolean };

/** Stable key of a lane: the agent id, `ui` for the UI pseudo agent. */
export const laneKey = (lane: Pick<TimelineLane, 'agentId'>): string => lane.agentId ?? 'ui';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * Window choices of the timeline page (URL `?range=`, SegmentedControl `label` / `tip`). `today` runs from the
 * local midnight of now to now (`ms: null`, length varies), the others are fixed lengths ending now.
 * `30d` stays under the server's 31-day cap (`TIMELINE_MAX_WINDOW_MS`): only `from` is sent, `to` is the server's now.
 */
export const TIMELINE_RANGES = [
  { id: 'today', label: 'Today', tip: 'Since midnight', ms: null },
  { id: '3d', label: '3d', tip: 'Last 3 days', ms: 3 * DAY },
  { id: '7d', label: '7d', tip: 'Last 7 days', ms: 7 * DAY },
  { id: '30d', label: '30d', tip: 'Last 30 days', ms: 30 * DAY },
] as const;
export type TimelineRange = (typeof TIMELINE_RANGES)[number]['id'];
export const DEFAULT_TIMELINE_RANGE: TimelineRange = 'today';

/** Range from the URL; unknown and retired values (`6h`, `24h`) fall back to the default. */
export function parseTimelineRange(value: string | null | undefined): TimelineRange {
  return TIMELINE_RANGES.find((r) => r.id === value)?.id ?? DEFAULT_TIMELINE_RANGE;
}

/** Start (epoch ms) of a range ending at `now`: local midnight of `now` for `today`. */
export function rangeFromMs(range: TimelineRange, now: number = Date.now()): number {
  const ms = TIMELINE_RANGES.find((r) => r.id === range)?.ms ?? null;
  if (ms !== null) return now - ms;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.getTime();
}

/**
 * Query string of `GET /api/projects/:id/timeline` for a range ending now. Only `from` is sent: the server's
 * `to` defaults to its own now, so live sessions come back `open`.
 */
export function timelineSearch(range: TimelineRange, now: number = Date.now()): string {
  return `?${new URLSearchParams({ from: new Date(rangeFromMs(range, now)).toISOString() })}`;
}

/** Displayed window: slides with the client clock while the response covers "up to now" (live), else fixed. */
export function chartWindow(timeline: Pick<Timeline, 'from' | 'to' | 'now'>, tickNow: number): Win {
  const fromMs = Date.parse(timeline.from);
  const toMs = Date.parse(timeline.to);
  const serverNow = Date.parse(timeline.now);
  if (toMs < serverNow) return { fromMs, toMs, nowMs: serverNow };
  const shift = Math.max(0, tickNow - serverNow);
  return { fromMs: fromMs + shift, toMs: toMs + shift, nowMs: serverNow + shift };
}

/**
 * The timeline as the client clock sees it at `nowMs`, between refetches (heartbeats do not refetch it): an open
 * session grows with the page's tick while its agent stays live (`lastSeenAt` is kept fresh from the agent lists,
 * `api/patchAgents.ts`). Once the agent is no longer live (stale, or not seen within AGENT_LIVE_WINDOW_MS) the
 * session closes at the agent's `lastSeenAt` (never before its start), its last segment with it, as a refetch would
 * return it. Unchanged lanes and the timeline itself keep their reference.
 */
export function settleOpenSessions<T extends Pick<Timeline, 'lanes'>>(timeline: T, nowMs: number): T {
  let lanes: TimelineLane[] | null = null;
  timeline.lanes.forEach((lane, i) => {
    const last = lane.sessions.at(-1);
    if (!last?.open || lane.agentId === null) return;
    if (lane.lastSeenAt && agentState({ lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt }, nowMs) === 'live') return;
    const startMs = Date.parse(last.start);
    const endMs = Math.max(startMs, lane.lastSeenAt ? Date.parse(lane.lastSeenAt) : startMs);
    const end = new Date(endMs).toISOString();
    const segments = last.segments
      ?.filter((g, j) => j === 0 || Date.parse(g.start) <= endMs)
      .map((g, j, kept) => (j === kept.length - 1 ? { ...g, end } : g));
    const closed: TimelineSession = { ...last, end, open: false, ...(segments ? { segments } : {}) };
    (lanes ??= [...timeline.lanes])[i] = { ...lane, sessions: [...lane.sessions.slice(0, -1), closed] };
  });
  return lanes ? { ...timeline, lanes } : timeline;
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
  win: Win,
): { left: number; width: number } {
  const left = toPercent(Date.parse(session.start), win.fromMs, win.toMs);
  const right = toPercent(sessionEnd(session, win.nowMs), win.fromMs, win.toMs);
  return { left, width: Math.max(0, right - left) };
}

/** Hour steps (they divide a day, so ticks repeat at the same clock times) then calendar-day steps. */
const TICK_STEPS = [HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR, DAY, 2 * DAY, 5 * DAY, 7 * DAY];
/** At most about this many axis labels. */
const MAX_TICKS = 10;

/** Tick step for a window: the smallest step giving at most MAX_TICKS intervals (the largest step beyond). */
export function tickStep(spanMs: number): number {
  return TICK_STEPS.find((step) => spanMs / step <= MAX_TICKS) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
}

/**
 * Axis labels inside `[fromMs, toMs]` (spread evenly, no tick lines) at multiples of `tickStep(span)` in local
 * time (local midnights for day steps, every `step / DAY` days from the first one). A tick at local midnight is
 * labelled with the day, others with the clock.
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
export function sessionLabel(
  name: string,
  session: Pick<TimelineSession, 'start' | 'end' | 'open' | 'eventCount'>,
  nowMs: number,
): string {
  const start = Date.parse(session.start);
  const end = sessionEnd(session, nowMs);
  const span = `${formatClock(start)}-${session.open ? 'now' : formatClock(end)}`;
  const events = countLabel(session.eventCount, 'event');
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
  const count = countLabel(n, 'session');
  if (lane.agentId === null) return count;
  const total = lane.sessions.reduce((sum, s) => sum + sessionDurationMs(s, nowMs), 0);
  return `${count} · ${formatDuration(total)}`;
}

/**
 * Heading of the selected-session panel: `main · 12:26 to now` / `main · 12:26 to 13:38` (with the day in
 * windows over 24 h).
 */
export function sessionTitle(name: string, session: Pick<TimelineSession, 'start' | 'end' | 'open'>, win: Win): string {
  const start = formatWindowTime(Date.parse(session.start), win);
  const end = session.open ? 'now' : formatWindowTime(sessionEnd(session, win.nowMs), win);
  return `${name} · ${start} to ${end}`;
}

/** Subline of the selected-session panel: `1h 12m · 23 writes · still running`. */
export function sessionSubline(
  session: Pick<TimelineSession, 'start' | 'end' | 'open' | 'eventCount'>,
  nowMs: number,
): string {
  const writes = countLabel(session.eventCount, 'write');
  const parts = [formatDuration(sessionDurationMs(session, nowMs)), writes];
  if (session.open) parts.push('still running');
  return parts.join(' · ');
}

export type SessionTaskNote = { text: string; tone: 'green' | 'amber' | 'purple' };

const NOTE_OF: Record<TimelineMarkerKind, SessionTaskNote> = {
  done: { text: 'marked done', tone: 'green' },
  blocked: { text: 'marked blocked', tone: 'amber' },
  question: { text: 'asked a question', tone: 'purple' },
  in_review: { text: 'ready for review', tone: 'purple' },
};
const NOTE_RANK: Record<TimelineMarkerKind, number> = { done: 4, in_review: 3, blocked: 2, question: 1 };

/**
 * Right-hand notes of the "Tasks touched" list: what the lane's markers inside the session say about each task
 * (`marked done` > `ready for review` > `marked blocked` / `subtask blocked` > `asked a question` when a task has several).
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
    const note =
      m.kind === 'blocked' && m.subtaskId ? { text: 'subtask blocked', tone: 'amber' as const } : NOTE_OF[m.kind];
    out.set(m.taskId, { ...note, rank });
  }
  return new Map([...out].map(([id, { text, tone }]) => [id, { text, tone }]));
}

export type LaneState = 'live' | 'idle' | 'stale' | 'ui' | 'waiting';

/**
 * Lane dot state: `ui` for the UI pseudo agent, else `stale`, `waiting` (an open question blocks the lane's agent,
 * `waitingOnHuman`) or the agent's live / idle state (no `lastSeenAt`: idle). Precedence: ui > stale > waiting > live / idle.
 */
export function laneState(
  lane: Pick<TimelineLane, 'agentId' | 'lastSeenAt' | 'staleAt'> & { waitingOnHuman?: boolean },
  nowMs: number,
): LaneState {
  if (lane.agentId === null) return 'ui';
  if (lane.staleAt) return 'stale';
  if (lane.waitingOnHuman) return 'waiting';
  if (!lane.lastSeenAt) return 'idle';
  return agentState({ lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt }, nowMs);
}

/** Word next to the lane dot. */
export const LANE_STATE_WORD: Record<LaneState, string> = {
  live: 'Live',
  idle: 'Idle',
  stale: 'Stale',
  ui: 'UI edits',
  waiting: 'Waiting on you',
};

/** A time span in epoch ms. */
export type Span = { from: number; to: number };

/** `base` minus the `cuts` (any order, may overlap): the remaining pieces, oldest first, empty pieces dropped. */
export function subtractSpans(base: Span, cuts: readonly Span[]): Span[] {
  const out: Span[] = [];
  let at = base.from;
  for (const c of [...cuts].sort((a, b) => a.from - b.from)) {
    if (c.to <= at) continue;
    if (c.from >= base.to) break;
    if (c.from > at) out.push({ from: at, to: c.from });
    at = Math.max(at, c.to);
  }
  if (at < base.to) out.push({ from: at, to: base.to });
  return out;
}

/** Waiting spans of a lane as epoch ms (an open one runs to `nowMs`). */
export function waitingSpans(lane: Pick<TimelineLane, 'waiting'>, nowMs: number): Span[] {
  return (lane.waiting ?? [])
    .map((w) => ({ from: Date.parse(w.start), to: w.end ? Date.parse(w.end) : Math.max(Date.parse(w.start), nowMs) }))
    .filter((w) => w.to > w.from);
}

/** The parts of the lane's waiting spans no session bar covers (those get a purple bar; sessions keep their own). */
export function uncoveredWaiting(lane: Pick<TimelineLane, 'waiting' | 'sessions'>, nowMs: number): Span[] {
  const covered = lane.sessions.map((s) => ({ from: Date.parse(s.start), to: sessionEnd(s, nowMs) }));
  return waitingSpans(lane, nowMs).flatMap((w) => subtractSpans(w, covered));
}

/** Text inside a waiting bar: `waiting on human · 2h45`. */
export function waitingLabel(span: Span): string {
  return `waiting on human · ${formatCompactDuration(span.to - span.from)}`;
}

/** A bar part of a session: one of its per-task segments (the last grows with an open session). */
export type BarPart = Pick<TimelineSession, 'start' | 'end' | 'open' | 'eventCount'> & { taskId: string | null };

/** Segments shorter than this are folded into a neighbour (`mergeShortParts`): they would draw as untexted slivers. */
export const MIN_SEGMENT_MS = MIN;

/** Joins two adjacent parts into one that keeps `into`'s task (span over both, events summed, open if either is). */
function joinParts(into: BarPart, other: BarPart): BarPart {
  const a = Date.parse(into.start) <= Date.parse(other.start) ? into : other;
  const b = a === into ? other : into;
  return {
    taskId: into.taskId,
    start: a.start,
    end: b.end,
    open: a.open || b.open,
    eventCount: a.eventCount + b.eventCount,
  };
}

/** Joins neighbours on the same task (left after a merge removed what stood between them). */
function coalesceSameTask(parts: BarPart[]): BarPart[] {
  const out: BarPart[] = [];
  for (const p of parts) {
    const prev = out[out.length - 1];
    if (prev && prev.taskId === p.taskId) out[out.length - 1] = joinParts(prev, p);
    else out.push(p);
  }
  return out;
}

/**
 * Folds parts shorter than `minMs` into a neighbour, shortest first: each goes into the longer of its two neighbours
 * (the earlier one on a tie) and takes its task, then neighbours on the same task are joined. The growing last part
 * of an open session is never folded (it is the task being worked on now). Parts are in order and tile the session.
 */
export function mergeShortParts(parts: readonly BarPart[], minMs: number = MIN_SEGMENT_MS): BarPart[] {
  const length = (p: BarPart) => (p.open ? Infinity : Date.parse(p.end) - Date.parse(p.start));
  let out = coalesceSameTask([...parts]);
  while (out.length > 1) {
    let shortest = -1;
    for (let i = 0; i < out.length; i++) {
      const len = length(out[i]!);
      if (len < minMs && (shortest < 0 || len < length(out[shortest]!))) shortest = i;
    }
    if (shortest < 0) break;
    const prev = out[shortest - 1];
    const next = out[shortest + 1];
    const intoPrev = prev !== undefined && (next === undefined || length(prev) >= length(next));
    const at = intoPrev ? shortest - 1 : shortest + 1;
    const joined = joinParts(out[at]!, out[shortest]!);
    out = coalesceSameTask(out.map((p, i) => (i === at ? joined : p)).filter((_, i) => i !== shortest));
  }
  return out;
}

/**
 * Per-task parts of a session to draw as separate bars: its `segments` (the last one is `open` with the session)
 * with the ones under `MIN_SEGMENT_MS` folded into a neighbour (`mergeShortParts`), when 2 or more remain; else an
 * empty list (draw the single session bar).
 */
export function sessionParts(session: Pick<TimelineSession, 'open' | 'segments'>): BarPart[] {
  const segs = session.segments ?? [];
  if (segs.length < 2) return [];
  const parts = mergeShortParts(segs.map((g, i) => ({ ...g, open: session.open && i === segs.length - 1 })));
  return parts.length < 2 ? [] : parts;
}

/** Text inside a segment bar: `AWM-277 · 2h14`, only the duration for `taskId: null` or an unknown key. */
export function partLabel(part: BarPart, keys: ReadonlyMap<string, string>, nowMs: number): string {
  const duration = formatCompactDuration(sessionDurationMs(part, nowMs));
  const key = part.taskId ? keys.get(part.taskId) : undefined;
  return key ? `${key} · ${duration}` : duration;
}

/**
 * Text inside a bar: `AWM-277 · 2h14` (key of the most recent task touched + compact duration), only the duration
 * when the session touched no task or its key is unknown.
 */
export function barLabel(
  session: Pick<TimelineSession, 'start' | 'end' | 'open' | 'taskIds'>,
  keys: ReadonlyMap<string, string>,
  nowMs: number,
): string {
  const duration = formatCompactDuration(sessionDurationMs(session, nowMs));
  const taskId = session.taskIds[0];
  const key = taskId ? keys.get(taskId) : undefined;
  return key ? `${key} · ${duration}` : duration;
}

export type BarTone = 'progress' | 'done' | 'waiting' | 'blocked' | 'ui';

const TONE_OF_MARKER: Record<TimelineMarkerKind, BarTone> = {
  done: 'done',
  in_review: 'done',
  blocked: 'blocked',
  question: 'waiting',
};

/**
 * Colour of a bar: `ui` on the UI lane, `progress` while open; a closed one takes the highest-ranked marker of the
 * lane inside it (NOTE_RANK: done > in review > blocked > question), else `blocked` on a stale lane, else `progress`.
 */
export function barTone(
  lane: Pick<TimelineLane, 'agentId' | 'lastSeenAt' | 'staleAt' | 'markers'> & { waitingOnHuman?: boolean },
  session: Pick<TimelineSession, 'start' | 'end' | 'open'>,
  nowMs: number,
): BarTone {
  if (lane.agentId === null) return 'ui';
  if (session.open) return 'progress';
  const startMs = Date.parse(session.start);
  const endMs = sessionEnd(session, nowMs);
  let best: TimelineMarkerKind | null = null;
  for (const m of lane.markers) {
    const at = Date.parse(m.at);
    if (at < startMs || at > endMs) continue;
    if (best === null || NOTE_RANK[m.kind] > NOTE_RANK[best]) best = m.kind;
  }
  if (best) return TONE_OF_MARKER[best];
  // Waiting spans never recolour a session bar (they get their own purple bars); the `question` marker rule covers it.
  return laneState(lane, nowMs) === 'stale' ? 'blocked' : 'progress';
}

/** Bar fill + text per tone (design tokens, theme-aware). */
export const BAR_TONE_CLASSES: Record<BarTone, string> = {
  progress: 'bg-accent-chip text-accent-text',
  done: 'bg-green-chip text-green-text',
  waiting: 'bg-purple-chip text-purple-text',
  blocked: 'bg-amber-chip text-amber-text',
  ui: 'bg-chip text-muted',
};

/** Legend wording per tone. */
export const BAR_TONE_LABELS: Record<BarTone, string> = {
  progress: 'In progress',
  done: 'Done',
  waiting: 'Waiting on human',
  blocked: 'Blocked',
  ui: 'UI edits',
};

export const MARKER_LABELS: Record<TimelineMarkerKind, string> = {
  done: 'Done',
  blocked: 'Blocked',
  question: 'Question asked',
  in_review: 'Ready for review',
};

/** Marker colours (design tokens, theme-aware; same hues as the status chips and agent dots). */
export const MARKER_CLASSES: Record<TimelineMarkerKind, string> = {
  done: 'bg-green',
  blocked: 'bg-amber',
  question: 'bg-purple',
  in_review: 'bg-purple-deep',
};
