/** Window event dispatched by `apiFetch` on a 401 (the server wants its API token). */
export const UNAUTHORIZED_EVENT = 'awm:unauthorized';
/** Window event dispatched after `POST /api/auth` succeeded (the cookie is set). */
export const AUTHORIZED_EVENT = 'awm:authorized';
/** Window event dispatched by `apiFetch` after `POST /api/auth` or `DELETE /api/auth` answered 2xx: the cookie changed, so a live socket still carries the old credential. */
export const CREDENTIALS_CHANGED_EVENT = 'awm:credentials-changed';

/** True for the requests that change the login cookie: `POST` / `DELETE` on exactly `/api/auth`. */
export function isCredentialChange(path: string, method: string | undefined): boolean {
  const m = (method ?? 'GET').toUpperCase();
  if (m !== 'POST' && m !== 'DELETE') return false;
  return path.split(/[?#]/)[0]!.replace(/\/+$/, '') === '/api/auth';
}

/** The token of a `#token=<t>` login link (URL-decoded), else null. */
export function tokenFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const token = params.get('token')?.trim();
  return token ? token : null;
}

/** The hash without its `token` parameter ('' when nothing else is left), so the token leaves the address bar. */
export function hashWithoutToken(hash: string): string {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  params.delete('token');
  const rest = params.toString();
  return rest ? `#${rest}` : '';
}
