import { Link } from 'react-router';
import { EmptyState } from '../components/EmptyState';
import { btn } from '../lib/ui';

/** `/agents` placeholder (the cross-project agents table lands with UI-A T12). */
export function AgentsPage() {
  return (
    <div className="flex flex-col gap-5">
      <h1 className="text-2xl font-bold tracking-[-0.01em]">Agents</h1>
      <EmptyState
        title="Agents table coming soon"
        description="Every agent registered through the MCP server, across projects. The Overview lists the live ones for now."
      >
        <Link to="/overview" className={btn}>
          Open the Overview
        </Link>
      </EmptyState>
    </div>
  );
}
