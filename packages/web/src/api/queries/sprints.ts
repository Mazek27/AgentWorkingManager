import type {
  CompleteSprintInput,
  CompleteSprintResult,
  CreateSprintInput,
  Sprint,
  SprintWithStats,
  Status,
  TaskCard,
  UpdateSprintInput,
} from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateSprints } from '@/api/queries/invalidation';

/** Sprints of the project with stats: active first, planned by start date, completed newest first. */
export function useSprints(projectId: string) {
  return useQuery({
    queryKey: keys.sprints(projectId),
    queryFn: () => apiFetch<SprintWithStats[]>('/api/projects/' + encodeURIComponent(projectId) + '/sprints'),
  });
}

/** Creates a planned sprint as the human (UI); a taken name fails with ApiError 409. */
export function useCreateSprint(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSprintInput) =>
      apiFetch<Sprint>('/api/projects/' + encodeURIComponent(projectId) + '/sprints', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateSprints(qc, projectId),
  });
}

/** Edits a planned / active sprint; a taken name or a completed sprint fails with ApiError 409. */
export function useUpdateSprint() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateSprintInput }) =>
      apiFetch<Sprint>('/api/sprints/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateSprints(qc, vars.projectId),
  });
}

/** Starts a planned sprint; 409 when another sprint is active. */
export function useStartSprint() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<Sprint>('/api/sprints/' + encodeURIComponent(id) + '/start', { method: 'POST' }),
    onSettled: (_data, _err, vars) => invalidateSprints(qc, vars.projectId),
  });
}

/** Completes the active sprint and carries its open tasks over (`{ sprint, moved }`). */
export function useCompleteSprint() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; projectId: string; input: CompleteSprintInput }) =>
      apiFetch<CompleteSprintResult>('/api/sprints/' + encodeURIComponent(id) + '/complete', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: (_data, _err, vars) => {
      invalidateSprints(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Deletes a planned sprint; its tasks go back to the backlog. */
export function useDeleteSprint() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/sprints/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateSprints(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Which tasks a planning panel lists: `sprint` = `none` (backlog) or a sprint id; `statuses` empty = every status. */
export interface SprintTasksParams {
  sprint: string;
  statuses?: readonly Status[];
}

/**
 * Tasks of one planning panel (`GET /tasks?sprint=..&status=..`; archived ones are excluded by the server default).
 * Keyed by keys.sprintPlan (a task-list family: taskListPrefixes), so task / subtask / sprint events and the update /
 * bulk mutations refetch it.
 */
export function useSprintTasks(
  projectId: string,
  { sprint, statuses = [] }: SprintTasksParams,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const params = new URLSearchParams({ sprint, view: 'card' });
  if (statuses.length > 0) params.set('status', statuses.join(','));
  return useQuery({
    // The view is part of the key, so a card list never shares a cache entry with a full-row one.
    queryKey: [...keys.sprintPlan(projectId, sprint, statuses.join(',')), 'card'],
    queryFn: () =>
      apiFetch<TaskCard[]>('/api/projects/' + encodeURIComponent(projectId) + '/tasks?' + params.toString()),
    enabled,
    placeholderData: keepPreviousData,
  });
}
