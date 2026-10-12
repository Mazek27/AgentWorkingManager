import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Agent, UpdateAgentInput } from '@awm/shared';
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

/** Sets or clears (`role: null`) an agent's role (`PATCH /api/agents/:id`, CONTRACT "Agent roles"). */
export function useUpdateAgentRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, role }: { id: string } & UpdateAgentInput) =>
      apiFetch<Agent>('/api/agents/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody({ role }) }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.agents() }),
  });
}
