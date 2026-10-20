import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import type { TaskDetail } from './taskDetail';

export interface AddLinksVars {
  taskId: string;
  projectId: string;
  files?: string[];
  commits?: string[];
  /** Pull request URLs (task only: never with `subtaskId`). */
  prs?: string[];
  subtaskId?: string;
}

/** Appends linked files/commits (and, on a task, PR URLs) to a task (or its subtask); the server returns the TaskDetail. */
export function useAddLinks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, files, commits, prs, subtaskId }: AddLinksVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/links`, {
        method: 'POST',
        ...jsonBody({
          ...(subtaskId ? { subtaskId } : {}),
          ...(files && files.length > 0 ? { files } : {}),
          ...(commits && commits.length > 0 ? { commits } : {}),
          ...(prs && prs.length > 0 ? { prs } : {}),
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
