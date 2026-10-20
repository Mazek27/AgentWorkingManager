import type { AuthMe } from '@awm/shared';
import { ApiError, apiFetch, jsonBody } from '@/api/client';

/** `POST /api/auth`: sets the HttpOnly cookie; the token itself is never stored in the page. */
export async function login(token: string): Promise<void> {
  await apiFetch<void>('/api/auth', { method: 'POST', ...jsonBody({ token }) });
}

/** What AuthGate does after a `#token=` link failed to log in. */
export type LinkFailure =
  /** Auth is off on this server (404): nothing to do. */
  | { kind: 'ignore' }
  /** The board works without a token: show it anonymously with a dismissible notice. */
  | { kind: 'anonymous'; notice: string }
  /** The server really wants a token: show the TokenForm with this error. */
  | { kind: 'gate'; error: string };

export const STALE_LINK_NOTICE =
  'This login link is no longer valid; ask an admin for a new one. You are browsing anonymously.';
export const FAILED_LINK_NOTICE = 'Login with the link failed. You are browsing anonymously.';

/**
 * Decides what a failed link login means. A stale / rotated / deactivated user link answers 401 also on a server
 * without a token (named users only), so the gate is shown only when the board refuses anonymous requests:
 * `probe` (`GET /api/auth/me`) failing = a token is required; answering = anonymous access works.
 */
export async function resolveLinkFailure(err: unknown, probe: () => Promise<unknown>): Promise<LinkFailure> {
  if (err instanceof ApiError && err.status === 404) return { kind: 'ignore' };
  const wrong = err instanceof ApiError && err.status === 401;
  try {
    await probe();
    return { kind: 'anonymous', notice: wrong ? STALE_LINK_NOTICE : FAILED_LINK_NOTICE };
  } catch {
    return { kind: 'gate', error: wrong ? 'The token in the link is wrong.' : 'Login with the link failed.' };
  }
}

/** `GET /api/auth/me`, the probe of `resolveLinkFailure` (a 401 also raises `awm:unauthorized`, i.e. the gate). */
export const fetchMe = () => apiFetch<AuthMe>('/api/auth/me');
