import { AsyncLocalStorage } from 'node:async_hooks';
import type { UserRole } from '@awm/shared';

/** The named user behind the current request (CONTRACT "Users"). */
export interface RequestUser {
  id: string;
  name: string;
  role: UserRole;
  /**
   * Project ids this request may reach (OAuth token scopes, CONTRACT "Project access"); absent = every project the
   * user sees. Nothing sets it yet.
   */
  projectScope?: string[];
}

const storage = new AsyncLocalStorage<RequestUser | null>();

/**
 * Runs `fn` with `user` as the request's user. The auth guard wraps every `/api` and `/mcp` request in it, so the
 * services attribute human writes (activity, note entries, messages, answers) without an extra parameter on every call.
 */
export function runAsUser<T>(user: RequestUser | null, fn: () => T): T {
  return storage.run(user, fn);
}

/** The request's user; null outside a request (sweeps, CLI) or for an anonymous one. */
export function currentUser(): RequestUser | null {
  return storage.getStore() ?? null;
}

/**
 * `{userId, userName}` of a row written by a human: the request's user when there is no agent (`agentId` null),
 * nulls otherwise (agents, sweeps, anonymous requests).
 */
export function humanUserColumns(agentId: string | null | undefined): {
  userId: string | null;
  userName: string | null;
} {
  const user = agentId ? null : currentUser();
  return { userId: user?.id ?? null, userName: user?.name ?? null };
}
