import { TIMELINE_SESSION_TASKS_MAX, type ActivityType } from '@awm/shared';

/** One activity row as the session builder needs it. */
export interface SessionRow {
  type: ActivityType;
  taskId: string | null;
  agentId: string | null;
  agentName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** `[start, end]` (ms) of one actor session plus what happened in it. */
export interface ActorSession {
  start: number;
  end: number;
  /** Activity rows in the session. */
  eventCount: number;
  /** Distinct tasks of those rows, most recent first, at most TIMELINE_SESSION_TASKS_MAX. */
  taskIds: string[];
}

export interface ActorSessions {
  agentId: string | null;
  /** Denormalised name of the actor's newest row (null for the UI). */
  name: string | null;
  /** Oldest first, not clipped to any window. */
  sessions: ActorSession[];
  /** Newest own activity row (ms), sweep rows excluded; null if none. */
  lastRowAt: number | null;
}

export interface SessionOptions {
  /** A gap longer than this between two rows of an actor starts a new session. */
  gapMs: number;
  /** Caps the extension of the latest session by `lastSeenAt`. */
  now: number;
  /** Current `lastSeenAt` (ms) of an agent, if known. */
  lastSeenAt?: (agentId: string) => number | undefined;
}

/**
 * Rows that are not an actor's own work: server sweeps attributed to an agent, `awm purge` maintenance, and a human's
 * pause / stop of an agent (the row carries the target agent's id; CONTRACT "Agent pause and stop").
 */
const SWEEP_ROWS = new Set<ActivityType>([
  'agent.stale',
  'task.orphaned',
  'agent.removed',
  'trash.purged',
  'agent.paused',
  'agent.unpaused',
  'agent.stop_requested',
  'agent.stop_cancelled',
  'agent.stop_acknowledged',
  'task.due_soon',
  'task.overdue',
]);

/** Key of an actor in the builder's result: the agent id, `''` for the UI. */
export const actorKey = (agentId: string | null) => agentId ?? '';

/** True for rows that count as an actor's own activity (not written by a server sweep). */
export function isActorActivity(row: Pick<SessionRow, 'type' | 'agentId' | 'payload'>): boolean {
  if (row.agentId === null && row.payload.auto === true) return false; // auto archive
  return !SWEEP_ROWS.has(row.type);
}

/**
 * Per-actor sessions from activity rows ordered by `createdAt`, then insertion (CONTRACT "Metrics", Sessions):
 * a session starts at `agent.registered` or after a gap over `gapMs`; `agent.stale` ends it (at its payload
 * `lastSeenAt` when within the gap); sweep rows (`agent.stale`, `task.orphaned`, `agent.removed`, auto archive) are not activity;
 * the latest open session is extended to the agent's `lastSeenAt` when that is within the gap. Pure.
 */
export function buildSessions(rows: readonly SessionRow[], opts: SessionOptions): Map<string, ActorSessions> {
  const { gapMs, now } = opts;
  interface State extends ActorSessions {
    cur: ActorSession | null;
  }
  const states = new Map<string, State>();
  const stateFor = (agentId: string | null) => {
    const key = actorKey(agentId);
    let s = states.get(key);
    if (!s) states.set(key, (s = { agentId, name: null, sessions: [], lastRowAt: null, cur: null }));
    return s;
  };
  const endSession = (s: State, end?: number) => {
    if (!s.cur) return;
    if (end !== undefined && end > s.cur.end && end - s.cur.end <= gapMs) s.cur.end = Math.max(s.cur.end, Math.min(end, now));
    s.sessions.push(s.cur);
    s.cur = null;
  };

  for (const row of rows) {
    if (row.agentId === null && (row.payload.auto === true || SWEEP_ROWS.has(row.type))) continue;
    const t = Date.parse(row.createdAt);
    const s = stateFor(row.agentId);
    if (row.agentName) s.name = row.agentName;
    if (row.type === 'agent.stale') {
      const lastSeen = typeof row.payload.lastSeenAt === 'string' ? Date.parse(row.payload.lastSeenAt) : undefined;
      endSession(s, lastSeen);
      continue;
    }
    if (!isActorActivity(row)) continue;
    if (row.type === 'agent.registered' || !s.cur || t - s.cur.end > gapMs) {
      endSession(s);
      s.cur = { start: t, end: t, eventCount: 0, taskIds: [] };
    }
    const cur = s.cur;
    cur.end = Math.max(cur.end, t);
    cur.eventCount++;
    if (row.taskId) {
      const i = cur.taskIds.indexOf(row.taskId);
      if (i !== 0) {
        if (i > 0) cur.taskIds.splice(i, 1);
        cur.taskIds.unshift(row.taskId);
        if (cur.taskIds.length > TIMELINE_SESSION_TASKS_MAX) cur.taskIds.length = TIMELINE_SESSION_TASKS_MAX;
      }
    }
    s.lastRowAt = Math.max(s.lastRowAt ?? t, t);
  }

  const out = new Map<string, ActorSessions>();
  for (const [key, s] of states) {
    endSession(s, s.agentId ? opts.lastSeenAt?.(s.agentId) : undefined);
    out.set(key, { agentId: s.agentId, name: s.name, sessions: s.sessions, lastRowAt: s.lastRowAt });
  }
  return out;
}
