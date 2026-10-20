import type { Agent, Timeline, TimelineLane } from '@awm/shared';
import { isTaskOrphaned } from '@awm/shared';
import type { Query, QueryClient } from '@tanstack/react-query';
import { keys } from './keys';

/**
 * An agent heartbeat (`agent.changed`, throttled, payload without ids) refetches only the small agent lists. The
 * agents embedded in other caches (a task row's `assignedAgent`, the overview's agents, a worker's `agent`) would then
 * show a stale liveness, so each fresh agent list is copied into them here instead of refetching the board, the
 * overview or the workers.
 */

/** The fields a heartbeat / stale sweep / pause / stop change on an agent; copied from the fresh list into the caches. */
const LIVE_FIELDS = [
  'lastSeenAt',
  'staleAt',
  'removedAt',
  'pausedAt',
  'pauseReason',
  'pausedBy',
  'stopRequestedAt',
  'stopReason',
] as const;

/** Root segment of every cache that embeds agents (task-list families with full rows, task details, overview, workers). */
const EMBEDDING_ROOTS: ReadonlySet<unknown> = new Set([
  keys.tasks('')[0],
  keys.taskPagesOf('')[0],
  keys.sprintPlansOf('')[0],
  keys.milestoneTasksOf('')[0],
  keys.taskDetails()[0],
  keys.overview()[0],
  keys.allWorkers()[0],
]);

/** Roots of the agent-list queries whose fresh data feeds the patch. */
const AGENT_LIST_ROOTS: ReadonlySet<unknown> = new Set([
  keys.agents()[0],
  keys.agentsWithRemoved()[0],
  keys.agentsForAll()[0],
]);

/** Keys the walk descends into: list wrappers (`items`, `pages`), overview (`tasks`, `agents`), task / worker rows. */
const DESCEND = ['items', 'pages', 'tasks', 'agents', 'assignedAgent', 'agent'] as const;

type AgentMap = ReadonlyMap<string, Agent>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The agent with the fresh liveness fields; the same object when nothing changed (or the fresh copy is older). */
function patchAgent<T extends { id: string; lastSeenAt: string }>(agent: T, fresh: Agent): T {
  if (fresh.lastSeenAt < agent.lastSeenAt) return agent; // a slower, older list must not roll the heartbeat back
  const a = agent as unknown as Record<string, unknown>;
  const f = fresh as unknown as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  // A full Agent takes every live field; a slim ref (`TaskAgentRef` on view=card rows: id, name, lastSeenAt, staleAt)
  // only the ones it has, so it keeps its shape.
  const full = 'registeredAt' in a;
  for (const field of LIVE_FIELDS) {
    if (field in f && (full || field in a) && a[field] !== f[field]) (next ??= { ...a })[field] = f[field];
  }
  return (next as T | null) ?? agent;
}

/**
 * Walks one cached value and returns it with the matching embedded agents patched. Unchanged branches keep their
 * reference (so React Query's structural sharing and `memo` skip them); unknown shapes are returned as they are.
 */
export function patchAgentsIn<T>(data: T, agents: AgentMap): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      let out: unknown[] | null = null;
      v.forEach((item, i) => {
        const next = walk(item);
        if (next !== item) (out ??= [...v])[i] = next;
      });
      return out ?? v;
    }
    if (!isObject(v)) return v;
    // An agent itself (overview agent, worker.agent, a full or slim assignedAgent): an id we know and a heartbeat.
    const fresh = typeof v.id === 'string' && typeof v.lastSeenAt === 'string' ? agents.get(v.id) : undefined;
    if (fresh) return patchAgent(v as { id: string; lastSeenAt: string }, fresh);
    let out: Record<string, unknown> | null = null;
    for (const key of DESCEND) {
      if (!(key in v)) continue;
      const next = walk(v[key]);
      if (next !== v[key]) (out ??= { ...v })[key] = next;
    }
    // A task row's `orphaned` follows its assignee's staleAt (the server flips it the same way).
    if (out && 'assignedAgent' in out && typeof out.orphaned === 'boolean' && typeof out.status === 'string') {
      const orphaned = isTaskOrphaned(out as unknown as Parameters<typeof isTaskOrphaned>[0]);
      if (orphaned !== out.orphaned) out.orphaned = orphaned;
    }
    return out ?? v;
  };
  return walk(data) as T;
}

/** Root segment of the session-timeline queries (lanes carry the agent's `lastSeenAt` / `staleAt` by `agentId`). */
const TIMELINE_ROOT: unknown = keys.timeline('')[0];

/**
 * A cached timeline with each agent lane's `lastSeenAt` / `staleAt` taken from the fresh agents (never rolled back),
 * so the lane state stays current and an open bar keeps growing while the agent is live (`settleOpenSessions`).
 * The same object when nothing changed.
 */
export function patchTimelineLanes<T extends Pick<Timeline, 'lanes'>>(timeline: T, agents: AgentMap): T {
  if (!Array.isArray(timeline.lanes)) return timeline;
  let lanes: TimelineLane[] | null = null;
  timeline.lanes.forEach((lane, i) => {
    const fresh = lane.agentId ? agents.get(lane.agentId) : undefined;
    if (!fresh || (lane.lastSeenAt !== null && fresh.lastSeenAt < lane.lastSeenAt)) return;
    if (fresh.lastSeenAt === lane.lastSeenAt && fresh.staleAt === lane.staleAt) return;
    (lanes ??= [...timeline.lanes])[i] = { ...lane, lastSeenAt: fresh.lastSeenAt, staleAt: fresh.staleAt };
  });
  return lanes ? { ...timeline, lanes } : timeline;
}

/**
 * Copies the liveness of `agents` (a fresh agent list) into every cached task-row family, task detail, overview,
 * workers list and session timeline. Queries that did not change are not touched; patched ones keep their `dataUpdatedAt`.
 */
export function patchAgentCaches(qc: QueryClient, agents: readonly Agent[]): void {
  if (agents.length === 0) return;
  const byId: AgentMap = new Map(agents.map((a) => [a.id, a]));
  const cache = qc.getQueryCache();
  for (const query of cache.findAll({
    predicate: (q) => EMBEDDING_ROOTS.has(q.queryKey[0]) || q.queryKey[0] === TIMELINE_ROOT,
  })) {
    const data = query.state.data;
    if (data === undefined || data === null) continue;
    const next =
      query.queryKey[0] === TIMELINE_ROOT ? patchTimelineLanes(data as Timeline, byId) : patchAgentsIn(data, byId);
    if (next !== data) qc.setQueryData(query.queryKey, next, { updatedAt: query.state.dataUpdatedAt });
  }
}

const isListQuery = (q: Query) => AGENT_LIST_ROOTS.has(q.queryKey[0]);

/**
 * Subscribes to the query cache: whenever an agent list (all agents, with removed, one project's) is fetched
 * successfully, its agents are patched into the other caches. Returns the unsubscribe function.
 */
export function installAgentPatching(qc: QueryClient): () => void {
  return qc.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || !isListQuery(event.query)) return;
    const data = event.query.state.data;
    if (Array.isArray(data)) patchAgentCaches(qc, data as Agent[]);
  });
}
