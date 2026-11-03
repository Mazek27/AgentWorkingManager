import type { HandoffFeedback, SetHandoffFeedbackInput } from '@awm/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateTask } from '@/api/queries/invalidation';

export interface RateHandoffVars {
  id: string;
  projectId: string;
  /** `null` removes the caller's rating. */
  rating: SetHandoffFeedbackInput | null;
}

/**
 * Rates the task's latest handoff (`PUT` / `DELETE /api/tasks/:id/handoff-feedback`, CONTRACT "Handoff feedback"); the
 * task detail (and the metrics) refetch afterwards.
 */
export function useRateHandoff() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, rating }: RateHandoffVars) => {
      const path = `/api/tasks/${encodeURIComponent(id)}/handoff-feedback`;
      return rating
        ? apiFetch<HandoffFeedback>(path, { method: 'PUT', ...jsonBody(rating) })
        : apiFetch<undefined>(path, { method: 'DELETE' });
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.id),
  });
}
