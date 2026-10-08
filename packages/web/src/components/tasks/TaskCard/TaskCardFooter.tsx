import { LiveDot } from '@/components/common/LiveDot';
import { agentState, agentStateTitle } from '@/lib/agents';
import { timeAgo } from '@/lib/format';
import type { CardTask } from './TaskCard';

/** Footer of a card: agent dot + name (idle dot grey) or "Unassigned", and the relative update time. */
export function TaskCardFooter({ task, now }: { task: CardTask; now: number }) {
  const agent = task.assignedAgent;
  return (
    <div className="flex items-center justify-between gap-3 text-xs text-muted">
      {agent ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <LiveDot state={agentState(agent, now)} title={agentStateTitle(agent, now)} />
          <span className="truncate">{agent.name}</span>
        </span>
      ) : (
        <span>Unassigned</span>
      )}
      <span className="shrink-0">{timeAgo(task.updatedAt, now)}</span>
    </div>
  );
}
