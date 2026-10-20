import type { CreateLabelInput, Label, LabelWithCount, UpdateLabelInput } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateLabels } from '@/api/queries/invalidation';

/** Labels of the project, by name, with live task counts. */
export function useLabels(projectId: string) {
  return useQuery({
    queryKey: keys.labels(projectId),
    queryFn: () => apiFetch<LabelWithCount[]>('/api/projects/' + encodeURIComponent(projectId) + '/labels'),
  });
}

/** Creates a label as the human (UI); a duplicate name or the 50-label cap fails with ApiError 409. */
export function useCreateLabel(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateLabelInput) =>
      apiFetch<Label>('/api/projects/' + encodeURIComponent(projectId) + '/labels', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateLabels(qc, projectId),
  });
}

/** Renames / recolours a label; renaming to a taken name fails with ApiError 409. Task chips refresh too. */
export function useUpdateLabel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateLabelInput }) =>
      apiFetch<Label>('/api/labels/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => {
      invalidateLabels(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Deletes a label; its tasks stay and lose it (the server emits task.changed). */
export function useDeleteLabel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/labels/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateLabels(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}
