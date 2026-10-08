import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import type { OverviewTask } from '@awm/shared';
import { useAgents, useOverview, useProjects, useQuestionsAcross, useUpdateTask } from '@/api/queries';
import { AgentsTable } from '@/components/agents/AgentsTable';
import type { AgentRowData } from '@/components/agents/AgentRow';
import { OrphanedBanner, type OrphanedTask } from '@/components/agents/OrphanedBanner';
import { StateFilter } from '@/components/agents/StateFilter';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { useTick } from '@/hooks/useTick';
import { AGENT_FILTERS, agentRowState, filterAgents, filterCounts, type AgentFilter } from '@/lib/agents';
import { questionsByAgent } from '@/lib/inbox';

const FILTER_LABEL: Record<AgentFilter, string> = { all: '', live: 'live ', idle: 'idle ', stale: 'stale ' };

function parseFilter(raw: string | null): AgentFilter {
  return AGENT_FILTERS.find((f) => f.id === raw)?.id ?? 'all';
}

/** An agent's current task: its first in-progress overview task, else any overview task it holds. */
function currentTasks(tasks: readonly OverviewTask[]): Map<string, OverviewTask> {
  const taskOf = new Map<string, OverviewTask>();
  for (const t of tasks) {
    if (!t.assignedAgentId) continue;
    const prev = taskOf.get(t.assignedAgentId);
    if (!prev || (prev.status !== 'in_progress' && t.status === 'in_progress')) taskOf.set(t.assignedAgentId, t);
  }
  return taskOf;
}

/**
 * `/agents`: every agent registered through the MCP server, across projects. Filter by state (`?state=live`),
 * an orphaned-tasks banner with Unassign, and the table (state / current task / session / last seen).
 */
export function AgentsPage() {
  const [params, setParams] = useSearchParams();
  const filter = parseFilter(params.get('state'));
  const agents = useAgents();
  const projects = useProjects();
  const overview = useOverview();
  const open = useQuestionsAcross('open');
  const update = useUpdateTask();
  const now = useTick();

  const all = agents.data ?? [];
  const counts = filterCounts(all, now);
  const projectName = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data]);
  const taskOf = useMemo(() => currentTasks(overview.data?.tasks ?? []), [overview.data]);
  const byAgent = useMemo(() => questionsByAgent(open.data), [open.data]);
  const rows: AgentRowData[] = filterAgents(all, filter, now).map((agent) => ({
    agent,
    projectName: projectName.get(agent.projectId) ?? '',
    state: agentRowState(agent, byAgent.get(agent.id), now),
    task: taskOf.get(agent.id) ?? null,
    question: byAgent.get(agent.id)?.[0] ?? null,
  }));
  const orphaned = (overview.data?.tasks ?? []).filter((t): t is OrphanedTask => t.orphaned && t.assignedAgent !== null);

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <h1 className="text-2xl font-bold tracking-[-0.01em]">Agents</h1>
          <p className="text-muted">Every agent registered through the MCP server, across projects.</p>
        </div>
        <StateFilter value={filter} counts={counts} onChange={(f) => setParams(f === 'all' ? {} : { state: f }, { replace: true })} />
      </header>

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
        <Loading />
      ) : agents.error ? (
        <EmptyState title="Could not load the agents" description={agents.error.message} />
      ) : all.length === 0 ? (
        <EmptyState
          title="No agents yet"
          description="Agents appear here as soon as a Claude Code session registers through the MCP server (register_agent)."
        />
      ) : (
        <AgentsTable rows={rows} now={now} emptyText={`No ${FILTER_LABEL[filter]}agents right now.`} />
      )}

      <p className="max-w-[760px] text-[13px] text-muted">
        Live means the agent called the server recently. Idle agents keep their task; stale agents stopped responding, and
        their tasks become orphaned so another agent can take them over. The current task column lists tasks in progress,
        blocked or waiting for your input; a to-do task an agent holds is not shown.
      </p>
    </div>
  );
}
