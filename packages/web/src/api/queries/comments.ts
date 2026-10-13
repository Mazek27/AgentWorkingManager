import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  COMMENTS_PAGE_DEFAULT,
  type AddCommentInput,
  type Comment,
  type CommentsPage,
  type EditCommentInput,
  type Mentionable,
} from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { commentsQuery, nextCommentsParam, type CommentsParam } from '@/lib/comments/comments';

/**
 * Comments of a task, newest first (`GET /api/tasks/:id/comments`, `beforeId` = the oldest comment loaded). Lazy:
 * fetched only while `enabled`. Lives under `keys.comments(taskId)` (its own root, not the task key), which `comment.changed`
 * invalidates; a refetch reloads the loaded pages from the newest one.
 */
export function useCommentPages(taskId: string, { first, enabled }: { first: CommentsParam; enabled: boolean }) {
  return useInfiniteQuery({
    queryKey: keys.comments(taskId),
    initialPageParam: first,
    queryFn: ({ pageParam }) =>
      apiFetch<CommentsPage>(`/api/tasks/${encodeURIComponent(taskId)}/comments${commentsQuery(pageParam)}`),
    getNextPageParam: (last, pages) => nextCommentsParam(pages, last, COMMENTS_PAGE_DEFAULT),
    enabled,
  });
}

function useRefreshComments(taskId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: keys.comments(taskId) });
    void qc.invalidateQueries({ queryKey: keys.task(taskId) });
  };
}

/** Adds a comment to a task (201 `Comment`). */
export function useAddComment(taskId: string) {
  const refresh = useRefreshComments(taskId);
  return useMutation({
    mutationFn: (input: AddCommentInput) =>
      apiFetch<Comment>(`/api/tasks/${encodeURIComponent(taskId)}/comments`, { method: 'POST', ...jsonBody(input) }),
    onSettled: refresh,
  });
}

/** Edits the body of an own comment (`PATCH /api/comments/:id`); `taskId` = the task whose lists to refresh. */
export function useEditComment(taskId: string) {
  const refresh = useRefreshComments(taskId);
  return useMutation({
    mutationFn: ({ id, ...input }: EditCommentInput & { id: string }) =>
      apiFetch<Comment>(`/api/comments/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(input) }),
    onSettled: refresh,
  });
}

/** Deletes a comment (own, or any as admin; `DELETE /api/comments/:id`, 204). It stays as a placeholder. */
export function useDeleteComment(taskId: string) {
  const refresh = useRefreshComments(taskId);
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/comments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: refresh,
  });
}

/** Users and agents that can be @mentioned in a project's comments (composer suggestions). */
export function useMentionables(projectId: string, enabled = true) {
  return useQuery({
    queryKey: keys.mentionables(projectId),
    queryFn: () => apiFetch<Mentionable[]>(`/api/projects/${encodeURIComponent(projectId)}/mentionables`),
    staleTime: 60_000,
    enabled,
  });
}
