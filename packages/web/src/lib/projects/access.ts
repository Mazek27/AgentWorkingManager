import type { ProjectMember, User } from '@awm/shared';

/** An owner who can still manage the project: active and not a viewer (CONTRACT "Project access"). */
export function isActiveOwner(m: Pick<ProjectMember, 'role' | 'active' | 'userRole'>): boolean {
  return m.role === 'owner' && m.active && m.userRole !== 'viewer';
}

export function hasActiveOwner(members: ReadonlyArray<Pick<ProjectMember, 'role' | 'active' | 'userRole'>>): boolean {
  return members.some(isActiveOwner);
}

/** Active users that are not members yet, by name (the Add member select). */
export function addableUsers(
  users: ReadonlyArray<User>,
  members: ReadonlyArray<Pick<ProjectMember, 'userId'>>,
): User[] {
  const taken = new Set(members.map((m) => m.userId));
  return users.filter((u) => !u.deactivatedAt && !taken.has(u.id)).sort((a, b) => a.name.localeCompare(b.name));
}
