import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NoteVersion } from '@awm/shared';
import type { TaskDetail } from './taskDetail';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';

/**
 * Previous versions of the task's notes, or of one subtask's (CONTRACT "Notes history"), newest first. Lazy:
 * fetched only while `enabled` (History panel open); task / subtask live events refresh it.
 */
export function useNoteVersions(taskId: string, subtaskId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.noteVersions(taskId, subtaskId),
    queryFn: () =>
      apiFetch<NoteVersion[]>(
        `/api/tasks/${encodeURIComponent(taskId)}/note-versions` +
          (subtaskId ? `?subtaskId=${encodeURIComponent(subtaskId)}` : ''),
      ),
    enabled,
  });
}

export interface AddNoteVars {
  taskId: string;
  projectId: string;
  text: string;
  subtaskId?: string;
}

export function useAddNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, text, subtaskId }: AddNoteVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/notes`, {
        method: 'POST',
        ...jsonBody(subtaskId ? { text, subtaskId } : { text }),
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
      invalidateForEvent(qc, {
        type: 'activity.added',
        projectId: vars.projectId,
        taskId: vars.taskId,
      });
    },
  });
}
