import type { MoveSubtaskInput, Subtask, UpdateSubtaskInput } from '@awm/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateSubtask } from '@/api/queries/invalidation';
import { moveBefore } from '@/lib/tasks/reorder';
import type { TaskDetail } from './taskDetail';

export interface RestoreSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
}

export function useRestoreSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: RestoreSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface AddSubtasksVars {
  taskId: string;
  projectId: string;
  titles: string[];
}

export function useAddSubtasks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, titles }: AddSubtasksVars) =>
      apiFetch<Subtask[]>(`/api/tasks/${encodeURIComponent(taskId)}/subtasks`, {
        method: 'POST',
        ...jsonBody({ titles }),
      }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface UpdateSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
  patch: UpdateSubtaskInput;
}

export function useUpdateSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(patch),
      }),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        qc.setQueryData<TaskDetail>(key, {
          ...previous,
          subtasks: previous.subtasks.map((s) =>
            s.id === vars.id
              ? {
                  ...s,
                  ...(vars.patch.title !== undefined ? { title: vars.patch.title } : {}),
                  ...(vars.patch.status !== undefined ? { status: vars.patch.status } : {}),
                  ...(vars.patch.notes !== undefined ? { notes: vars.patch.notes } : {}),
                  ...(vars.patch.files !== undefined ? { files: vars.patch.files } : {}),
                  ...(vars.patch.commits !== undefined ? { commits: vars.patch.commits } : {}),
                }
              : s,
          ),
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface MoveSubtaskVars extends MoveSubtaskInput {
  id: string;
  taskId: string;
  projectId: string;
}

/** `POST /api/subtasks/:id/move`: optimistic reorder of the task detail's subtasks, rolled back on error. */
export function useMoveSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, beforeId }: MoveSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}/move`, { method: 'POST', ...jsonBody({ beforeId }) }),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        qc.setQueryData<TaskDetail>(key, {
          ...previous,
          subtasks: moveBefore(previous.subtasks, vars.id, vars.beforeId ?? null),
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface DeleteSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
}

export function useDeleteSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteSubtaskVars) =>
      apiFetch<void>(`/api/subtasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}
