import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaskDetail } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';

export interface AddLinksVars {
  taskId: string;
  projectId: string;
  files?: string[];
  commits?: string[];
  subtaskId?: string;
}

/** Appends linked files/commits to a task (or its subtask); the server returns the TaskDetail. */
export function useAddLinks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, files, commits, subtaskId }: AddLinksVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/links`, {
        method: 'POST',
        ...jsonBody({
          ...(subtaskId ? { subtaskId } : {}),
          ...(files && files.length > 0 ? { files } : {}),
          ...(commits && commits.length > 0 ? { commits } : {}),
        }),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, {
        type: vars.subtaskId ? 'subtask.changed' : 'task.changed',
        projectId: vars.projectId,
        taskId: vars.taskId,
      });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.taskId });
    },
  });
}
