/**
 * Pure helpers over the cross-project agent list (`GET /api/agents`): the Agents page row state and filter,
 * session length, grouping by project and the Projects-page "agents line" / "active N ago".
 */

import type { Agent, Project } from '@awm/shared';
import { AGENT_LIVE_WINDOW_MS, AGENT_STALE_AFTER_MS } from '@awm/shared';
import { formatDuration, timeAgo } from '@/lib/format';

export function isLive(agent: Pick<Agent, 'lastSeenAt'>, now: number = Date.now()): boolean {
  const t = Date.parse(agent.lastSeenAt);
  return !Number.isNaN(t) && now - t < AGENT_LIVE_WINDOW_MS;
}

export type AgentState = 'live' | 'idle' | 'stale';

/**
 * Dot state of an agent: `stale` when the server marked it (`staleAt`, authoritative: it honours the
 * server's configured threshold), else `live` within AGENT_LIVE_WINDOW_MS, else `idle`.
 */
export function agentState(agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>, now: number = Date.now()): AgentState {
  if (agent.staleAt) return 'stale';
  return isLive(agent, now) ? 'live' : 'idle';
}

/** Agents-card state: the live state, or `gone` for an agent removed by the agent cleanup (`removedAt`). */
export type MetricsAgentState = AgentState | 'gone';

/** `gone` when the agent has `removedAt` (whatever `staleAt` / `lastSeenAt` say), else `agentState`. */
export function metricsAgentState(
  agent: Pick<Agent, 'lastSeenAt' | 'staleAt' | 'removedAt'>,
  now: number = Date.now(),
): MetricsAgentState {
  return agent.removedAt ? 'gone' : agentState(agent, now);
}

/** Tooltip for the agent dot. */
export function agentStateTitle(agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>, now: number = Date.now()): string {
  const state = agentState(agent, now);
  if (state === 'stale') return `Stale since ${timeAgo(agent.staleAt ?? '', now)} (stopped responding)`;
  return state === 'live' ? 'Live' : 'Idle';
}

/**
 * Two uppercase initials of an agent name: the first letters of its first two words (split on `-`, `/`, `_`, space
 * and any other non-alphanumeric), or the first two characters of a single word; `?` for a name without any.
 */
export function agentInitials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const chars =
    words.length >= 2
      ? [...words[0]!].slice(0, 1).concat([...words[1]!].slice(0, 1))
      : [...(words[0] ?? '')].slice(0, 2);
  return chars.length > 0 ? chars.join('').toUpperCase() : '?';
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/** Vocabulary of the state dots (Agents canvas), with the real thresholds of `@awm/shared`. */
export const AGENT_STATE_HELP: Record<AgentRowState, string> = {
  live: `Live: called the server in the last ${minutes(AGENT_LIVE_WINDOW_MS)} min`,
  idle: `Idle: ${minutes(AGENT_LIVE_WINDOW_MS)}–${minutes(AGENT_STALE_AFTER_MS)} min silent`,
  stale: `Stale: over ${minutes(AGENT_STALE_AFTER_MS)} min silent, its tasks are orphaned`,
  waiting: 'Waiting on you: has an open question',
};

/** Tooltip of a row-state dot: the vocabulary line (plus "Stale since ..." for a stale agent). */
export function agentRowStateTitle(
  agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>,
  state: AgentRowState,
  now: number = Date.now(),
): string {
  if (state === 'stale' && agent.staleAt) return `${AGENT_STATE_HELP.stale} (since ${timeAgo(agent.staleAt, now)})`;
  return AGENT_STATE_HELP[state];
}

type AgentLike = Pick<Agent, 'lastSeenAt' | 'staleAt'> & Partial<Pick<Agent, 'pausedAt' | 'stopRequestedAt'>>;

/** A human paused the agent or asked it to stop (CONTRACT "Agent pause and stop"). */
export function isPausedOrStopping(agent: Partial<Pick<Agent, 'pausedAt' | 'stopRequestedAt'>>): boolean {
  return !!agent.pausedAt || !!agent.stopRequestedAt;
}

/** Row state on the Agents page: `waiting` = has an open question (beats live and idle, never stale). */
export type AgentRowState = AgentState | 'waiting';

/**
 * `stale` when the server marked the agent (`staleAt`), else `waiting` when it has an open question
 * (`waiting` = a boolean, an open-question count or the agent's open questions), else `live` / `idle` by
 * `lastSeenAt` (see `agentState`).
 */
export function agentRowState(
  agent: AgentLike,
  waiting: boolean | number | ReadonlyArray<unknown> | null | undefined,
  now: number = Date.now(),
): AgentRowState {
  const base = agentState(agent, now);
  if (base === 'stale') return base;
  const isWaiting = Array.isArray(waiting) ? waiting.length > 0 : typeof waiting === 'number' ? waiting > 0 : !!waiting;
  return isWaiting ? 'waiting' : base;
}

/**
 * The Agents page segmented filter; `waiting` rows count under their underlying live / idle state. `paused` is an
 * overlay: paused or stopping agents (`isPausedOrStopping`), whatever their live / idle / stale state.
 */
export type AgentFilter = 'all' | AgentState | 'paused';
export const AGENT_FILTERS: ReadonlyArray<{ id: AgentFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'live', label: 'Live' },
  { id: 'idle', label: 'Idle' },
  { id: 'stale', label: 'Stale' },
  { id: 'paused', label: 'Paused' },
];

/** Agents per filter (`all` = every agent; `live` + `idle` + `stale` = `all`; `paused` counts across them). */
export function filterCounts(agents: ReadonlyArray<AgentLike>, now: number = Date.now()): Record<AgentFilter, number> {
  const counts: Record<AgentFilter, number> = { all: agents.length, live: 0, idle: 0, stale: 0, paused: 0 };
  for (const a of agents) {
    counts[agentState(a, now)] += 1;
    if (isPausedOrStopping(a)) counts.paused += 1;
  }
  return counts;
}

/** The agents a filter shows (same rule as `filterCounts`). */
export function filterAgents<T extends AgentLike>(
  agents: readonly T[],
  filter: AgentFilter,
  now: number = Date.now(),
): T[] {
  if (filter === 'all') return [...agents];
  if (filter === 'paused') return agents.filter(isPausedOrStopping);
  return agents.filter((a) => agentState(a, now) === filter);
}

/**
 * Length of the agent's session in ms while it is live (`now - registeredAt`: each Claude Code session is its own
 * agent, so the session runs since registration and grows with the clock); null once it is idle or stale.
 */
export function sessionDurationMs(
  agent: AgentLike & Pick<Agent, 'registeredAt'>,
  now: number = Date.now(),
): number | null {
  if (agentState(agent, now) !== 'live') return null;
  const start = Date.parse(agent.registeredAt);
  return Number.isNaN(start) ? null : Math.max(0, now - start);
}

/** Session column of the Agents table: `1h 12m` for a live agent, `ended` otherwise. */
export function sessionDuration(agent: AgentLike & Pick<Agent, 'registeredAt'>, now: number = Date.now()): string {
  const ms = sessionDurationMs(agent, now);
  return ms === null ? 'ended' : formatDuration(ms);
}

/** Agents grouped by `projectId` (input order kept inside each group); projects without agents are absent. */
export function groupByProject<T extends Pick<Agent, 'projectId'>>(agents: readonly T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const a of agents) {
    const group = map.get(a.projectId);
    if (group) group.push(a);
    else map.set(a.projectId, [a]);
  }
  return map;
}

/**
 * ISO time of the project's last activity as the UI can tell: the later of `project.updatedAt` and the
 * project's agents' `lastSeenAt`. An approximation (`updatedAt` only moves on project edits); feed it to `timeAgo`.
 */
export function lastActiveAt(
  project: Pick<Project, 'updatedAt'>,
  agents: ReadonlyArray<Pick<Agent, 'lastSeenAt'>>,
): string {
  let best = project.updatedAt;
  let bestMs = Date.parse(best);
  if (Number.isNaN(bestMs)) bestMs = -Infinity;
  for (const a of agents) {
    const t = Date.parse(a.lastSeenAt);
    if (!Number.isNaN(t) && t > bestMs) {
      bestMs = t;
      best = a.lastSeenAt;
    }
  }
  return best;
}

export interface AgentsSummary {
  /** `live` when any agent is live, else `idle` when any is idle, else `none` (no agents, or only stale ones). */
  state: 'live' | 'idle' | 'none';
  /** The names in that state, input order. */
  names: string[];
  /** `"main, worktree-ui live"` / `"docs-writer idle"` / `"No agents connected"`. */
  text: string;
}

/** The project card footer: which agents are connected and in which state (live wins over idle). */
export function agentsSummary(
  agents: ReadonlyArray<AgentLike & Pick<Agent, 'name'>>,
  now: number = Date.now(),
): AgentsSummary {
  const live = agents.filter((a) => agentState(a, now) === 'live').map((a) => a.name);
  if (live.length > 0) return { state: 'live', names: live, text: `${live.join(', ')} live` };
  const idle = agents.filter((a) => agentState(a, now) === 'idle').map((a) => a.name);
  if (idle.length > 0) return { state: 'idle', names: idle, text: `${idle.join(', ')} idle` };
  return { state: 'none', names: [], text: 'No agents connected' };
}

/** Stale agents last; otherwise the input order (the server sends newest seen first). */
export function staleLast<T extends Pick<Agent, 'staleAt'>>(agents: ReadonlyArray<T>): T[] {
  return [...agents.filter((a) => !a.staleAt), ...agents.filter((a) => a.staleAt)];
}

const STATE_RANK: Record<AgentRowState, number> = { waiting: 0, live: 1, idle: 2, stale: 3 };

/** Agents-table rows ordered waiting -> live -> idle -> stale, newest-seen first within a state, then by name. */
export function sortAgentRows<T extends { state: AgentRowState; agent: Pick<Agent, 'lastSeenAt' | 'name'> }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort(
    (a, b) =>
      STATE_RANK[a.state] - STATE_RANK[b.state] ||
      Date.parse(b.agent.lastSeenAt) - Date.parse(a.agent.lastSeenAt) ||
      a.agent.name.localeCompare(b.agent.name),
  );
}
