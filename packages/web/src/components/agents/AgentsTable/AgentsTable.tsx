import { AGENT_GRID, AgentRow, type AgentRowData } from '@/components/agents/AgentRow';
import { cardVariants } from '@/components/ui/Card';
import { eyebrowClass } from '@/components/ui/Eyebrow';
import { sortAgentRows } from '@/lib/agents/agents';

/** The agents table card (horizontal scroll under 860px): eyebrow header row + one `AgentRow` per agent. */
export function AgentsTable({
  rows,
  now,
  emptyText,
}: {
  rows: readonly AgentRowData[];
  now: number;
  emptyText: string;
}) {
  return (
    <div className={cardVariants({ className: 'overflow-x-auto' })}>
      <div className="min-w-[860px]">
        <div className={`${AGENT_GRID} border-b border-line py-2.5 ${eyebrowClass}`}>
          <span>Agent</span>
          <span>Project</span>
          <span>State</span>
          <span>Current task</span>
          <span>Session</span>
          <span>Last seen</span>
        </div>
        {rows.length === 0 ? (
          <p className="px-[18px] py-6 text-sm text-muted">{emptyText}</p>
        ) : (
          sortAgentRows(rows).map((r) => <AgentRow key={r.agent.id} row={r} now={now} />)
        )}
      </div>
    </div>
  );
}
