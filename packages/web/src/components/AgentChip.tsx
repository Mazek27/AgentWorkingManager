import type { Agent } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { agentState, agentStateTitle, timeAgo } from '../lib/format';
import { LiveDot } from './LiveDot';

export function AgentChip({ agent, showTime = true }: { agent: Agent; showTime?: boolean }) {
  const now = useTick();
  const state = agentState(agent, now);
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <LiveDot state={state} title={agentStateTitle(agent, now)} />
      <span className={state === 'stale' ? 'font-medium text-slate-500 dark:text-zinc-400' : 'font-medium'}>
        {agent.name}
      </span>
      {state === 'stale' && <span className="text-xs text-rose-600 dark:text-rose-400">stale</span>}
      {showTime && (
        <span className="text-xs text-slate-500 dark:text-zinc-400">
          {timeAgo(agent.lastSeenAt, now)}
        </span>
      )}
    </span>
  );
}
