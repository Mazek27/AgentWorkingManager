/**
 * Agent Inbox (`/inbox?tab=agents`): the user's open agent tasks across projects, grouped into four sub-tabs.
 * Pure. Each task lands in exactly one group; precedence: needs you > review > stuck > working.
 * The data is the slim overview summary (`GET /api/overview?view=summary`), so the "since" time of a row is the
 * task's `updatedAt` (it has no claim timestamp): the last state change, which is when the task entered its group.
 */
import type { OverviewAgent, OverviewSummaryTask } from '@awm/shared';
import { agentState } from '@/lib/agents/agents';

export type AgentTaskGroup = 'needs' | 'review' | 'stuck' | 'working';

/** Display order of the groups (also the order inside the "All" list). */
export const AGENT_TASK_GROUPS: readonly AgentTaskGroup[] = ['needs', 'review', 'stuck', 'working'];

export const AGENT_TASK_GROUP_LABELS: Record<AgentTaskGroup, string> = {
  needs: 'Needs you',
  review: 'Review',
  stuck: 'Stuck',
  working: 'Working',
};

type GroupableTask = Pick<OverviewSummaryTask, 'status' | 'openQuestions' | 'orphaned' | 'assignedAgent'>;

/** The group of an open task, or null for tasks that are not agent work (todo / done). */
export function agentTaskGroup(task: GroupableTask, now: number = Date.now()): AgentTaskGroup | null {
  if (task.status === 'done' || task.status === 'todo') return null;
  if (task.openQuestions > 0) return 'needs';
  if (task.status === 'in_review') return 'review';
  const agent = task.assignedAgent;
  const stale = agent
    ? agentState({ lastSeenAt: agent.lastSeenAt, staleAt: agent.staleAt ?? null }, now) === 'stale'
    : true;
  if (task.orphaned || task.status === 'blocked' || stale) return 'stuck';
  return 'working';
}

export interface AgentTaskItem {
  task: OverviewSummaryTask;
  group: AgentTaskGroup;
  /** The full agent record (pause / stop state) when the overview lists it. */
  agent: OverviewAgent | null;
}

/** Review waits longest first; the rest newest first. Tasks with open questions lead inside their group. */
function compare(a: AgentTaskItem, b: AgentTaskItem): number {
  const qa = a.task.openQuestions > 0 ? 0 : 1;
  const qb = b.task.openQuestions > 0 ? 0 : 1;
  if (qa !== qb) return qa - qb;
  const asc = a.group === 'review';
  const d = a.task.updatedAt < b.task.updatedAt ? -1 : a.task.updatedAt > b.task.updatedAt ? 1 : 0;
  return d !== 0 ? (asc ? d : -d) : a.task.id < b.task.id ? -1 : 1;
}

/** Groups and sorts the tasks: group order first, then `compare` inside a group. */
export function buildAgentTasks(
  tasks: readonly OverviewSummaryTask[],
  agents: readonly OverviewAgent[],
  now: number = Date.now(),
): AgentTaskItem[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const items: AgentTaskItem[] = [];
  for (const task of tasks) {
    const group = agentTaskGroup(task, now);
    if (group) items.push({ task, group, agent: (task.assignedAgentId && byId.get(task.assignedAgentId)) || null });
  }
  const rank = (i: AgentTaskItem) => AGENT_TASK_GROUPS.indexOf(i.group);
  return items.sort((a, b) => rank(a) - rank(b) || compare(a, b));
}

/** Task count per group. */
export function agentTaskCounts(items: readonly AgentTaskItem[]): Record<AgentTaskGroup, number> {
  const counts: Record<AgentTaskGroup, number> = { needs: 0, review: 0, stuck: 0, working: 0 };
  for (const i of items) counts[i.group] += 1;
  return counts;
}

export type AgentTaskFilter = AgentTaskGroup | 'all';

export function parseAgentTaskFilter(raw: string | null): AgentTaskFilter {
  return (AGENT_TASK_GROUPS as readonly string[]).includes(raw ?? '') ? (raw as AgentTaskGroup) : 'all';
}

export function filterAgentTasks(items: readonly AgentTaskItem[], filter: AgentTaskFilter): AgentTaskItem[] {
  return filter === 'all' ? [...items] : items.filter((i) => i.group === filter);
}

/** Tasks the human has to act on: open questions plus tasks in review. */
export function agentInboxAttention(items: readonly AgentTaskItem[]): number {
  return items.filter((i) => i.group === 'needs' || i.group === 'review').length;
}
