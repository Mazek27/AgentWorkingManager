import type { Agent } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { agentInitials, agentState } from '@/lib/agents/agents';
import { cn } from '@/lib/utils';

/** 18px round initials avatar of an agent (accent chip; amber while the agent is idle), named by the agent's name. */
export function AgentAvatar({
  agent,
  now,
  className,
}: {
  agent: Pick<Agent, 'name' | 'lastSeenAt' | 'staleAt'>;
  now: number;
  className?: string;
}) {
  const idle = agentState(agent, now) === 'idle';
  return (
    <Tip content={agent.name}>
      <span
        role="img"
        aria-label={agent.name}
        data-agent-avatar
        className={cn(
          'inline-flex size-[18px] shrink-0 items-center justify-center rounded-full text-[9px] leading-none font-bold',
          idle ? 'bg-amber-chip text-amber-text' : 'bg-accent-chip text-accent-text',
          className,
        )}
      >
        {agentInitials(agent.name)}
      </span>
    </Tip>
  );
}
