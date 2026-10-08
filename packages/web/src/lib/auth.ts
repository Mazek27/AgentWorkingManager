/** Window event dispatched by `apiFetch` on a 401 (the server wants its API token). */
export const UNAUTHORIZED_EVENT = 'awm:unauthorized';
/** Window event dispatched after `POST /api/auth` succeeded (the cookie is set). */
export const AUTHORIZED_EVENT = 'awm:authorized';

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
