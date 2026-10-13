import type { Agent } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { PauseIcon } from '@/components/common/BadgeIcons';
import { timeAgo } from '@/lib/format';

/**
 * Amber "agent idle" badge (Alert family: tint + weight 600 + pause icon) for an in-progress task whose assignee has
 * not called the server for a while. The caller decides when it applies (idle, not yet stale); the tooltip says for
 * how long.
 */
export function AgentIdleBadge({ agent, now }: { agent: Pick<Agent, 'name' | 'lastSeenAt'>; now: number }) {
  return (
    <Badge
      tone="amber"
      semantic
      icon={<PauseIcon />}
      tip={`${agent.name} has not called the server for ${timeAgo(agent.lastSeenAt, now).replace(' ago', '')}`}
    >
      agent idle
    </Badge>
  );
}
