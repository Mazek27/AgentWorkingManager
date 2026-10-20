import type { CreateFieldInput, CustomField, CustomFieldWithCount, UpdateFieldInput } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateFields } from '@/api/queries/invalidation';

/** Custom field definitions of the project in position order, with live task counts; archived ones only on request. */
export function useFields(projectId: string, { includeArchived = false }: { includeArchived?: boolean } = {}) {
  return useQuery({
    queryKey: keys.fieldsList(projectId, includeArchived),
    queryFn: () =>
      apiFetch<CustomFieldWithCount[]>(
        '/api/projects/' + encodeURIComponent(projectId) + '/fields' + (includeArchived ? '?includeArchived=true' : ''),
      ),
  });
}

/** Creates a field; a duplicate name (any case) or the field cap fails with ApiError 409. */
export function useCreateField(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateFieldInput) =>
      apiFetch<CustomField>('/api/projects/' + encodeURIComponent(projectId) + '/fields', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => {
      invalidateFields(qc, projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId });
    },
  });
}

/** Renames / reorders / archives a field or replaces its options (`patch.options` is the full list); a taken name fails with 409. */
export function useUpdateField() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateFieldInput }) =>
      apiFetch<CustomField>('/api/fields/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => {
      invalidateFields(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Deletes an archived field and its values (409 while it is not archived). */
export function useDeleteField() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/fields/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateFields(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}
