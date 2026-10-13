import type { AgentMetrics, AgentOpenDone } from '@awm/shared';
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

/** A table row: the session metrics (none for an agent that only has open/done counts) plus the merged counts. */
interface AgentRow {
  key: string;
  name: string;
  agentId: string | null;
  metrics: AgentMetrics | null;
  open: number;
  done: number;
}

/** Merge `agents` with `byAgent` by agentId; byAgent rows of unlisted agents (e.g. the UI row) are appended. */
export function mergeAgentRows(agents: readonly AgentMetrics[], byAgent: readonly AgentOpenDone[]): AgentRow[] {
  const counts = new Map(byAgent.map((b) => [b.agentId, b]));
  const rows: AgentRow[] = agents.map((a) => ({
    key: a.agentId ?? 'ui',
    name: a.name,
    agentId: a.agentId,
    metrics: a,
    open: counts.get(a.agentId)?.open ?? 0,
    done: counts.get(a.agentId)?.done ?? 0,
  }));
  const listed = new Set(agents.map((a) => a.agentId));
  for (const b of byAgent) {
    if (!listed.has(b.agentId)) rows.push({ key: b.agentId ?? 'ui', name: b.name, agentId: b.agentId, metrics: null, open: b.open, done: b.done });
  }
  return rows;
}

/**
 * "Agents" card: Agent · Sessions · Total · Longest · Done (`tasks / subtasks`) per actor, longest total first
 * (server order); the UI pseudo agent is drawn muted. `now` (the response's `generatedAt`) feeds the
 * "Last active" tooltip of the name.
 */
export function AgentsCard({ agents, byAgent, now }: { agents: readonly AgentMetrics[]; byAgent?: readonly AgentOpenDone[]; now: number }) {
  const rows = mergeAgentRows(agents, byAgent ?? []);
  const m = (r: AgentRow, f: (a: AgentMetrics) => string | number): string | number => (r.metrics ? f(r.metrics) : '-');
  const columns: MetricsColumn<AgentRow>[] = [
    {
      header: 'Agent',
      cell: (r) => r.name,
      className: (r) => `max-w-48 truncate ${r.agentId === null ? 'text-muted' : 'font-semibold'}`,
      tip: (r) => (r.metrics?.lastActiveAt ? `Last active ${timeAgo(r.metrics.lastActiveAt, now)}` : undefined),
    },
    { header: 'Sessions', cell: (r) => m(r, (a) => a.sessions) },
    { header: 'Total', cell: (r) => m(r, (a) => formatDuration(a.totalSessionMs)) },
    { header: 'Longest', cell: (r) => m(r, (a) => formatDuration(a.longestSessionMs)) },
    ...(byAgent
      ? [
          { header: 'Open', headerTip: 'Open: assigned tasks not done', cell: (r: AgentRow) => r.open },
          { header: 'Done', headerTip: 'Done: tasks completed in the throughput weeks', cell: (r: AgentRow) => r.done },
        ]
      : []),
    {
      header: byAgent ? 'Completed' : 'Done',
      cell: (r) => (r.metrics ? <DoneCell agent={r.metrics} /> : '-'),
      tip: (r) => (r.metrics ? `${r.metrics.tasksCompleted} tasks, ${r.metrics.subtasksCompleted} subtasks` : undefined),
    },
  ];
  return (
    <SectionCard title="Agents" headingId="metrics-agents" padding="md" className="min-w-0 flex-[2_1_380px] gap-2.5">
      {rows.length === 0 ? (
        <p className="text-[13px] text-muted">No agent sessions in this window.</p>
      ) : (
        <MetricsTable columns={columns} rows={rows} rowKey={(r) => r.key} className={byAgent ? 'min-w-[520px]' : 'min-w-[380px]'} />
      )}
      <p className="text-[13px] text-muted">{byAgent ? 'Completed' : 'Done'} counts tasks / subtasks completed in this window.</p>
    </SectionCard>
  );
}
