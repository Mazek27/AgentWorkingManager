import type {
  GithubIssueSummary,
  GithubStatus,
  ImportGithubIssuesInput,
  ImportGithubIssuesResult,
  SyncPrsResult,
} from '@awm/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { invalidateTask } from '@/api/queries/invalidation';
import type { TaskDetail } from './taskDetail';

// ---------------------------------------------------------------------------
// GitHub issues (CONTRACT "GitHub integration")
// ---------------------------------------------------------------------------

export function useGithubStatus(enabled = true) {
  return useQuery({
    queryKey: keys.githubStatus(),
    queryFn: () => apiFetch<GithubStatus>('/api/github/status'),
    staleTime: Infinity,
    enabled,
  });
}

/** Issues of the project's repository; `search` is the query string (`state`, `labels`, `limit`). */
export function useGithubIssues(projectId: string, search: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.githubIssues(projectId, search),
    queryFn: () =>
      apiFetch<GithubIssueSummary[]>(`/api/projects/${encodeURIComponent(projectId)}/github/issues?${search}`),
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useImportGithubIssues(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ImportGithubIssuesInput) =>
      apiFetch<ImportGithubIssuesResult>(`/api/projects/${encodeURIComponent(projectId)}/github/import`, {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(projectId) });
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
    },
  });
}

export function useExportTaskToGithub() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string; projectId: string }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/github/export`, { method: 'POST' }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.taskId);
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(vars.projectId) });
    },
  });
}

export function useUnlinkExternalRef() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string; projectId: string }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/external-ref`, { method: 'DELETE' }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.taskId);
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(vars.projectId) });
    },
  });
}

/** "Sync PRs": links the repository's recent PRs to tasks by key (`POST /api/projects/:id/prs/sync`). */
export function useSyncProjectPrs(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<SyncPrsResult>(`/api/projects/${encodeURIComponent(projectId)}/prs/sync`, {
        method: 'POST',
        ...jsonBody({}),
      }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
      invalidateForEvent(qc, { type: 'project.changed', projectId });
    },
  });
}

// ---------------------------------------------------------------------------
// Linked pull request status (CONTRACT "PR status")
// ---------------------------------------------------------------------------

/** Refetches the status of the task's linked github.com PRs (or one `url`) now; answers the fresh detail. */
export function useRefreshTaskPrs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, url }: { taskId: string; projectId: string; url?: string }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/prs/refresh`, {
        method: 'POST',
        ...jsonBody(url ? { url } : {}),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.taskId);
    },
  });
}
