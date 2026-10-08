import { apiFetch, jsonBody } from '@/api/client';

/** `POST /api/auth`: sets the HttpOnly cookie; the token itself is never stored in the page. */
export async function login(token: string): Promise<void> {
  await apiFetch<void>('/api/auth', { method: 'POST', ...jsonBody({ token }) });
}
