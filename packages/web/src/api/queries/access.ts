import type { ProjectAccess, ProjectMemberRole, ProjectVisibility, UserMembership } from '@awm/shared';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys } from '@/api/keys';
import { SHORT_STALE_MS } from '@/api/staleTime';

const accessPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/access`;
const memberPath = (projectId: string, userId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`;

/** Visibility, members (owners first) and what the caller may do in a project (CONTRACT "Project access"). */
export function useProjectAccess(projectId: string) {
  return useQuery({
    queryKey: keys.projectAccess(projectId),
    queryFn: () => apiFetch<ProjectAccess>(accessPath(projectId)),
  });
}

/** Every (user, project) membership the caller can see: the Users page's Projects column. */
export function useMemberships() {
  return useQuery({
    queryKey: keys.memberships(),
    queryFn: () => apiFetch<UserMembership[]>('/api/users/memberships'),
    staleTime: SHORT_STALE_MS,
  });
}

/** Every access change answers with the new `ProjectAccess`; it also moves the project list (badge) and the memberships. */
function useAccessMutation<V>(projectId: string, mutationFn: (vars: V) => Promise<ProjectAccess>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (access) => qc.setQueryData(keys.projectAccess(projectId), access),
    onSettled: () => settleAccess(qc, projectId),
  });
}

function settleAccess(qc: QueryClient, projectId: string) {
  void qc.invalidateQueries({ queryKey: keys.projectAccess(projectId) });
  void qc.invalidateQueries({ queryKey: keys.memberships() });
  invalidateForEvent(qc, { type: 'project.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** Opens or restricts the project (owner / admin; restricted needs an active owner, else 409). */
export function useSetProjectVisibility(projectId: string) {
  return useAccessMutation(projectId, (visibility: ProjectVisibility) =>
    apiFetch<ProjectAccess>(accessPath(projectId), { method: 'PATCH', ...jsonBody({ visibility }) }),
  );
}

/** Adds a user to the project or changes the role (`PUT`); 400 for a viewer / deactivated owner, 409 for the last owner. */
export function useSetProjectMember(projectId: string) {
  return useAccessMutation(projectId, ({ userId, role }: { userId: string; role: ProjectMemberRole }) =>
    apiFetch<ProjectAccess>(memberPath(projectId, userId), { method: 'PUT', ...jsonBody({ role }) }),
  );
}

/** Removes a member (409 for the last owner of a restricted project). */
export function useRemoveProjectMember(projectId: string) {
  return useAccessMutation(projectId, (userId: string) =>
    apiFetch<ProjectAccess>(memberPath(projectId, userId), { method: 'DELETE' }),
  );
}
