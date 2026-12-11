import { parity, type Scenario, useTarget } from './scenario.js';

// The HTTP layer (`app.ts`, `http/*`): Host / Origin guards, auth guard answers, security headers, CORS preflight, static
// UI, error shapes. The server runs with a token and loopback needs it too (the harness sets AWM_TOKEN_LOOPBACK=1).
// AWM_MAX_BODY_BYTES is small so the 413 case needs no big body; AWM_ALLOWED_HOSTS adds one name to the Host allowlist.
const target = useTarget({ AWM_MAX_BODY_BYTES: '2000', AWM_ALLOWED_HOSTS: 'board.parity' });

/** The parts of an answer both servers must agree on (no dates, no ids, no cookie values). */
const KEEP = [
  'content-type',
  'www-authenticate',
  'vary',
  'cache-control',
  'access-control-allow-methods',
  'access-control-expose-headers',
  'access-control-allow-origin',
  'content-security-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
  'retry-after',
  'allow',
];

async function seen(s: Scenario, label: string, path: string, init: RequestInit = {}, only: 'all' | 'status' = 'all') {
  const res = await fetch(`${s.target.baseURL}${path}`, { redirect: 'manual', ...init });
  const text = await res.text();
  let body: unknown = text.length > 300 ? `${text.slice(0, 40)}... (${text.length} bytes)` : text;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const headers: Record<string, string> = {};
  if (only === 'all') for (const k of KEEP) if (res.headers.has(k)) headers[k] = res.headers.get(k) as string;
  s.record(label, { status: res.status, headers, body: only === 'all' ? body : undefined });
  return res;
}

const auth = () => ({ authorization: `Bearer ${target().token}` });
const jsonHeaders = (extra: Record<string, string> = {}) => ({ 'content-type': 'application/json', ...extra });

parity(target, ['http:host-guard', 'http:origin-guard'], 'host and origin guards', async (s) => {
  await seen(s, 'allowed extra host', '/api/health', { headers: { host: 'board.parity' } });
  await seen(s, 'allowed extra host with port', '/api/health', {
    headers: { host: `board.parity:${new URL(s.target.baseURL).port}` },
  });
  await seen(s, 'unknown host', '/api/health', { headers: { host: 'evil.example' } });
  const body = JSON.stringify({ name: 'Origin Probe' });
  await seen(s, 'foreign origin on a write', '/api/projects', {
    method: 'POST',
    headers: jsonHeaders({ ...auth(), origin: 'https://evil.example' }),
    body,
  });
  await seen(
    s,
    'foreign origin on a read',
    '/api/projects',
    { headers: { ...auth(), origin: 'https://evil.example' } },
    'status',
  );
  await seen(
    s,
    'own origin on a write',
    '/api/projects',
    {
      method: 'POST',
      headers: jsonHeaders({ ...auth(), origin: s.target.baseURL }),
      body,
    },
    'status',
  );
});

parity(target, ['http:auth-guard', 'GET /api/health'], 'auth guard answers', async (s) => {
  await seen(s, 'no credential', '/api/projects');
  await seen(s, 'wrong token', '/api/projects', { headers: { authorization: 'Bearer wrong-token-wrong-token' } });
  await seen(s, 'health is public', '/api/health');
  await seen(s, 'token ok', '/api/projects', { headers: auth() }, 'status');
  await seen(
    s,
    'agent credential suffix',
    '/api/projects',
    {
      headers: { authorization: `Bearer ${s.target.token}.agent1.abcdefghijklmnopqrstuv` },
    },
    'status',
  );
  await seen(s, 'mcp without credential', '/mcp', { method: 'POST', headers: jsonHeaders(), body: '{}' });
  await seen(s, 'options is not guarded', '/api/projects', { method: 'OPTIONS' });
  await seen(s, 'wrong method is a 404', '/api/health', { method: 'PUT', headers: auth() });
});

parity(
  target,
  ['http:security-headers', 'http:static-ui'],
  'security headers, cors preflight and static ui',
  async (s) => {
    await seen(s, 'api answer', '/api/health');
    await seen(s, 'preflight', '/api/projects', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    await seen(s, 'ui root', '/', {}, 'status');
    await seen(s, 'ui deep link falls back to the spa', '/tasks/1', {}, 'status');
    const root = await fetch(`${s.target.baseURL}/`);
    const deep = await fetch(`${s.target.baseURL}/tasks/1`);
    s.record('spa is the same document', {
      sameBody: (await root.text()) === (await deep.text()),
      type: root.headers.get('content-type'),
      csp: root.headers.get('content-security-policy'),
      nosniff: root.headers.get('x-content-type-options'),
    });
    await seen(s, 'service worker is never cached', '/sw.js', {}, 'status');
    const sw = await fetch(`${s.target.baseURL}/sw.js`);
    s.record('sw.js cache-control', sw.headers.get('cache-control'));
    await seen(s, 'well-known is a json 404', '/.well-known/oauth-authorization-server');
    await seen(s, 'unknown api path', '/api/nope', { headers: auth() });
    await seen(s, 'post to a ui path', '/tasks/1', { method: 'POST', headers: jsonHeaders(), body: '{}' });
    await seen(s, 'dot segments are refused', '/..%2f..%2fetc/passwd');
  },
);

parity(
  target,
  ['http:errors', 'http:body-limit', 'POST /api/auth', 'DELETE /api/auth'],
  'error shapes, body cap and login cookie',
  async (s) => {
    const post = (label: string, headers: Record<string, string>, body: string) =>
      seen(s, label, '/api/projects', { method: 'POST', headers: { ...auth(), ...headers }, body });
    await post('no content type', {}, '{}');
    await post('not json', jsonHeaders(), '{nope');
    await post('payload too large', jsonHeaders(), JSON.stringify({ name: 'x'.repeat(2500) }));
    const invalid = await fetch(`${s.target.baseURL}/api/projects`, {
      method: 'POST',
      headers: { ...auth(), ...jsonHeaders() },
      body: '{"name":""}',
    });
    // Only the status and the text: the zod issue list in `details` is the routes' business (shared validators).
    s.record('invalid body', { status: invalid.status, error: ((await invalid.json()) as { error: string }).error });
    const login = await fetch(`${s.target.baseURL}/api/auth`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ token: s.target.token }),
    });
    s.record('login cookie', {
      status: login.status,
      cookie: login.headers
        .getSetCookie()
        .map((c) => c.split(';').map((p, i) => (i === 0 ? p.split('=')[0] : p.trim()))),
    });
    const logout = await fetch(`${s.target.baseURL}/api/auth`, { method: 'DELETE', headers: auth() });
    s.record('logout cookie', { status: logout.status, cookie: logout.headers.getSetCookie() });
    await seen(s, 'login with a wrong token', '/api/auth', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ token: 'not-a-token' }),
    });
  },
);
