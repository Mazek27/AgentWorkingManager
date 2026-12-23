import type { Agent, AgentCost, UpdateAgentInput } from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { agentListPrefixes, keys } from '@/api/keys';

/**
 * Every registered agent across projects (`GET /api/agents`); refreshed on `agent.changed`. Agents removed by the
 * project's cleanup are hidden unless `includeRemoved`; `removedRelatives` (the agent tree) adds only those in the
 * parent tree of an agent still on the board. The previous list stays on screen while the other one loads.
 */
export function useAgents(opts: { includeRemoved?: boolean; removedRelatives?: boolean } = {}) {
  const param = opts.includeRemoved ? 'includeRemoved' : opts.removedRelatives ? 'removedRelatives' : null;
  return useQuery({
    queryKey:
      param === 'includeRemoved'
        ? keys.agentsWithRemoved()
        : param === 'removedRelatives'
          ? keys.agentsWithRelatives()
          : keys.agents(),
    queryFn: () => apiFetch<Agent[]>(param ? `/api/agents?${param}=true` : '/api/agents'),
    placeholderData: keepPreviousData,
  });
}

/** Measured effort cost of every agent (`GET /api/agents/effort`), refreshed by `subtask.changed` (an effort write emits it; see `invalidateForEvent`), not polled; `enabled` false skips it. */
export function useAgentCosts(enabled = true) {
  return useQuery({
    queryKey: keys.agentsEffort(),
    queryFn: () => apiFetch<AgentCost[]>('/api/agents/effort'),
    enabled,
  });
}

/**
 * The project's agents; `enabled` false skips the request (tabs that do not use them). `includeRemoved` also returns
 * the agents removed by the project's cleanup (Metrics: actors in the history still need a state).
 */
export function useProjectAgents(projectId: string, enabled = true, opts: { includeRemoved?: boolean } = {}) {
  const includeRemoved = opts.includeRemoved === true;
  const url = `/api/projects/${encodeURIComponent(projectId)}/agents`;
  return useQuery({
    queryKey: includeRemoved ? keys.agentsForWithRemoved(projectId) : keys.agentsFor(projectId),
    queryFn: () => apiFetch<Agent[]>(includeRemoved ? `${url}?includeRemoved=true` : url),
    enabled,
  });
}

/**
 * After a pause / stop change: the agent lists, the overview and open task pages (their assignee chip and banner);
 * the server's `agent.changed` / `task.changed` events refresh them too.
 */
function useInvalidateAgentControl() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      ...agentListPrefixes().map((queryKey) => qc.invalidateQueries({ queryKey })),
      qc.invalidateQueries({ queryKey: keys.overview() }),
      qc.invalidateQueries({ queryKey: keys.taskDetails() }),
    ]);
}

/**
 * Pauses (`paused: true`, optional `reason`) or resumes (`paused: false`) an agent (`PATCH /api/agents/:id`,
 * CONTRACT "Agent pause and stop"; humans only).
 */
export function usePauseAgent() {
  const invalidate = useInvalidateAgentControl();
  return useMutation({
    mutationFn: ({ id, paused, reason }: { id: string; paused: boolean; reason?: string | null }) =>
      apiFetch<Agent>(`/api/agents/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(paused ? { paused, reason: reason?.trim() || null } : { paused }),
      }),
    onSettled: invalidate,
  });
}

/** Asks an agent to stop (`POST /api/agents/:id/stop`): it releases its task with a note and ends its turn. */
export function useStopAgent() {
  const invalidate = useInvalidateAgentControl();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string | null }) =>
      apiFetch<Agent>(`/api/agents/${encodeURIComponent(id)}/stop`, {
        method: 'POST',
        ...jsonBody(reason?.trim() ? { reason: reason.trim() } : {}),
      }),
    onSettled: invalidate,
  });
}

/** Cancels a pending stop request (`DELETE /api/agents/:id/stop`). */
export function useCancelStop() {
  const invalidate = useInvalidateAgentControl();
  return useMutation({
    mutationFn: ({ id }: { id: string }) =>
      apiFetch<Agent>(`/api/agents/${encodeURIComponent(id)}/stop`, { method: 'DELETE' }),
    onSettled: invalidate,
  });
}

/** Sets or clears (`role: null`) an agent's role (`PATCH /api/agents/:id`, CONTRACT "Agent roles"). */
export function useUpdateAgentRole() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, role }: { id: string } & UpdateAgentInput) =>
      apiFetch<Agent>(`/api/agents/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody({ role }) }),
    onSettled: () => Promise.all(agentListPrefixes().map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
}
