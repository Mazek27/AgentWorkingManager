import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateMilestoneInput, Milestone, MilestoneWithCounts, UpdateMilestoneInput } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateMilestones } from '@/api/queries/invalidation';

/** Milestones of the project, by name, with task counts. */
export function useMilestones(projectId: string) {
  return useQuery({
    queryKey: keys.milestones(projectId),
    queryFn: () => apiFetch<MilestoneWithCounts[]>('/api/projects/' + encodeURIComponent(projectId) + '/milestones'),
  });
}

/** Creates a milestone as the human (UI); a duplicate name fails with ApiError 409. */
export function useCreateMilestone(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateMilestoneInput) =>
      apiFetch<Milestone>('/api/projects/' + encodeURIComponent(projectId) + '/milestones', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateMilestones(qc, projectId),
  });
}

/** Edits a milestone; renaming to a taken name fails with ApiError 409. */
export function useUpdateMilestone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateMilestoneInput }) =>
      apiFetch<Milestone>('/api/milestones/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateMilestones(qc, vars.projectId),
  });
}

/** Deletes a milestone; its tasks stay and lose their milestone (the server emits task.changed). */
export function useDeleteMilestone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/milestones/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateMilestones(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}
