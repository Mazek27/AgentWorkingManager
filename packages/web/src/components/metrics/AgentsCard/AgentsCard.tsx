import type { Agent, AgentMetrics, AgentOpenDone } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { AgentStateCell } from '@/components/metrics/AgentStateCell';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { Badge } from '@/components/ui/Badge';
import { agentState } from '@/lib/agents/agents';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * "Agents" card: one row per actor (server order, longest total first): state dot + word (joined from
 * `projectAgents` by agentId; the UI pseudo agent and unknown agents have no state) · name · `N done` chip
 * (tasks completed) · total session time. `byAgent` is accepted for the page's call signature but no longer shown.
 */
export function AgentsCard({
  agents,
  projectAgents = [],
  now,
}: {
  agents: readonly AgentMetrics[];
  projectAgents?: readonly Agent[];
  byAgent?: readonly AgentOpenDone[];
  now: number;
}) {
  const live = new Map(projectAgents.map((a) => [a.id, a]));
  return (
    <SectionCard title="Agents" headingId="metrics-agents" padding="sm" className="min-w-0 flex-[2_1_380px] gap-2">
      {agents.length === 0 ? (
        <p className="text-[13px] text-muted">No agent sessions in this window.</p>
      ) : (
        <ul className="flex flex-col">
          {agents.map((a) => {
            const known = a.agentId ? live.get(a.agentId) : undefined;
            return (
              <MetricsRow
                key={a.agentId ?? 'ui'}
                lead={<AgentStateCell state={known ? agentState(known, now) : null} />}
                title={<span className={cn(a.agentId === null ? 'text-muted' : 'font-semibold')}>{a.name}</span>}
                className="gap-3"
              >
                <Badge tone="neutral" mono ring>
                  {a.tasksCompleted} done
                </Badge>
                <span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted">{formatDuration(a.totalSessionMs)}</span>
              </MetricsRow>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}
