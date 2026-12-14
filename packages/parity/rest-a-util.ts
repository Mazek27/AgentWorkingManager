import type { ApiResult } from './harness.js';
import type { Scenario } from './scenario.js';

/** Fails the scenario (not the golden) when a call answered something other than expected: catches a typo in the scenario itself. */
export function st(r: ApiResult, status: number): ApiResult {
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r;
}

export const idOf = (r: ApiResult): string => (r.body as { id: string }).id;

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/**
 * A call whose URL or headers hold a secret (an invite token, a device cookie): not recorded as a request, only its
 * answer under a placeholder label, so the transcript stays free of random values.
 */
export async function quiet(
  s: Scenario,
  label: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<ApiResult> {
  const r = await s.target.rest(method, path, body, headers);
  s.record(label, { status: r.status, body: r.body });
  return r;
}

/** Creates a project and returns its id. */
export async function mkProject(s: Scenario, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  return idOf(st(await s.rest('POST', '/api/projects', { name, ...extra }), 201));
}

/** Creates a user; returns its id and token. */
export async function mkUser(
  s: Scenario,
  name: string,
  role: 'admin' | 'member' | 'viewer' = 'member',
): Promise<{ id: string; token: string }> {
  const r = st(await s.target.rest('POST', '/api/users', { name, role }), 201);
  const b = r.body as { user: { id: string }; token: string };
  s.record('POST /api/users (setup)', { status: r.status, user: b.user }); // the token and login link are random
  return { id: b.user.id, token: b.token };
}
