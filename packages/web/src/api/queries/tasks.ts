import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateTaskInput, MoveTaskInput, TaskDetail, TaskFilter, TaskWithCounts, Trash, UpdateTaskInput } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateTask } from '@/api/queries/invalidation';
import { taskFilterQueryString } from '@/lib/taskFilters';
import { moveBefore } from '@/lib/reorder';

/**
 * Tasks of the project; with `filter`, the server-filtered list (CONTRACT "Task list filters"). The key
 * extends keys.tasks(projectId), so every task/subtask/agent invalidation refetches filtered lists too.
 */
export function useTasks(projectId: string, filter?: TaskFilter) {
  return useQuery({
    queryKey: filter ? [...keys.tasks(projectId), filter] : keys.tasks(projectId),
    queryFn: () =>
      apiFetch<TaskWithCounts[]>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks${taskFilterQueryString(filter)}`,
      ),
    // Keep the previous result on screen while a new filter loads (no flicker while typing).
    placeholderData: filter ? keepPreviousData : undefined,
  });
}

/** One task; a task in the trash is returned too (with `deletedAt`), so its page can offer Restore. */
export function useTask(id: string) {
  return useQuery({
    queryKey: keys.task(id),
    queryFn: () => apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}?includeDeleted=true`),
  });
}

/** The project's trash (CONTRACT "Soft delete"); refreshed by task / subtask events. */
export function useTrash(projectId: string) {
  return useQuery({
    queryKey: keys.trash(projectId),
    queryFn: () => apiFetch<Trash>(`/api/projects/${encodeURIComponent(projectId)}/trash`),
  });
}

export function useCreateTask(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<CreateTaskInput, 'projectId'>) =>
      apiFetch<TaskDetail>('/api/tasks', {
        method: 'POST',
        ...jsonBody({ ...input, projectId }),
      }),
    onSettled: (task) => {
      if (task) invalidateTask(qc, projectId, task.id);
      void qc.invalidateQueries({ queryKey: keys.tasks(projectId) });
      void qc.invalidateQueries({ queryKey: keys.projects() });
      void qc.invalidateQueries({ queryKey: keys.activity(projectId) });
    },
  });
}

export interface UpdateTaskVars {
  id: string;
  projectId: string;
  patch: UpdateTaskInput;
}

export function useUpdateTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(patch),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.id),
  });
}

export interface MoveTaskVars extends MoveTaskInput {
  id: string;
}

/**
 * `POST /api/tasks/:id/move` (CONTRACT "Reordering"): optimistic reorder of every cached task list of the project
 * (filtered ones too), rolled back on error; the refetch after settling (and SSE) brings the server order.
 */
export function useMoveTask(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: MoveTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/move`, { method: 'POST', ...jsonBody(input) }),
    onMutate: async (vars) => {
      const prefix = keys.tasks(projectId);
      await qc.cancelQueries({ queryKey: prefix });
      const previous = qc.getQueriesData<TaskWithCounts[]>({ queryKey: prefix });
      qc.setQueriesData<TaskWithCounts[]>({ queryKey: prefix }, (list) =>
        list
          ? moveBefore(list, vars.id, vars.beforeId ?? null).map((t) =>
              t.id === vars.id && vars.status ? { ...t, status: vars.status } : t,
            )
          : list,
      );
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      for (const [key, data] of ctx?.previous ?? []) qc.setQueryData(key, data);
    },
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, projectId, vars.id),
  });
}

/** Archives the project's done tasks untouched for `olderThanDays` days (0 = all of them). */
export function useArchiveDone(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (olderThanDays: number) =>
      apiFetch<{ archived: number }>(`/api/projects/${encodeURIComponent(projectId)}/archive-done`, {
        method: 'POST',
        ...jsonBody({ olderThanDays }),
      }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
      // The server emits project-level events only; refresh any open task detail too.
      void qc.invalidateQueries({ queryKey: ['task'] });
    },
  });
}

export interface DeleteTaskVars {
  id: string;
  projectId: string;
}

export function useDeleteTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteTaskVars) =>
      apiFetch<void>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    // The task moves to the trash (its page still opens, read-only), so its query is refreshed, not removed.
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId, taskId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.id });
    },
  });
}

export interface RestoreTaskVars {
  id: string;
  projectId: string;
}

export function useRestoreTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: RestoreTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId, taskId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.id });
    },
  });
}
