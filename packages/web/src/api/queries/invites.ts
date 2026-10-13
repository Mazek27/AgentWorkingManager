import { useMutation, useQuery } from '@tanstack/react-query';
import type { AcceptInviteInput, AcceptInviteResult, InvitePreview } from '@awm/shared';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';

const invitePath = (token: string) => '/api/invites/' + encodeURIComponent(token);

/** Public preview of an invite link (`GET /api/invites/:token`, no credentials); an unknown token fails with 404. */
export function useInvitePreview(token: string) {
  return useQuery({
    queryKey: keys.invitePreview(token),
    queryFn: () => apiFetch<InvitePreview>(invitePath(token)),
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Accepts an invite (`POST /api/invites/:token/accept`, public): creates the user and sets the login cookie. */
export function useAcceptInvite(token: string) {
  return useMutation({
    mutationFn: (input: AcceptInviteInput) =>
      apiFetch<AcceptInviteResult>(invitePath(token) + '/accept', { method: 'POST', ...jsonBody(input) }),
  });
}
