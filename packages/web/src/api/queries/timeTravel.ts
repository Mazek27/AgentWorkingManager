import type { RestoreBoardResult, TimeTravelBoard } from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';

const path = (projectId: string, what: 'time-travel' | 'restore', at: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/${what}?at=${encodeURIComponent(at)}`;

/**
 * The board at `at` with its difference to now and the restore preview (CONTRACT "Time travel"); `at` null = not
 * fetched. The previous moment stays on screen while the next one loads (the time slider).
 */
export function useTimeTravel(projectId: string, at: string | null) {
  return useQuery({
    queryKey: keys.timeTravel(projectId, at ?? ''),
    queryFn: () => apiFetch<TimeTravelBoard>(path(projectId, 'time-travel', at!)),
    enabled: at !== null,
    placeholderData: keepPreviousData,
  });
}

/**
 * Restores the project's tasks and subtasks to `at` with the preview's `token` (a board changed since is a 409:
 * review again). The server backs the database up first; its live events refresh the board.
 */
export function useRestoreBoard(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ at, token }: { at: string; token: string }) =>
      apiFetch<RestoreBoardResult>(path(projectId, 'restore', at), { method: 'POST', ...jsonBody({ token }) }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
      // A restore may rewrite any task of the project (title, notes, status, ...): refresh open task pages and their
      // notes history too (the per-task live events do the same for other tabs).
      void qc.invalidateQueries({ queryKey: keys.taskDetails() });
      void qc.invalidateQueries({ queryKey: ['note-versions'] });
    },
  });
}
