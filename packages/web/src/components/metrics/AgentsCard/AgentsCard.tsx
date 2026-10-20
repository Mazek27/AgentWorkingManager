import type { Agent, AgentMetrics, AgentOpenDone } from '@awm/shared';
import { useState } from 'react';
import { SectionCard } from '@/components/common/SectionCard';
import { AgentStateCell } from '@/components/metrics/AgentStateCell';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { type MetricsColumn, MetricsTable } from '@/components/metrics/MetricsTable';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { metricsAgentState } from '@/lib/agents/agents';
import { formatDuration, timeAgo } from '@/lib/format';
import { METRICS_TOP_TASKS, topN } from '@/lib/projects/metrics';
import { cn } from '@/lib/utils';

interface DetailRow {
  key: string;
  name: string;
  agentId: string | null;
  metrics: AgentMetrics | null;
  open: number;
  done: number;
}

/** Merge `agents` with `byAgent` by agentId; byAgent rows of unlisted agents (e.g. the UI row) are appended. */
function detailRows(agents: readonly AgentMetrics[], byAgent: readonly AgentOpenDone[]): DetailRow[] {
  const counts = new Map(byAgent.map((b) => [b.agentId, b]));
  const rows: DetailRow[] = agents.map((a) => ({
    key: a.agentId ?? 'ui',
    name: a.name,
    agentId: a.agentId,
    metrics: a,
    open: counts.get(a.agentId)?.open ?? 0,
    done: counts.get(a.agentId)?.done ?? 0,
  }));
  const listed = new Set(agents.map((a) => a.agentId));
  for (const b of byAgent) {
    if (!listed.has(b.agentId))
      rows.push({
        key: b.agentId ?? 'ui',
        name: b.name,
        agentId: b.agentId,
        metrics: null,
        open: b.open,
        done: b.done,
      });
  }
  return rows;
}

function AgentDetails({
  agents,
  byAgent,
  now,
}: {
  agents: readonly AgentMetrics[];
  byAgent: readonly AgentOpenDone[];
  now: number;
}) {
  const m = (r: DetailRow, f: (a: AgentMetrics) => string | number): string | number =>
    r.metrics ? f(r.metrics) : '-';
  const columns: MetricsColumn<DetailRow>[] = [
    {
      header: 'Agent',
      cell: (r) => r.name,
      className: (r) => `max-w-48 truncate ${r.agentId === null ? 'text-muted' : 'font-semibold'}`,
      tip: (r) => (r.metrics?.lastActiveAt ? `Last active ${timeAgo(r.metrics.lastActiveAt, now)}` : undefined),
    },
    { header: 'Sessions', cell: (r) => m(r, (a) => a.sessions) },
    { header: 'Longest', cell: (r) => m(r, (a) => formatDuration(a.longestSessionMs)) },
    { header: 'Open', headerTip: 'Open: assigned tasks not done', cell: (r) => r.open },
    { header: 'Done', headerTip: 'Done: tasks completed in the throughput weeks', cell: (r) => r.done },
    {
      header: 'Completed',
      headerTip: 'Tasks / subtasks completed in the window',
      cell: (r) => (r.metrics ? `${r.metrics.tasksCompleted} / ${r.metrics.subtasksCompleted}` : '-'),
    },
  ];
  return (
    <Collapsible className="mt-1.5 border-t border-line pt-2">
      <CollapsibleTrigger>Details</CollapsibleTrigger>
      <CollapsibleContent forceMount className="mt-2 data-[state=closed]:hidden">
        <MetricsTable
          columns={columns}
          rows={detailRows(agents, byAgent)}
          rowKey={(r) => r.key}
          className="min-w-[420px]"
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * "Agents" card: one row per actor (server order, longest total first): state dot + word (joined from
 * `projectAgents` by agentId, which includes removed agents: those show a grey `gone`; the UI pseudo agent and unknown agents have no state) · name · `N done` chip
 * (tasks completed) · total session time. A "Details" disclosure under the rows holds the rest: sessions, longest
 * session, tasks / subtasks completed and the open / done counts per assignee (`byAgent`).
 */
export function AgentsCard({
  agents,
  projectAgents = [],
  byAgent,
  now,
}: {
  agents: readonly AgentMetrics[];
  projectAgents?: readonly Agent[];
  byAgent?: readonly AgentOpenDone[];
  now: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? agents : topN(agents, METRICS_TOP_TASKS);
  const live = new Map(projectAgents.map((a) => [a.id, a]));
  return (
    <SectionCard title="Agents" headingId="metrics-agents" padding="sm" className="min-w-0 gap-0 pb-1.5">
      {agents.length === 0 ? (
        <p className="text-[13px] text-muted">No agent sessions in this window.</p>
      ) : (
        <ul className="flex flex-col">
          {shown.map((a) => {
            const known = a.agentId ? live.get(a.agentId) : undefined;
            return (
              <MetricsRow
                key={a.agentId ?? 'ui'}
                lead={<AgentStateCell state={known ? metricsAgentState(known, now) : null} />}
                title={<span className={cn(a.agentId === null ? 'text-muted' : 'font-semibold')}>{a.name}</span>}
                className="gap-3"
              >
                <Badge tone="neutral" mono ring>
                  {a.tasksCompleted} done
                </Badge>
                <span className="min-w-11 shrink-0 whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-muted">
                  {formatDuration(a.totalSessionMs)}
                </span>
              </MetricsRow>
            );
          })}
        </ul>
      )}
      {agents.length > METRICS_TOP_TASKS && (
        <Button variant="link" className="mt-1.5 self-start" onClick={() => setShowAll((v) => !v)}>
          {showAll ? `Show top ${METRICS_TOP_TASKS}` : 'Show all'}
        </Button>
      )}
      {(agents.length > 0 || (byAgent?.length ?? 0) > 0) && (
        <AgentDetails agents={agents} byAgent={byAgent ?? []} now={now} />
      )}
    </SectionCard>
  );
}
