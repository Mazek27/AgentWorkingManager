import type { AgentMetrics } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { type MetricsColumn, MetricsTable } from '@/components/metrics/MetricsTable';
import { formatDuration, timeAgo } from '@/lib/format';

/** `9 / 40` (tasks / subtasks completed); a plain `0` when nothing was completed. */
export function doneText(a: Pick<AgentMetrics, 'tasksCompleted' | 'subtasksCompleted'>): { tasks: string; subtasks: string | null } {
  if (a.tasksCompleted === 0 && a.subtasksCompleted === 0) return { tasks: '0', subtasks: null };
  return { tasks: String(a.tasksCompleted), subtasks: `/ ${a.subtasksCompleted}` };
}

function DoneCell({ agent }: { agent: AgentMetrics }) {
  const done = doneText(agent);
  return (
    <>
      {done.tasks}
      {done.subtasks && <span className="text-muted"> {done.subtasks}</span>}
    </>
  );
}

/**
 * "Agents" card: Agent · Sessions · Total · Longest · Done (`tasks / subtasks`) per actor, longest total first
 * (server order); the UI pseudo agent is drawn muted. `now` (the response's `generatedAt`) feeds the
 * "Last active" tooltip of the name.
 */
export function AgentsCard({ agents, now }: { agents: readonly AgentMetrics[]; now: number }) {
  const columns: MetricsColumn<AgentMetrics>[] = [
    {
      header: 'Agent',
      cell: (a) => a.name,
      className: (a) => `max-w-48 truncate ${a.agentId === null ? 'text-muted' : 'font-semibold'}`,
      tip: (a) => (a.lastActiveAt ? `Last active ${timeAgo(a.lastActiveAt, now)}` : undefined),
    },
    { header: 'Sessions', cell: (a) => a.sessions },
    { header: 'Total', cell: (a) => formatDuration(a.totalSessionMs) },
    { header: 'Longest', cell: (a) => formatDuration(a.longestSessionMs) },
    { header: 'Done', cell: (a) => <DoneCell agent={a} />, tip: (a) => `${a.tasksCompleted} tasks, ${a.subtasksCompleted} subtasks` },
  ];
  return (
    <SectionCard title="Agents" headingId="metrics-agents" padding="md" className="min-w-0 flex-[2_1_380px] gap-2.5">
      {agents.length === 0 ? (
        <p className="text-[13px] text-muted">No agent sessions in this window.</p>
      ) : (
        <MetricsTable columns={columns} rows={agents} rowKey={(a) => a.agentId ?? 'ui'} className="min-w-[380px]" />
      )}
      <p className="text-[13px] text-muted">Done counts tasks / subtasks completed in this window.</p>
    </SectionCard>
  );
}
