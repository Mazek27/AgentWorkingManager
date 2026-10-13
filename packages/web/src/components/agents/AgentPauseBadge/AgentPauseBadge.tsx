import type { Agent } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { timeAgo } from '@/lib/format';

/** Tooltip of the paused / stopping badge: who, when and why. */
export function agentPauseTip(
  agent: Pick<Agent, 'pausedAt' | 'pauseReason' | 'pausedBy' | 'stopRequestedAt' | 'stopReason'>,
  now: number = Date.now(),
): string | null {
  if (agent.stopRequestedAt) {
    return `Stop requested ${timeAgo(agent.stopRequestedAt, now)}${agent.stopReason ? `: ${agent.stopReason}` : ''}`;
  }
  if (agent.pausedAt) {
    return `Paused${agent.pausedBy ? ` by ${agent.pausedBy}` : ''} ${timeAgo(agent.pausedAt, now)}${agent.pauseReason ? `: ${agent.pauseReason}` : ''}`;
  }
  return null;
}

/**
 * `stopping` (red) or `paused` (amber) badge of an agent a human paused or asked to stop (CONTRACT "Agent pause and
 * stop"); nothing otherwise. The tooltip says who, when and why.
 */
export function AgentPauseBadge({
  agent,
  now,
}: {
  agent: Pick<Agent, 'pausedAt' | 'pauseReason' | 'pausedBy' | 'stopRequestedAt' | 'stopReason'>;
  now: number;
}) {
  const tip = agentPauseTip(agent, now);
  if (!tip) return null;
  return agent.stopRequestedAt ? (
    <Badge tone="red" tip={tip}>
      stopping
    </Badge>
  ) : (
    <Badge tone="amber" tip={tip}>
      paused
    </Badge>
  );
}
