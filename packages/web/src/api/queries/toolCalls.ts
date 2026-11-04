import { ToolCallsResultSchema } from '@awm/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/**
 * An agent's live tool-call trace (`GET /api/agents/:id/tool-calls`, CONTRACT "Tool-call trace"), newest first.
 * Fetched only while `enabled` (the agent's project has `toolTrace` on); `agent.tool_calls` events refetch it.
 */
export function agentToolCallsQuery(agentId: string, enabled: boolean) {
  return {
    queryKey: keys.agentToolCalls(agentId),
    queryFn: async () =>
      ToolCallsResultSchema.parse(await apiFetch<unknown>(`/api/agents/${encodeURIComponent(agentId)}/tool-calls`)),
    enabled,
  };
}

export function useAgentToolCalls(agentId: string, enabled: boolean) {
  return useQuery(agentToolCallsQuery(agentId, enabled));
}
