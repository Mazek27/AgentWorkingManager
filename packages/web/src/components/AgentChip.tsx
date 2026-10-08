import type { Agent } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { LiveDot } from './LiveDot';
import { agentState, agentStateTitle } from '@/lib/agents';
import { timeAgo } from '@/lib/format';

export function AgentChip({ agent, showTime = true }: { agent: Agent; showTime?: boolean }) {
  const now = useTick();
  const state = agentState(agent, now);
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <LiveDot state={state} title={agentStateTitle(agent, now)} />
      <span className={state === 'stale' ? 'font-medium text-muted' : 'font-medium'}>
        {agent.name}
      </span>
      {state === 'stale' && <span className="text-xs text-red-text">stale</span>}
      {showTime && (
        <span className="text-xs text-muted">
          {timeAgo(agent.lastSeenAt, now)}
        </span>
      )}
    </span>
  );
}
