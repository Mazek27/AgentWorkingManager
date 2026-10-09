import { useQuery } from '@tanstack/react-query';
import type { Agent } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/**
 * Every registered agent across projects (`GET /api/agents`); refreshed on `agent.changed`. Agents removed by the
 * project's cleanup are hidden unless `includeRemoved`.
 */
export function useAgents(opts: { includeRemoved?: boolean } = {}) {
  const includeRemoved = opts.includeRemoved === true;
  return useQuery({
    queryKey: includeRemoved ? keys.agentsWithRemoved() : keys.agents(),
    queryFn: () => apiFetch<Agent[]>(includeRemoved ? '/api/agents?includeRemoved=true' : '/api/agents'),
  });
}

export function useProjectAgents(projectId: string) {
  return useQuery({
    queryKey: keys.agentsFor(projectId),
    queryFn: () => apiFetch<Agent[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`),
  });
}
