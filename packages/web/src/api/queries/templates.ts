import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateTemplateInput, TaskTemplate, UpdateTemplateInput } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateTemplates } from '@/api/queries/invalidation';

/** Task templates of the project, by name. */
export function useTemplates(projectId: string) {
  return useQuery({
    queryKey: keys.templates(projectId),
    queryFn: () => apiFetch<TaskTemplate[]>('/api/projects/' + encodeURIComponent(projectId) + '/templates'),
  });
}

/** Creates a template as the human (UI); a duplicate name fails with ApiError 409. */
export function useCreateTemplate(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTemplateInput) =>
      apiFetch<TaskTemplate>('/api/projects/' + encodeURIComponent(projectId) + '/templates', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateTemplates(qc, projectId),
  });
}

/** Edits a template; renaming to a taken name fails with ApiError 409. */
export function useUpdateTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateTemplateInput }) =>
      apiFetch<TaskTemplate>('/api/templates/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateTemplates(qc, vars.projectId),
  });
}

export function useDeleteTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/templates/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateTemplates(qc, vars.projectId),
  });
}
