/**
 * Pure helpers of the Overview page: the four stat tiles and the agents-aside second line.
 */
import { overviewGroupOf } from '@awm/shared';
import type { Agent, Overview, OverviewGroup } from '@awm/shared';
import { agentRowState } from './agents';
import { formatDuration } from './metrics';

export interface OverviewTileCounts {
  /** Tasks with open questions (`needs_input` group) → `/inbox`. */
  needsInput: number;
  /** Tasks in the `blocked` group → `#blocked`. */
  blocked: number;
  /** Tasks in the `in_progress` group → `#progress`. */
  inProgress: number;
  /** Agents seen within the live window and not stale → `/agents`. */
  agentsLive: number;
}

/** Counts behind the stat tiles, from the `GET /api/overview` payload (tasks by `overviewGroupOf`). */
export function overviewTileCounts(
  overview: Pick<Overview, 'tasks' | 'agents'>,
  now: number = Date.now(),
): OverviewTileCounts {
  const groups: Record<OverviewGroup, number> = { needs_input: 0, blocked: 0, in_progress: 0 };
  for (const t of overview.tasks) {
    const g = overviewGroupOf(t);
    if (g) groups[g] += 1;
  }
  return {
    needsInput: groups.needs_input,
    blocked: groups.blocked,
    inProgress: groups.in_progress,
    agentsLive: overview.agents.filter((a) => agentRowState(a, false, now) === 'live').length,
  };
}

/**
 * Second line of an agent row in the Overview aside: `Waiting on your answer` when the agent has an open
 * question (`question` = truthy / count / list), else `Idle 38m · <title>` (idle for `now - lastSeenAt`) or
 * `Stale 2d · <title>` with the current task's title when known, else the title alone (live) or '' without a task.
 */
export function agentLine(
  agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>,
  task: { title: string } | null | undefined,
  question: boolean | number | ReadonlyArray<unknown> | null | undefined,
  now: number = Date.now(),
): string {
  const state = agentRowState(agent, question, now);
  if (state === 'waiting') return 'Waiting on your answer';
  const title = task?.title ?? '';
  if (state === 'live') return title;
  const since = Date.parse(state === 'stale' && agent.staleAt ? agent.staleAt : agent.lastSeenAt);
  const prefix = `${state === 'stale' ? 'Stale' : 'Idle'} ${formatDuration(Number.isNaN(since) ? 0 : now - since)}`;
  return title ? `${prefix} · ${title}` : prefix;
}
