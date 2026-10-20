/**
 * Task priority labels and colours (CONTRACT "Priority and WIP limit") and the per-agent WIP status of the board's
 * In progress column. `p2` (normal, the default) is deliberately invisible: no stripe, no badge.
 */
import { type Agent, PRIORITIES, type Priority, type TaskIndexEntry } from '@awm/shared';
import type { BadgeTone } from '@/lib/common/tones';

export interface PriorityStyle {
  /** `Urgent`, `High`, `Normal`, `Low`. */
  label: string;
  /** `P0` .. `P3` (badge text). */
  short: string;
  /** Background class of the board card's left stripe; `''` = no stripe. */
  stripe: string;
  /** Badge tone in the chip row; null = no badge. */
  badge: BadgeTone | null;
}

export const PRIORITY_STYLE: Record<Priority, PriorityStyle> = {
  p0: { label: 'Urgent', short: 'P0', stripe: 'bg-red-solid', badge: 'red' },
  p1: { label: 'High', short: 'P1', stripe: 'bg-amber', badge: 'amber' },
  p2: { label: 'Normal', short: 'P2', stripe: '', badge: null },
  p3: { label: 'Low', short: 'P3', stripe: 'bg-dot-idle', badge: 'neutral' },
};

/** Select options in priority order (`P0 Urgent` .. `P3 Low`; typeahead on the label). */
export function priorityOptions(): { value: Priority; label: string; textValue: string }[] {
  return PRIORITIES.map((p) => {
    const { short, label } = PRIORITY_STYLE[p];
    return { value: p, label: `${short} ${label}`, textValue: label };
  });
}

/** The `n / limit` chip's tooltip: the agents above the limit, or the limit and the busiest agent's count. */
export function wipTip(wip: WipStatus): string {
  if (wip.over.length === 0) return `WIP limit per agent: ${wip.limit} (most held by one agent: ${wip.max})`;
  return [
    `Over the WIP limit (${wip.limit} per agent):`,
    ...wip.over.map((a) => `${a.name}: ${a.count} / ${wip.limit}`),
  ].join('\n');
}

export interface WipStatus {
  /** The most live in_progress tasks one agent holds (0 when none). */
  max: number;
  limit: number;
  /** Agents above the limit, most tasks first. */
  over: { name: string; count: number }[];
}

/**
 * Per-agent WIP of the project from the task index (live, unarchived in_progress tasks per assignee), or undefined
 * when the WIP limit is off (`limit <= 0`) or the index is not loaded. Unknown agents show their id.
 */
export function wipStatus(
  index: readonly Pick<TaskIndexEntry, 'status' | 'assignedAgentId' | 'archivedAt'>[] | undefined,
  agents: readonly Pick<Agent, 'id' | 'name'>[],
  limit: number,
): WipStatus | undefined {
  if (!index || limit <= 0) return undefined;
  const counts = new Map<string, number>();
  for (const t of index) {
    if (t.status !== 'in_progress' || !t.assignedAgentId || t.archivedAt) continue;
    counts.set(t.assignedAgentId, (counts.get(t.assignedAgentId) ?? 0) + 1);
  }
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const over = [...counts]
    .filter(([, count]) => count > limit)
    .map(([id, count]) => ({ name: names.get(id) ?? id, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { max: Math.max(0, ...counts.values()), limit, over };
}
