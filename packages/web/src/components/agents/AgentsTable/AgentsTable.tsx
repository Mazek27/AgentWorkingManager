import { card, eyebrow } from '@/lib/ui';
import { AGENT_GRID, AgentRow, type AgentRowData } from '@/components/agents/AgentRow';

const RANK: Record<AgentRowData['state'], number> = { waiting: 0, live: 1, idle: 2, stale: 3 };

/** Rows ordered waiting → live → idle → stale, newest-seen first within a state, then by name. */
export function sortAgentRows(rows: readonly AgentRowData[]): AgentRowData[] {
  return [...rows].sort(
    (a, b) =>
      RANK[a.state] - RANK[b.state] ||
      Date.parse(b.agent.lastSeenAt) - Date.parse(a.agent.lastSeenAt) ||
      a.agent.name.localeCompare(b.agent.name),
  );
}

/** The agents table card (horizontal scroll under 860px): eyebrow header row + one `AgentRow` per agent. */
export function AgentsTable({ rows, now, emptyText }: { rows: readonly AgentRowData[]; now: number; emptyText: string }) {
  return (
    <div className={`${card} overflow-x-auto`}>
      <div className="min-w-[860px]">
        <div className={`${AGENT_GRID} border-b border-line py-2.5 ${eyebrow}`}>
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
