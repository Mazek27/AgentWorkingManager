/**
 * Pure helpers of named users (CONTRACT "Users"): login links, the Inbox "For me" filter and role texts.
 */
import type { Question, User, UserRole } from '@awm/shared';

/** The full login link of a `loginPath` (`/#token=...`) on this board's origin. */
export function loginUrl(origin: string, loginPath: string): string {
  return `${origin.replace(/\/+$/, '')}${loginPath}`;
}

/** True when the question is for `userId`: addressed to them or to anyone. Without a user every question is. */
export function isForUser(question: Pick<Question, 'toUserId'>, userId: string | null | undefined): boolean {
  if (!userId) return true;
  return question.toUserId === null || question.toUserId === userId;
}

export const ROLE_LABELS: Record<UserRole, string> = { admin: 'Admin', member: 'Member', viewer: 'Viewer' };

export const ROLE_HINTS: Record<UserRole, string> = {
  admin: 'Everything, including managing users',
  member: 'Reads and changes the board',
  viewer: 'Read-only; no MCP access',
};

/** `active`, `deactivated` or `never signed in`, for the Users list. */
export function userState(user: Pick<User, 'deactivatedAt' | 'lastSeenAt'>): 'active' | 'deactivated' | 'never' {
  if (user.deactivatedAt) return 'deactivated';
  return user.lastSeenAt ? 'active' : 'never';
}
