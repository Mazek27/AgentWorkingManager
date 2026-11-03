import type { ReactNode } from 'react';
import { useAgentToolCalls, useProjects } from '@/api/queries';
import { ToolCallCard } from '@/components/ui/ToolCallCard';
import { ToolCallGroup } from '@/components/ui/ToolCallGroup';

export const AGENT_TOOL_CALLS_SHOWN = 10;

/**
 * An agent's live tool-call trace (CONTRACT "Tool-call trace") as a folded ToolCallGroup of its newest calls (at most
 * `limit`, newest first). Renders nothing (and fetches nothing) while the agent's project has `toolTrace` off, and
 * nothing when the agent has no buffered calls. `wrap` puts the group into a frame (a page section) that should
 * only show together with calls. `agent.tool_calls` events refetch it.
 */
export function AgentToolCalls({
  agentId,
  projectId,
  limit = AGENT_TOOL_CALLS_SHOWN,
  defaultOpen,
  className,
  wrap,
}: {
  agentId: string;
  projectId: string;
  limit?: number;
  defaultOpen?: boolean;
  className?: string;
  wrap?: (group: ReactNode) => ReactNode;
}) {
  const projects = useProjects();
  const enabled = projects.data?.find((p) => p.id === projectId)?.toolTrace === true;
  const trace = useAgentToolCalls(agentId, enabled);
  const calls = enabled && trace.data?.enabled ? trace.data.calls.slice(0, limit) : [];
  if (calls.length === 0) return null;
  const group = (
    <ToolCallGroup calls={calls} defaultOpen={defaultOpen} className={className}>
      {calls.map((c) => (
        <ToolCallCard key={c.id} name={c.tool} summary={c.summary} status={c.status} ms={c.ms} />
      ))}
    </ToolCallGroup>
  );
  return wrap ? wrap(group) : group;
}
