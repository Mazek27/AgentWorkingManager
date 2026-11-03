import type { Message, PostMessageInput, ReactionEmoji, ReactResult } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';

/** The project's newest 50 messages (direct ones included), newest first. */
export function useProjectMessages(projectId: string) {
  return useQuery({
    queryKey: keys.messages(projectId),
    queryFn: () => apiFetch<Message[]>(`/api/projects/${encodeURIComponent(projectId)}/messages?limit=50`),
  });
}

/** Posts a message as the human (UI): no sender header. */
export function usePostMessage(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<PostMessageInput, 'projectId' | 'agentId'>) =>
      apiFetch<Message>('/api/messages', { method: 'POST', ...jsonBody({ ...input, projectId }) }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'message.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
    },
  });
}

/** Toggles the viewer's emoji reaction on a message (`POST /api/messages/:id/reactions`). */
export function useToggleMessageReaction(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, emoji }: { id: string; emoji: ReactionEmoji }) =>
      apiFetch<ReactResult>(`/api/messages/${encodeURIComponent(id)}/reactions`, {
        method: 'POST',
        ...jsonBody({ emoji }),
      }),
    onSettled: () => invalidateForEvent(qc, { type: 'message.changed', projectId }),
  });
}
