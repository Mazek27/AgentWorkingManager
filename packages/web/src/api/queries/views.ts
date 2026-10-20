import type { CreateViewInput, SavedView, UpdateViewInput } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateViews } from '@/api/queries/invalidation';

/** Saved views of the project, by name (`enabled: false` while there is no project, e.g. in the sidebar). */
export function useViews(projectId: string, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: keys.views(projectId),
    queryFn: () => apiFetch<SavedView[]>('/api/projects/' + encodeURIComponent(projectId) + '/views'),
    enabled: enabled && projectId !== '',
  });
}

/** Saves a view as the human (UI); a taken name or the 50-view cap fails with ApiError 409. */
export function useCreateView(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateViewInput) =>
      apiFetch<SavedView>('/api/projects/' + encodeURIComponent(projectId) + '/views', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateViews(qc, projectId),
  });
}

/** Renames a view / sets or unsets its default; renaming to a taken name fails with ApiError 409. */
export function useUpdateView(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateViewInput }) =>
      apiFetch<SavedView>(`/api/projects/${encodeURIComponent(projectId)}/views/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(patch),
      }),
    onSettled: () => invalidateViews(qc, projectId),
  });
}

export function useDeleteView(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string }) =>
      apiFetch<void>(`/api/projects/${encodeURIComponent(projectId)}/views/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    onSettled: () => invalidateViews(qc, projectId),
  });
}
