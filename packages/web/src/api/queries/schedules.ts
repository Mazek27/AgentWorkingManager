import type { CreateScheduleInput, Schedule, ScheduleRunResult, UpdateScheduleInput } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateSchedules, invalidateTask } from '@/api/queries/invalidation';

/** Recurring-task schedules of the project, by name (CONTRACT "Recurring tasks"). */
export function useSchedules(projectId: string) {
  return useQuery({
    queryKey: keys.schedules(projectId),
    queryFn: () => apiFetch<Schedule[]>('/api/projects/' + encodeURIComponent(projectId) + '/schedules'),
  });
}

/** Creates a schedule as the human (UI); a duplicate name fails with ApiError 409, a bad cron / zone with 400. */
export function useCreateSchedule(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateScheduleInput) =>
      apiFetch<Schedule>('/api/projects/' + encodeURIComponent(projectId) + '/schedules', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateSchedules(qc, projectId),
  });
}

/** Edits a schedule; `null` clears description / template / milestone; renaming to a taken name fails with 409. */
export function useUpdateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateScheduleInput }) =>
      apiFetch<Schedule>('/api/schedules/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateSchedules(qc, vars.projectId),
  });
}

/** Deletes a schedule; the tasks it created stay. */
export function useDeleteSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/schedules/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateSchedules(qc, vars.projectId),
  });
}

/** "Run now": creates the schedule's task at once (also while paused); its next scheduled run is unchanged. */
export function useRunSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<ScheduleRunResult>('/api/schedules/' + encodeURIComponent(id) + '/run', { method: 'POST' }),
    onSuccess: (result, vars) => invalidateTask(qc, vars.projectId, result.taskId),
    onSettled: (_data, _err, vars) => invalidateSchedules(qc, vars.projectId),
  });
}
