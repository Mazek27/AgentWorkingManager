import {
  AGENT_LIVE_WINDOW_MS,
  type Effort,
  METRICS_UI_AGENT_NAME,
  type QuestionStatus,
  TIMELINE_MAX_ROWS,
  TIMELINE_SESSION_SEGMENTS_MAX,
  type Timeline,
  type TimelineLane,
  type TimelineMarker,
  type TimelineMarkerKind,
  type TimelineSegment,
  type TimelineSessionEffort,
  type TimelineWaiting,
} from '@awm/shared';
import { and, desc, eq, gte, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { activity, agents, questions, subtasks, tasks } from '../db/schema.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { actorKey, buildSessions, isActorActivity, type SessionRow, type SessionSegment } from './sessions.js';

/** One activity row as `buildTimeline` needs it (ordered by `createdAt`, then insertion). */
export interface TimelineRow extends SessionRow {
  subtaskId: string | null;
}

export interface TimelineAgent {
  id: string;
  name: string;
  lastSeenAt: string;
  staleAt: string | null;
}

/** A question as `buildTimeline` needs it (only those asked by an agent matter). */
export interface TimelineQuestion {
  id: string;
  taskId: string;
  subtaskId: string | null;
  askedByAgentId: string | null;
  status: QuestionStatus;
  createdAt: string;
  answeredAt: string | null;
  updatedAt: string;
}

/** Inputs besides the activity rows; both default to none. */
export interface TimelineExtras {
  /** Measured efforts of live subtasks (of live tasks) of the project, `measuredAt` in `[from - gapMs, to]`. */
  efforts?: readonly Effort[];
  /** Questions of the project asked by agents: open ones plus those whose span overlaps the window. */
  questions?: readonly TimelineQuestion[];
}

export interface TimelineOptions {
  projectId: string;
  /** Window (ISO). */
  from: string;
  to: string;
  /** Current time (ms): reported as `now`, caps open sessions and decides liveness. */
  now: number;
  gapMs: number;
  truncated: boolean;
}

/** Marker kind of a row, or null (CONTRACT "Session timeline"). */
function markerKind(row: TimelineRow): TimelineMarkerKind | null {
  const to = row.payload.to;
  if (row.type === 'task.status_changed' && !row.subtaskId)
    return to === 'done' || to === 'blocked' || to === 'in_review' ? to : null;
  if (row.type === 'subtask.status_changed') return to === 'blocked' ? 'blocked' : null;
  if (row.type === 'question.asked') return 'question';
  return null;
}

/**
 * The segments of one session clipped to `[start, end]` (the clipped, possibly extended session): the segment in effect
 * at `start` starts there, each ends where the next starts, the last at `end`; over TIMELINE_SESSION_SEGMENTS_MAX the
 * older ones fold into one leading `taskId: null` segment.
 */
export function clipSegments(segments: readonly SessionSegment[], start: number, end: number): TimelineSegment[] {
  let first = 0;
  for (let i = 0; i < segments.length; i++) if (segments[i]!.start <= start) first = i;
  const kept = segments.slice(first).filter((s) => s.start <= end);
  if (kept.length === 0) return [];
  let spans = kept.map((s, i) => ({
    taskId: s.taskId,
    start: Math.max(s.start, start),
    end: i + 1 < kept.length ? Math.max(s.start, start, kept[i + 1]!.start) : end,
    eventCount: s.eventCount,
  }));
  if (spans.length > TIMELINE_SESSION_SEGMENTS_MAX) {
    const folded = spans.slice(0, spans.length - (TIMELINE_SESSION_SEGMENTS_MAX - 1));
    spans = [
      {
        taskId: null,
        start: folded[0]!.start,
        end: folded.at(-1)!.end,
        eventCount: folded.reduce((n, s) => n + s.eventCount, 0),
      },
      ...spans.slice(folded.length),
    ];
  }
  return spans.map((s) => ({
    taskId: s.taskId,
    start: new Date(s.start).toISOString(),
    end: new Date(s.end).toISOString(),
    eventCount: s.eventCount,
  }));
}

/** Sums the efforts of one session (CONTRACT "Session timeline", Effort); null for none. */
export function sumEffort(efforts: readonly Effort[]): TimelineSessionEffort | null {
  if (efforts.length === 0) return null;
  const out: TimelineSessionEffort = {
    steps: 0,
    seconds: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    model: null,
  };
  const byModel = new Map<string, number>();
  for (const e of efforts) {
    out.steps++;
    out.seconds += e.seconds;
    out.inputTokens += e.inputTokens ?? 0;
    out.outputTokens += e.outputTokens ?? 0;
    out.cacheReadTokens += e.cacheReadTokens ?? 0;
    if (e.model) byModel.set(e.model, (byModel.get(e.model) ?? 0) + (e.outputTokens ?? 0));
  }
  let best = -1;
  for (const [model, tokens] of byModel) {
    if (tokens > best) {
      best = tokens;
      out.model = model;
    }
  }
  return out;
}

/** Waiting span of an agent's question, clipped to the window; null when it does not overlap it. */
function waitingSpan(q: TimelineQuestion, fromMs: number, toMs: number, now: number): TimelineWaiting | null {
  const start = Date.parse(q.createdAt);
  const closed =
    q.status === 'answered' ? (q.answeredAt ?? q.updatedAt) : q.status === 'cancelled' ? q.updatedAt : null;
  const endMs = closed === null ? null : Date.parse(closed);
  if (start > toMs || (endMs !== null && endMs < fromMs)) return null;
  const clippedStart = Math.max(start, fromMs);
  // Open and the window reaches now: no end (the UI runs it to now); a window ending before now cuts it at `to`.
  const end = endMs === null ? (toMs >= now ? null : toMs) : Math.max(clippedStart, Math.min(endMs, toMs));
  return {
    questionId: q.id,
    taskId: q.taskId,
    subtaskId: q.subtaskId,
    start: new Date(clippedStart).toISOString(),
    end: end === null ? null : new Date(end).toISOString(),
  };
}

/**
 * Pure timeline computation: per-actor sessions (shared rule of `buildSessions`, gap `gapMs`) clipped to the
 * window with their per-task segments and measured effort, markers, waiting-on-human spans, liveness and lane order.
 * No DB, no clock.
 */
export function buildTimeline(
  rows: readonly TimelineRow[],
  agentList: readonly TimelineAgent[],
  opts: TimelineOptions,
  extras: TimelineExtras = {},
): Timeline {
  const fromMs = Date.parse(opts.from);
  const toMs = Date.parse(opts.to);
  const { now, gapMs } = opts;
  const agentById = new Map(agentList.map((a) => [a.id, a]));
  const seenMs = (a: TimelineAgent | undefined) => {
    const t = a ? Date.parse(a.lastSeenAt) : NaN;
    return Number.isNaN(t) ? undefined : t;
  };

  const actors = buildSessions(rows, { gapMs, now, lastSeenAt: (id) => seenMs(agentById.get(id)) });

  const markers = new Map<string, TimelineMarker[]>();
  for (const row of rows) {
    if (!isActorActivity(row)) continue;
    const kind = markerKind(row);
    if (!kind) continue;
    const at = Date.parse(row.createdAt);
    if (at < fromMs || at > toMs) continue;
    const key = actorKey(row.agentId);
    const list = markers.get(key) ?? [];
    list.push({ at: new Date(at).toISOString(), kind, taskId: row.taskId, subtaskId: row.subtaskId });
    markers.set(key, list);
  }

  // Waiting spans and open questions per asking agent (UI-asked questions are ignored).
  const waiting = new Map<string, TimelineWaiting[]>();
  const waitingNow = new Set<string>();
  const questionList = [...(extras.questions ?? [])].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const q of questionList) {
    if (!q.askedByAgentId) continue;
    if (q.status === 'open') waitingNow.add(q.askedByAgentId);
    const span = waitingSpan(q, fromMs, toMs, now);
    if (!span) continue;
    const list = waiting.get(q.askedByAgentId) ?? [];
    list.push(span);
    waiting.set(q.askedByAgentId, list);
  }

  // Efforts per agent lane (`effort.agentId`; null = the UI lane).
  const effortsByActor = new Map<string, Effort[]>();
  for (const e of extras.efforts ?? []) {
    const key = actorKey(e.agentId);
    const list = effortsByActor.get(key) ?? [];
    list.push(e);
    effortsByActor.set(key, list);
  }

  interface Built {
    lane: TimelineLane;
    open: boolean;
    lastEnd: number;
  }
  const built: Built[] = [];
  const laneFor = (agentId: string | null, fallbackName: string | null): Built => {
    const agent = agentId ? agentById.get(agentId) : undefined;
    const seen = seenMs(agent);
    const lane: TimelineLane = {
      agentId,
      name: agentId ? (agent?.name ?? fallbackName ?? agentId) : METRICS_UI_AGENT_NAME,
      live: seen !== undefined && now - seen < AGENT_LIVE_WINDOW_MS,
      lastSeenAt: agent?.lastSeenAt ?? null,
      staleAt: agent?.staleAt ?? null,
      eventCount: 0,
      sessions: [],
      markers: markers.get(actorKey(agentId)) ?? [],
      waiting: agentId ? (waiting.get(agentId) ?? []) : [],
      waitingOnHuman: agentId ? waitingNow.has(agentId) : false,
    };
    return { lane, open: false, lastEnd: -Infinity };
  };
  const seenInWindow = (agentId: string | null) => {
    const seen = agentId ? seenMs(agentById.get(agentId)) : undefined;
    return seen !== undefined && seen >= fromMs && seen <= toMs;
  };

  const done = new Set<string>();
  for (const [key, actor] of actors) {
    done.add(key);
    const b = laneFor(actor.agentId, actor.name);
    const clipped = actor.sessions
      .filter((s) => s.end >= fromMs && s.start <= toMs)
      .map((s) => ({
        ...s,
        rawStart: s.start,
        rawEnd: s.end,
        start: Math.max(s.start, fromMs),
        end: Math.max(Math.max(s.start, fromMs), Math.min(s.end, toMs)),
      }));
    const last = clipped.at(-1);
    if (last && b.lane.live && toMs >= now && last.end >= now - gapMs) {
      last.end = Math.max(last.end, now);
      last.rawEnd = Math.max(last.rawEnd, now);
      b.open = true;
    }
    // An effort belongs to the latest session started at or before its measuredAt that it falls in `[start, end + gap)`.
    const sessionEfforts = clipped.map((): Effort[] => []);
    for (const e of effortsByActor.get(key) ?? []) {
      const t = Date.parse(e.measuredAt);
      for (let i = clipped.length - 1; i >= 0; i--) {
        const s = clipped[i]!;
        if (s.rawStart > t) continue;
        if (t < s.rawEnd + gapMs) sessionEfforts[i]!.push(e);
        break;
      }
    }
    b.lane.sessions = clipped.map((s, i) => ({
      start: new Date(s.start).toISOString(),
      end: new Date(s.end).toISOString(),
      open: b.open && i === clipped.length - 1,
      eventCount: s.eventCount,
      taskIds: s.taskIds,
      segments: clipSegments(s.segments, s.start, s.end),
      effort: sumEffort(sessionEfforts[i]!),
    }));
    b.lane.eventCount = clipped.reduce((n, s) => n + s.eventCount, 0);
    b.lastEnd = last?.end ?? -Infinity;
    // An actor with only sweep rows is shown like a silent agent: only when seen in the window.
    if (
      clipped.length === 0 &&
      b.lane.markers.length === 0 &&
      b.lane.waiting!.length === 0 &&
      !seenInWindow(actor.agentId)
    )
      continue;
    built.push(b);
  }
  // Agents seen in the window that wrote nothing (read-only calls are not activity), or only waiting on a question.
  for (const agent of agentList) {
    if (done.has(actorKey(agent.id)) || (!seenInWindow(agent.id) && !waiting.has(agent.id))) continue;
    done.add(actorKey(agent.id));
    built.push(laneFor(agent.id, agent.name));
  }
  for (const agentId of waiting.keys()) {
    if (done.has(actorKey(agentId))) continue;
    built.push(laneFor(agentId, null));
  }

  built.sort((a, b) => {
    const ui = Number(a.lane.agentId === null) - Number(b.lane.agentId === null);
    if (ui !== 0) return ui;
    if (a.open !== b.open) return a.open ? -1 : 1;
    if (a.lastEnd !== b.lastEnd) return b.lastEnd - a.lastEnd;
    return a.lane.name.localeCompare(b.lane.name);
  });

  return {
    projectId: opts.projectId,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    now: new Date(now).toISOString(),
    gapMs,
    truncated: opts.truncated,
    lanes: built.map((b) => b.lane),
  };
}

export interface TimelineWindow {
  /** Resolved window (ISO; see `resolveTimelineWindow`). */
  from: string;
  to: string;
  gapMs: number;
}

export type TimelineService = ReturnType<typeof createTimelineService>;

/** Read-only session timeline (CONTRACT "Session timeline"): no activity rows, no events. */
export function createTimelineService(ctx: ServiceContext, deps: { projects: ProjectsService }) {
  const { db } = ctx;

  function get(projectId: string, window: TimelineWindow, nowMs: number = Date.now()): Timeline {
    const from = new Date(window.from).toISOString();
    const to = new Date(window.to).toISOString();
    const { rows, agentRows, efforts, questionRows } = db.$client.transaction(() => {
      deps.projects.mustGet(projectId);
      // Newest first so the cap keeps the newest rows; one extra row tells whether the window was truncated.
      const rows = db
        .select({
          type: activity.type,
          taskId: activity.taskId,
          subtaskId: activity.subtaskId,
          agentId: activity.agentId,
          agentName: activity.agentName,
          payload: activity.payload,
          createdAt: activity.createdAt,
        })
        .from(activity)
        .where(and(eq(activity.projectId, projectId), gte(activity.createdAt, from), lte(activity.createdAt, to)))
        .orderBy(desc(activity.createdAt), desc(sql`rowid`))
        .limit(TIMELINE_MAX_ROWS + 1)
        .all();
      const agentRows = db
        .select({ id: agents.id, name: agents.name, lastSeenAt: agents.lastSeenAt, staleAt: agents.staleAt })
        .from(agents)
        .where(eq(agents.projectId, projectId))
        .all();
      // Measured efforts of live subtasks of live tasks that may fall into a session of the window.
      const measuredAt = sql<string>`json_extract(${subtasks.effort}, '$.measuredAt')`;
      const effortFrom = new Date(Date.parse(from) - window.gapMs).toISOString();
      const efforts = db
        .select({ effort: subtasks.effort })
        .from(subtasks)
        .innerJoin(tasks, eq(subtasks.taskId, tasks.id))
        .where(
          and(
            eq(tasks.projectId, projectId),
            isNull(tasks.deletedAt),
            isNull(subtasks.deletedAt),
            isNotNull(subtasks.effort),
            gte(measuredAt, effortFrom),
            lte(measuredAt, to),
          ),
        )
        .all()
        .flatMap((r) => (r.effort ? [r.effort] : []));
      // Agent-asked questions of live tasks: every open one (waitingOnHuman) plus the closed ones overlapping the window.
      const questionRows = db
        .select({
          id: questions.id,
          taskId: questions.taskId,
          subtaskId: questions.subtaskId,
          askedByAgentId: questions.askedByAgentId,
          status: questions.status,
          createdAt: questions.createdAt,
          answeredAt: questions.answeredAt,
          updatedAt: questions.updatedAt,
        })
        .from(questions)
        .innerJoin(tasks, eq(questions.taskId, tasks.id))
        .where(
          and(
            eq(questions.projectId, projectId),
            isNull(tasks.deletedAt),
            isNotNull(questions.askedByAgentId),
            or(
              eq(questions.status, 'open'),
              and(
                lte(questions.createdAt, to),
                gte(sql`coalesce(${questions.answeredAt}, ${questions.updatedAt})`, from),
              ),
            ),
          ),
        )
        .all();
      return { rows, agentRows, efforts, questionRows };
    })();

    const truncated = rows.length > TIMELINE_MAX_ROWS;
    if (truncated) rows.length = TIMELINE_MAX_ROWS;
    rows.reverse();
    return buildTimeline(
      rows,
      agentRows,
      { projectId, from, to, now: nowMs, gapMs: window.gapMs, truncated },
      { efforts, questions: questionRows },
    );
  }

  return { get };
}
