import type { CreateDecisionInput, Decision, DecisionVote, DecisionVoter, UpdateDecisionInput } from '@awm/shared';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateDecisions } from '@/api/queries/invalidation';

/** `GET /api/projects/:id/decisions` (`taskId` = only the decisions linked to that task). */
export function decisionsUrl(projectId: string, taskId?: string): string {
  const base = `/api/projects/${encodeURIComponent(projectId)}/decisions`;
  return taskId ? `${base}?taskId=${encodeURIComponent(taskId)}` : base;
}

/** The project's decision log by number (oldest first), or one task's decisions; live via `decision.changed`. */
export function useDecisions(projectId: string, taskId?: string) {
  return useQuery({
    queryKey: keys.decisionsFor(projectId, taskId),
    queryFn: () => apiFetch<Decision[]>(decisionsUrl(projectId, taskId)),
  });
}

/** Who voted on a decision, oldest vote first (`GET /api/decisions/:id/votes`); fetched only while `enabled` (the popover is open). */
export function useDecisionVoters(projectId: string, decisionId: string, enabled = true) {
  return useQuery({
    queryKey: keys.decisionVoters(projectId, decisionId),
    queryFn: () => apiFetch<DecisionVoter[]>(`/api/decisions/${encodeURIComponent(decisionId)}/votes`),
    enabled,
  });
}

/** Records a decision as the human: `proposed` by default; `accepted` decides it at once (and supersedes `supersedesId`). */
export function useCreateDecision(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDecisionInput) =>
      apiFetch<Decision>(decisionsUrl(projectId), { method: 'POST', ...jsonBody(input) }),
    onSettled: () => invalidateDecisions(qc, projectId),
  });
}

/** Text edits and the verdict on a proposal (`status: accepted | rejected`); 409 when it is no longer proposed. */
export function useUpdateDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateDecisionInput }) =>
      apiFetch<Decision>(`/api/decisions/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateDecisions(qc, vars.projectId),
  });
}

/** Casts or changes the caller's vote on a proposed decision (`PUT /api/decisions/:id/vote`); 409 once it is decided. */
export function useVoteDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, vote }: { id: string; projectId: string; vote: DecisionVote }) =>
      apiFetch<Decision>(`/api/decisions/${encodeURIComponent(id)}/vote`, { method: 'PUT', ...jsonBody({ vote }) }),
    onSettled: (_data, _err, vars) => invalidateDecisions(qc, vars.projectId),
  });
}

/** Withdraws the caller's vote (`DELETE /api/decisions/:id/vote`). */
export function useClearDecisionVote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<Decision>(`/api/decisions/${encodeURIComponent(id)}/vote`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateDecisions(qc, vars.projectId),
  });
}

const NO_DECISIONS: Decision[] = [];

/**
 * The proposed (pending) decisions of the given projects, oldest first. Shares the project logs' query keys, so it is
 * live via `decision.changed` and costs nothing extra when a Notes tab was opened.
 */
export function usePendingDecisions(projectIds: readonly string[]) {
  const results = useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: keys.decisionsFor(projectId),
      queryFn: () => apiFetch<Decision[]>(decisionsUrl(projectId)),
    })),
  });
  const data = results.flatMap((r) => (r.data ?? NO_DECISIONS).filter((d) => d.status === 'proposed'));
  data.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return { data, isPending: results.some((r) => r.isPending), error: results.find((r) => r.error)?.error ?? null };
}
