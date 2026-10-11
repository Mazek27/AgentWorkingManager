import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import {
  AGENT_LIVE_WINDOW_MS,
  METRICS_UI_AGENT_NAME,
  TIMELINE_MAX_ROWS,
  type Timeline,
  type TimelineLane,
  type TimelineMarker,
  type TimelineMarkerKind,
} from '@awm/shared';
import { activity, agents } from '../db/schema.js';
import type { ServiceContext } from './context.js';
import type { ProjectsService } from './projects.js';
import { actorKey, buildSessions, isActorActivity, type SessionRow } from './sessions.js';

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
  if (row.type === 'task.status_changed' && !row.subtaskId) return to === 'done' || to === 'blocked' || to === 'in_review' ? to : null;
  if (row.type === 'subtask.status_changed') return to === 'blocked' ? 'blocked' : null;
  if (row.type === 'question.asked') return 'question';
  return null;
}

/**
 * Pure timeline computation: per-actor sessions (shared rule of `buildSessions`, gap `gapMs`) clipped to the
 * window, markers, liveness and lane order. No DB, no clock.
 */
export function buildTimeline(rows: readonly TimelineRow[], agentList: readonly TimelineAgent[], opts: TimelineOptions): Timeline {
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
      .map((s) => ({ ...s, start: Math.max(s.start, fromMs), end: Math.max(Math.max(s.start, fromMs), Math.min(s.end, toMs)) }));
    const last = clipped.at(-1);
    if (last && b.lane.live && toMs >= now && last.end >= now - gapMs) {
      last.end = Math.max(last.end, now);
      b.open = true;
    }
    b.lane.sessions = clipped.map((s, i) => ({
      start: new Date(s.start).toISOString(),
      end: new Date(s.end).toISOString(),
      open: b.open && i === clipped.length - 1,
      eventCount: s.eventCount,
      taskIds: s.taskIds,
    }));
    b.lane.eventCount = clipped.reduce((n, s) => n + s.eventCount, 0);
    b.lastEnd = last?.end ?? -Infinity;
    // An actor with only sweep rows is shown like a silent agent: only when seen in the window.
    if (clipped.length === 0 && b.lane.markers.length === 0 && !seenInWindow(actor.agentId)) continue;
    built.push(b);
  }
  // Agents seen in the window that wrote nothing (read-only calls are not activity).
  for (const agent of agentList) {
    if (done.has(actorKey(agent.id)) || !seenInWindow(agent.id)) continue;
    built.push(laneFor(agent.id, agent.name));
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
    const { rows, agentRows } = db.$client.transaction(() => {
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
      return { rows, agentRows };
    })();

    const truncated = rows.length > TIMELINE_MAX_ROWS;
    if (truncated) rows.length = TIMELINE_MAX_ROWS;
    rows.reverse();
    return buildTimeline(rows, agentRows, { projectId, from, to, now: nowMs, gapMs: window.gapMs, truncated });
  }

  return { get };
}
