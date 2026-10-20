import type { AuthMe, CreateUserInput, SetMyEmailInput, UpdateUserInput, User, UserTokenResult } from '@awm/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

/** The signed-in user (`GET /api/auth/me`, CONTRACT "Users"); `user: null` = anonymous (no login, or auth off). */
export function useMe() {
  return useQuery({ queryKey: keys.me(), queryFn: () => apiFetch<AuthMe>('/api/auth/me'), staleTime: 60_000 });
}

/** Every named user (deactivated ones too), by name. */
export function useUsers() {
  return useQuery({ queryKey: keys.users(), queryFn: () => apiFetch<User[]>('/api/users'), staleTime: SHORT_STALE_MS });
}

/** Adds a user (admin only); the answer carries the one-time token and login path. A taken name fails with 409. */
export function useCreateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateUserInput) =>
      apiFetch<UserTokenResult>('/api/users', { method: 'POST', ...jsonBody(input) }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.users() }),
  });
}

/** Renames, changes the role, deactivates (`active: false`) or reactivates a user (admin only). */
export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateUserInput }) =>
      apiFetch<User>('/api/users/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.users() });
      void qc.invalidateQueries({ queryKey: keys.me() });
    },
  });
}

/** Issues a new login link for a user (admin only); the previous link and the user's sessions stop working. */
export function useIssueUserToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<UserTokenResult>('/api/users/' + encodeURIComponent(id) + '/token', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.users() }),
  });
}

/** `PUT /api/me/email`: sets or clears (`email: null`) the signed-in user's own address. */
export function useSetMyEmail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetMyEmailInput) => apiFetch<User>('/api/me/email', { method: 'PUT', ...jsonBody(input) }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.users() });
      void qc.invalidateQueries({ queryKey: keys.me() });
    },
  });
}

/** `DELETE /api/auth`: clears the login cookie, then reloads (the token form shows when the server needs one). */
export function useSignOut() {
  return useMutation({
    mutationFn: () => apiFetch<void>('/api/auth', { method: 'DELETE' }),
    onSuccess: () => window.location.reload(),
  });
}
