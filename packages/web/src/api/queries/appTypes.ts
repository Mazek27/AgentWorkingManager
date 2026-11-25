import type { AppType, AppTypeWithCount, CreateAppTypeInput, UpdateAppTypeInput } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateAppTypes } from '@/api/queries/invalidation';

/** App types of the project, by name, with live task / milestone counts. */
export function useAppTypes(projectId: string) {
  return useQuery({
    queryKey: keys.appTypes(projectId),
    queryFn: () => apiFetch<AppTypeWithCount[]>(`/api/projects/${encodeURIComponent(projectId)}/app-types`),
  });
}

/** Creates an app type; a duplicate name or the 30-type cap fails with ApiError 409. */
export function useCreateAppType(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAppTypeInput) =>
      apiFetch<AppType>(`/api/projects/${encodeURIComponent(projectId)}/app-types`, {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateAppTypes(qc, projectId),
  });
}

/** Renames / recolours an app type (409 on a taken name); cards and rows refresh through task.changed. */
export function useUpdateAppType() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateAppTypeInput }) =>
      apiFetch<AppType>(`/api/app-types/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => {
      invalidateAppTypes(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Deletes an app type; tasks and milestones stay and lose it. */
export function useDeleteAppType() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>(`/api/app-types/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateAppTypes(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
      invalidateForEvent(qc, { type: 'milestone.changed', projectId: vars.projectId });
    },
  });
}
