import { useQuery } from '@tanstack/react-query';
import type { Agent } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

/** Every registered agent across projects (`GET /api/agents`); refreshed on `agent.changed`. */
export function useAgents() {
  return useQuery({
    queryKey: keys.agents(),
    queryFn: () => apiFetch<Agent[]>('/api/agents'),
  });
}

export function useProjectAgents(projectId: string) {
  return useQuery({
    queryKey: keys.agentsFor(projectId),
    queryFn: () => apiFetch<Agent[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`),
  });
}
