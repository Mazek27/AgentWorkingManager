import type { Agent } from '@awm/shared';
import { AgentControls } from '@/components/agents/AgentControls';
import { AgentPauseBadge } from '@/components/agents/AgentPauseBadge';
import { AgentDot } from '@/components/common/AgentDot';
import { Tip } from '@/components/ui/Tooltip';
import { agentState } from '@/lib/agents/agents';
import { cn } from '@/lib/utils';

/**
 * Assignee row value: live dot, name (+ "stale", the paused / stopping badge), Unassign and the agent's compact
 * Pause / Stop controls (CONTRACT "Agent pause and stop"); "Unassigned" without an agent.
 */
export function AssigneeValue({
  agent,
  now,
  pending,
  onUnassign,
}: {
  agent: Agent | null;
  now: number;
  pending: boolean;
  onUnassign: () => void;
}) {
  if (!agent) return <span className="text-muted">Unassigned</span>;
  const stale = agentState(agent, now) === 'stale';
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <AgentDot agent={agent} now={now} />
      <strong className={cn('truncate font-semibold', stale && 'text-muted')}>{agent.name}</strong>
      {stale && <span className="text-xs text-red-text">stale</span>}
      <AgentPauseBadge agent={agent} now={now} />
      <Tip content="Remove the assignee (status is kept); any agent can then claim the task">
        <button
          type="button"
          className="px-1 text-xs text-muted underline underline-offset-2 hover:text-red-text disabled:cursor-not-allowed disabled:opacity-50"
          disabled={pending}
          onClick={onUnassign}
        >
          Unassign
        </button>
      </Tip>
      <AgentControls agent={agent} compact />
    </span>
  );
}
