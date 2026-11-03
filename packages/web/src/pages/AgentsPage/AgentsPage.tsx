import { AGENT_LIVE_WINDOW_MS, AGENT_STALE_AFTER_MS } from '@awm/shared';
import { useMemo } from 'react';
import { useAgents, useOverviewSummary, useProjects, useQuestionsAcross, useUpdateTask } from '@/api/queries';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { AgentsTable } from '@/components/agents/AgentsTable';
import { OrphanedBanner, type OrphanedTask } from '@/components/agents/OrphanedBanner';
import { StateFilter } from '@/components/agents/StateFilter';
import { EmptyState } from '@/components/common/EmptyState';
import { AgentTeam } from '@/components/common/illustrations';
import { PageHeader } from '@/components/common/PageHeader';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { Toggle } from '@/components/ui/Toggle';
import { WorkersSection } from '@/components/workers/WorkersSection';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { useTick } from '@/hooks/useTick';
import { AGENT_FILTERS, type AgentFilter, agentRowState, filterAgents, filterCounts } from '@/lib/agents/agents';
import { questionsByAgent } from '@/lib/inbox/inbox';
import { currentTaskByAgent } from '@/lib/projects/overview';

const minutes = (ms: number) => Math.round(ms / 60_000);

const FILTER_LABEL: Record<AgentFilter, string> = {
  all: '',
  live: 'live ',
  idle: 'idle ',
  stale: 'stale ',
  paused: 'paused ',
};

function parseFilter(raw: string | null): AgentFilter {
  return AGENT_FILTERS.find((f) => f.id === raw)?.id ?? 'all';
}

/**
 * `/agents`: every agent registered through the MCP server, across projects. Filter by state (`?state=live`),
 * an orphaned-tasks banner, the table (state / current task / session / last seen), then the Workers section and a one-sentence
 * footer with the live / idle / stale thresholds.
 */
export function AgentsPage() {
  const [filter, setFilter] = useSearchParamState('state', parseFilter, { default: 'all' });
  const [removedParam, setRemovedParam] = useSearchParamState('removed', (raw) => (raw === '1' ? '1' : '0'), {
    default: '0',
  });
  const showRemoved = removedParam === '1';
  const agents = useAgents({ includeRemoved: showRemoved });
  const projects = useProjects();
  const overview = useOverviewSummary();
  const open = useQuestionsAcross('open');
  const update = useUpdateTask();
  const now = useTick();

  const all = agents.data ?? [];
  const counts = filterCounts(all, now);
  const projectName = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data]);
  const taskOf = useMemo(() => currentTaskByAgent(overview.data?.tasks ?? []), [overview.data]);
  const byAgent = useMemo(() => questionsByAgent(open.data), [open.data]);
  const rows: AgentRowData[] = filterAgents(all, filter, now).map((agent) => ({
    agent,
    projectName: projectName.get(agent.projectId) ?? '',
    state: agentRowState(agent, byAgent.get(agent.id), now),
    task: taskOf.get(agent.id) ?? null,
    question: byAgent.get(agent.id)?.[0] ?? null,
  }));
  const orphaned = (overview.data?.tasks ?? []).filter(
    (t): t is OrphanedTask => t.orphaned && t.assignedAgent !== null,
  );

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Agents"
        subtitle="Every agent registered through the MCP server, across projects."
        align="end"
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            <Toggle pressed={showRemoved} onPressedChange={(on) => setRemovedParam(on ? '1' : '0')}>
              Show removed
            </Toggle>
            <StateFilter value={filter} counts={counts} onChange={setFilter} />
          </div>
        }
      />

      {orphaned.length > 0 && (
        <OrphanedBanner
          tasks={orphaned}
          now={now}
          pending={update.isPending}
          error={update.error}
          onUnassign={(t) => update.mutate({ id: t.id, projectId: t.projectId, patch: { assignedAgentId: null } })}
        />
      )}

      {agents.isPending ? (
        <RowsSkeleton rows={5} />
      ) : agents.error ? (
        <EmptyState title="Could not load the agents" description={agents.error.message} />
      ) : all.length === 0 ? (
        <EmptyState
          title="No agents yet"
          illustration={<AgentTeam className="h-auto w-full" />}
          description="Agents appear here as soon as a Claude Code session registers through the MCP server (register_agent)."
        />
      ) : (
        <AgentsTable rows={rows} now={now} emptyText={`No ${FILTER_LABEL[filter]}agents right now.`} />
      )}

      <WorkersSection now={now} />

      <p className="max-w-[760px] text-[13px] text-muted">
        An agent is live for {minutes(AGENT_LIVE_WINDOW_MS)} minutes after its last call, idle until{' '}
        {minutes(AGENT_STALE_AFTER_MS)} minutes, then stale and its tasks become orphaned.
      </p>
    </div>
  );
}
