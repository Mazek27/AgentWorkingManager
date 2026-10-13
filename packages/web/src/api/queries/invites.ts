import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AcceptInviteInput, AcceptInviteResult, CreateInviteInput, Invite, InvitePreview, InviteResult } from '@awm/shared';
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

/** Invites for the Users page (`GET /api/invites`, newest first); the server filters by caller (owner: only his own). */
export function useInvites(enabled = true) {
  return useQuery({ queryKey: keys.invites(), queryFn: () => apiFetch<Invite[]>('/api/invites'), enabled });
}

function useInviteMutation<V, R>(mutationFn: (vars: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn, onSettled: () => qc.invalidateQueries({ queryKey: keys.invites() }) });
}

/** `POST /api/invites`: creates an invite and answers with the one-time token / link path. */
export function useCreateInvite() {
  return useInviteMutation((input: CreateInviteInput) =>
    apiFetch<InviteResult>('/api/invites', { method: 'POST', ...jsonBody(input) }),
  );
}

/** `POST /api/invites/:id/resend` (pending / expired only): new token and a new period. */
export function useResendInvite() {
  return useInviteMutation((id: string) => apiFetch<InviteResult>(`/api/invites/${encodeURIComponent(id)}/resend`, { method: 'POST' }));
}

/** `DELETE /api/invites/:id` (pending only): revokes the link. */
export function useRevokeInvite() {
  return useInviteMutation((id: string) => apiFetch<Invite>(`/api/invites/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

/** Whether the board can e-mail invites: `/api/meta` `features.email` (absent = no mailer, the e-mail field stays hidden). */
export function useEmailFeature(): boolean {
  const meta = useQuery({
    queryKey: keys.meta(),
    queryFn: () => apiFetch<{ features?: { email?: boolean } }>('/api/meta'),
    staleTime: 60_000,
  });
  return meta.data?.features?.email === true;
}
