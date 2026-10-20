/**
 * Pure helpers of the Overview page: the four stat tiles, the section / agent groupings and the agents-aside
 * state word.
 */

import type { Agent, Overview, OverviewGroup, OverviewTask } from '@awm/shared';
import { OVERVIEW_GROUPS, overviewGroupOf } from '@awm/shared';
import { agentRowState, agentState } from '@/lib/agents/agents';
import { formatDuration } from '@/lib/format';

export interface OverviewTileCounts {
  /** Tasks with open questions (`needs_input` group) → `/inbox`. */
  needsInput: number;
  /** Tasks in the `blocked` group → `#blocked`. */
  blocked: number;
  /** Tasks in the `in_progress` group → `#progress`. */
  inProgress: number;
  /** Agents seen within the live window and not stale → `/agents`. */
  agentsLive: number;
  /** Milestones whose forecast is `at_risk` or `late` → `#milestones-at-risk`. */
  milestonesAtRisk: number;
}

/** Counts behind the stat tiles, from the `GET /api/overview` payload (tasks by `overviewGroupOf`). */
export function overviewTileCounts(
  overview: Pick<Overview, 'tasks' | 'agents' | 'atRiskMilestones'>,
  now: number = Date.now(),
): OverviewTileCounts {
  const groups: Record<OverviewGroup, number> = { needs_input: 0, in_review: 0, blocked: 0, in_progress: 0 };
  for (const t of overview.tasks) {
    const g = overviewGroupOf(t);
    if (g) groups[g] += 1;
  }
  return {
    needsInput: groups.needs_input,
    blocked: groups.blocked,
    inProgress: groups.in_progress,
    agentsLive: overview.agents.filter((a) => agentRowState(a, false, now) === 'live').length,
    milestonesAtRisk: overview.atRiskMilestones.length,
  };
}

/** Tile labels next to the counts: `1 needs your input`, `3 need your input`, `1 agent live`, `2 agents live`. */
export function tileLabels(counts: OverviewTileCounts): Record<keyof OverviewTileCounts, string> {
  return {
    needsInput: counts.needsInput === 1 ? 'needs your input' : 'need your input',
    blocked: 'blocked',
    inProgress: 'in progress',
    agentsLive: counts.agentsLive === 1 ? 'agent live' : 'agents live',
    milestonesAtRisk: counts.milestonesAtRisk === 1 ? 'milestone at risk' : 'milestones at risk',
  };
}

export type AgentStateWord = 'Live' | 'Idle' | 'Waiting on you' | 'Stale';

/**
 * State word of an agent row in the Overview aside (`Live`, `Idle`, `Waiting on you` when it has an open question,
 * `Stale`) plus, for idle / stale agents, how long (`38m`, `2d 00h`: since the stale mark when stale) for the tooltip.
 */
export function agentStateWord(
  agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>,
  question: boolean | number | ReadonlyArray<unknown> | null | undefined,
  now: number = Date.now(),
): { state: ReturnType<typeof agentRowState>; word: AgentStateWord; duration: string | null } {
  const state = agentRowState(agent, question, now);
  if (state === 'waiting') return { state, word: 'Waiting on you', duration: null };
  if (state === 'live') return { state, word: 'Live', duration: null };
  const since = Date.parse(state === 'stale' && agent.staleAt ? agent.staleAt : agent.lastSeenAt);
  const duration = formatDuration(Number.isNaN(since) ? 0 : now - since);
  return { state, word: state === 'stale' ? 'Stale' : 'Idle', duration };
}

/** Overview tasks per section, in `OVERVIEW_GROUPS` order (every group present, possibly empty). */
export function groupOverviewTasks<T extends Pick<OverviewTask, 'status' | 'openQuestions'>>(
  tasks: readonly T[],
): Map<OverviewGroup, T[]> {
  const groups = new Map<OverviewGroup, T[]>(OVERVIEW_GROUPS.map((g) => [g, []]));
  for (const t of tasks) {
    const g = overviewGroupOf(t);
    if (g) groups.get(g)!.push(t);
  }
  return groups;
}

/**
 * Each agent's current task: its first in-progress overview task, else the first overview task it holds (the
 * payload is ordered by group rank, then `updatedAt` desc).
 */
export function currentTaskByAgent<T extends Pick<OverviewTask, 'assignedAgentId' | 'status'>>(
  tasks: readonly T[],
): Map<string, T> {
  const taskOf = new Map<string, T>();
  for (const t of tasks) {
    if (!t.assignedAgentId) continue;
    const prev = taskOf.get(t.assignedAgentId);
    if (!prev || (prev.status !== 'in_progress' && t.status === 'in_progress')) taskOf.set(t.assignedAgentId, t);
  }
  return taskOf;
}

/**
 * Agents shown in the aside: the server sends live agents plus the assignees of overview tasks; an agent that
 * went idle without holding a task fades out on the next tick.
 */
export function visibleAgents<A extends Pick<Agent, 'id' | 'lastSeenAt' | 'staleAt'>>(
  agents: readonly A[],
  taskOf: ReadonlyMap<string, unknown>,
  now: number = Date.now(),
): A[] {
  return agents.filter((a) => taskOf.has(a.id) || agentState(a, now) === 'live');
}

const OVERVIEW_GROUP_LABELS: Record<OverviewGroup, string> = {
  needs_input: 'Needs input',
  in_review: 'In review',
  blocked: 'Blocked',
  in_progress: 'In progress',
};

/** Section heading of a global-overview group. */
export function overviewGroupLabel(group: OverviewGroup): string {
  return OVERVIEW_GROUP_LABELS[group];
}
