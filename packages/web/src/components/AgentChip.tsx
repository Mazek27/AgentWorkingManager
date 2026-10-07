import type { Agent } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { isLive, timeAgo } from '../lib/format';
import { LiveDot } from './LiveDot';

export function AgentChip({ agent, showTime = true }: { agent: Agent; showTime?: boolean }) {
  const now = useTick();
  return (
    <span className="inline-flex items-center gap-1.5 text-sm">
      <LiveDot live={isLive(agent, now)} />
      <span className="font-medium">{agent.name}</span>
      {showTime && (
        <span className="text-xs text-slate-500 dark:text-zinc-400">
          {timeAgo(agent.lastSeenAt, now)}
        </span>
      )}
    </span>
  );
}
