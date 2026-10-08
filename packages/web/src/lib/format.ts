import { AGENT_LIVE_WINDOW_MS } from '@awm/shared';
import type { Agent, OverviewGroup, Status } from '@awm/shared';
import { chipTone, type ChipTone } from './ui';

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

/** Tooltip for the agent dot. */
export function agentStateTitle(agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>, now: number = Date.now()): string {
  const state = agentState(agent, now);
  if (state === 'stale') return `Stale since ${timeAgo(agent.staleAt ?? '', now)} (stopped responding)`;
  return state === 'live' ? 'Live' : 'Idle';
}

const LABELS: Record<Status, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
  blocked: 'Blocked',
};

export function statusLabel(status: Status): string {
  return LABELS[status];
}

/** Chip tone of a status: todo = neutral, in_progress = accent, blocked = amber, done = green. */
export const STATUS_TONES: Record<Status, ChipTone> = {
  todo: 'neutral',
  in_progress: 'accent',
  done: 'green',
  blocked: 'amber',
};

/** Token chip colours of a status (background + text; see `chipTone` in lib/ui.ts). */
export function statusClasses(status: Status): string {
  return chipTone(STATUS_TONES[status]);
}

/** Splits textarea input into trimmed, non-empty lines. */
export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Kanban column order of the project board. */
export const BOARD_STATUSES = ['todo', 'in_progress', 'blocked', 'done'] as const satisfies readonly Status[];

const OVERVIEW_GROUP_LABELS: Record<OverviewGroup, string> = {
  needs_input: 'Needs input',
  blocked: 'Blocked',
  in_progress: 'In progress',
};

/** Section heading of a global-overview group. */
export function overviewGroupLabel(group: OverviewGroup): string {
  return OVERVIEW_GROUP_LABELS[group];
}
