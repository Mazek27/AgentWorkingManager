import type { Criterion, UpdateCriterionInput } from '@awm/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { invalidateTask } from '@/api/queries/invalidation';
import { moveBefore } from '@/lib/tasks/reorder';
import type { TaskDetail } from './taskDetail';

export interface AddCriteriaVars {
  taskId: string;
  projectId: string;
  texts: string[];
}

/** `POST /api/tasks/:taskId/criteria`: appends acceptance criteria (the server emits `task.changed`). */
export function useAddCriteria() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, texts }: AddCriteriaVars) =>
      apiFetch<Criterion[]>(`/api/tasks/${encodeURIComponent(taskId)}/criteria`, {
        method: 'POST',
        ...jsonBody({ texts }),
      }),
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.taskId),
  });
}

export interface UpdateCriterionVars {
  id: string;
  taskId: string;
  projectId: string;
  patch: UpdateCriterionInput;
}

/** `PATCH /api/criteria/:id`: optimistic text / done patch of the task detail (criteria + criteriaCounts), rolled back on error. */
export function useUpdateCriterion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateCriterionVars) =>
      apiFetch<Criterion>(`/api/criteria/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        const criteria = previous.criteria.map((c) =>
          c.id === vars.id
            ? {
                ...c,
                ...(vars.patch.text !== undefined ? { text: vars.patch.text } : {}),
                ...(vars.patch.done !== undefined ? { done: vars.patch.done } : {}),
              }
            : c,
        );
        qc.setQueryData<TaskDetail>(key, {
          ...previous,
          criteria,
          criteriaCounts: { total: criteria.length, done: criteria.filter((c) => c.done).length },
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.taskId),
  });
}

export interface RemoveCriterionVars {
  id: string;
  taskId: string;
  projectId: string;
}

/** `POST /api/criteria/:id/move`: puts the criterion in front of sibling `beforeId` (null = end). */
export function moveCriterion(id: string, beforeId: string | null): Promise<Criterion> {
  return apiFetch<Criterion>(`/api/criteria/${encodeURIComponent(id)}/move`, {
    method: 'POST',
    ...jsonBody({ beforeId }),
  });
}

export interface MoveCriterionVars {
  id: string;
  beforeId: string | null;
  taskId: string;
  projectId: string;
}

/** Optimistic reorder of the task detail's criteria (via `moveCriterion`), rolled back on error. */
export function useMoveCriterion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, beforeId }: MoveCriterionVars) => moveCriterion(id, beforeId),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        qc.setQueryData<TaskDetail>(key, {
          ...previous,
          criteria: moveBefore(previous.criteria, vars.id, vars.beforeId),
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.taskId),
  });
}

/** `DELETE /api/criteria/:id`. */
export function useRemoveCriterion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: RemoveCriterionVars) =>
      apiFetch<void>(`/api/criteria/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.taskId),
  });
}
