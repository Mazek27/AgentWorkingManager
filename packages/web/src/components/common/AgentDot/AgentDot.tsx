import type { Agent } from '@awm/shared';
import { LiveDot } from '@/components/common/LiveDot';
import { agentState, agentStateTitle } from '@/lib/agents/agents';

/** The live / idle / stale dot of an agent, named and tooltipped with `agentStateTitle` ("Live", "Idle", "Stale since ..."). */
export function AgentDot({
  agent,
  now,
  emphasis = false,
}: {
  agent: Pick<Agent, 'lastSeenAt' | 'staleAt'>;
  now: number;
  emphasis?: boolean;
}) {
  return (
    <LiveDot
      state={agentState(agent, now)}
      label={agentStateTitle(agent, now)}
      emphasis={emphasis}
      seenAt={agent.lastSeenAt}
    />
  );
}
