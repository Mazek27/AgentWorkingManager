import type {
  CreateMilestoneInput,
  Milestone,
  MilestoneForecast,
  MilestonesPage,
  MilestoneWithCounts,
  TaskCardPage,
  UpdateMilestoneInput,
} from '@awm/shared';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateMilestones } from '@/api/queries/invalidation';
import { milestoneTaskPageParams, nextTaskPageParam, taskPageQueryString } from '@/lib/tasks/taskPages';

/** Milestones per page of the Milestones tab. */
export const MILESTONES_PAGE = 10;

/** One page (1-based) of the Milestones tab; the previous page stays on screen while the next loads. */
export function useMilestonesPage(projectId: string, page: number) {
  return useQuery({
    queryKey: keys.milestonesPage(projectId, page),
    queryFn: () =>
      apiFetch<MilestonesPage>(
        `/api/projects/${encodeURIComponent(projectId)}/milestones/page?limit=${MILESTONES_PAGE}&offset=${(page - 1) * MILESTONES_PAGE}`,
      ),
    placeholderData: keepPreviousData,
  });
}

/** Tasks per page of an expanded milestone row. */
export const MILESTONE_TASKS_PAGE = 10;

/**
 * Tasks of one milestone, a page at a time, archived ones included (the row's "Tasks (N)" counts them too); lazy:
 * fetches only while `enabled` (the row is expanded).
 */
export function useMilestoneTasks(projectId: string, milestoneId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: keys.milestoneTasks(projectId, milestoneId),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<TaskCardPage>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/page${taskPageQueryString(milestoneTaskPageParams(milestoneId, MILESTONE_TASKS_PAGE, 'card'), pageParam)}`,
      ),
    getNextPageParam: nextTaskPageParam,
  });
}

/** Burn-down + ETA + risk of one milestone (CONTRACT "Milestone forecast"); fetches only while `enabled`. */
export function useMilestoneForecast(projectId: string, milestoneId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.milestoneForecast(projectId, milestoneId),
    enabled,
    queryFn: () => apiFetch<MilestoneForecast>(`/api/milestones/${encodeURIComponent(milestoneId)}/forecast`),
  });
}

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
