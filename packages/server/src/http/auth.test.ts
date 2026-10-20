import { AUTH_COOKIE, AWM_PROTOCOL_VERSION } from '@awm/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF, type AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler, type McpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

const TOKEN = 'test-token-abcdefghijklmnop';
const token = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  token: TOKEN,
  source: 'flag',
  requireLoopback: false,
  ...over,
});

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

/** createApp with `auth`; `loopback` decides whether the (injected) peer is loopback. Host defaults to localhost:4000. */
function makeApp(
  auth: AuthConfig,
  opts: { loopback?: boolean; staticDir?: string } = {},
): { app: Hono; mcp: McpHandler; services: Services } {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: opts.staticDir ?? '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => opts.loopback ?? false,
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  return { app, mcp, services };
}

const bearer = (t = TOKEN) => ({ authorization: `Bearer ${t}` });
const login = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const mcpInit = {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
};

describe('authGuard', () => {
  it('remote peer without token -> 401 with WWW-Authenticate on /api and /mcp', async () => {
    const { app } = makeApp(token());
    for (const res of [await app.request('/api/projects'), await app.request('/mcp', mcpInit)]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer realm="awm"');
      expect(await res.json()).toEqual({ error: 'Unauthorized' });
    }
    // an empty Bearer (the plugin's `Bearer ${AWM_TOKEN:-}` without AWM_TOKEN) is no token
    expect((await app.request('/api/projects', { headers: { authorization: 'Bearer ' } })).status).toBe(401);
  });

  it('GET /api/health is public (a probe without token); /api/meta stays protected; the Host guard still applies', async () => {
    const { app } = makeApp(token());
    expect((await app.request('/api/meta')).status).toBe(401);
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      status: 'ok',
      name: 'awm',
      serverVersion: expect.any(String),
      protocolVersion: AWM_PROTOCOL_VERSION,
      features: { ws: true, wsReads: true, email: false, agentAuth: 'off' },
      // Semantic-search state: the two flags only (no model, counts, error text or URL).
      embeddings: { enabled: expect.any(Boolean), ready: expect.any(Boolean) },
    });
    expect((await app.request('/api/health', { method: 'POST' })).status).not.toBe(200);
    expect((await app.request('/api/health', { headers: { host: 'evil.example' } })).status).toBe(403);
    // also without a token configured
    expect((await makeApp(AUTH_OFF).app.request('/api/health')).status).toBe(200);
  });

  it('remote peer with Bearer token -> 200 on /api/projects', async () => {
    const { app } = makeApp(token());
    const res = await app.request('/api/projects', { headers: bearer() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect((await app.request('/api/projects', { headers: { authorization: `bearer ${TOKEN}` } })).status).toBe(200);
  });

  it('wrong token -> 401; comparison handles different lengths', async () => {
    const { app } = makeApp(token());
    for (const t of ['x', `${TOKEN}x`, TOKEN.slice(0, -1), TOKEN.toUpperCase()]) {
      expect((await app.request('/api/projects', { headers: bearer(t) })).status).toBe(401);
    }
    expect((await app.request('/api/projects', { headers: { authorization: `Basic ${TOKEN}` } })).status).toBe(401);
  });

  it('loopback peer is exempt; AWM_TOKEN_LOOPBACK requires it', async () => {
    const { app } = makeApp(token(), { loopback: true });
    expect((await app.request('/api/projects')).status).toBe(200);
    const { app: strict } = makeApp(token({ requireLoopback: true }), { loopback: true });
    expect((await strict.request('/api/projects')).status).toBe(401);
    expect((await strict.request('/api/projects', { headers: bearer() })).status).toBe(200);
  });

  it('POST /api/auth sets HttpOnly SameSite=Strict cookie; wrong token -> 401', async () => {
    const { app } = makeApp(token());
    const bad = await login(app, { token: 'wrong-token-123456789' });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: 'Invalid token' });
    expect(bad.headers.get('set-cookie')).toBeNull();
    expect((await login(app, {})).status).toBe(400);

    const ok = await login(app, { token: TOKEN });
    expect(ok.status).toBe(204);
    const cookie = ok.headers.get('set-cookie')!;
    expect(cookie).toContain(`${AUTH_COOKIE}=${TOKEN}`);
    expect(cookie).toContain('Max-Age=2592000');
    expect(cookie).toContain('Path=/api');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).not.toContain('Secure');

    const withCookie = await app.request('/api/projects', { headers: { cookie: `${AUTH_COOKIE}=${TOKEN}` } });
    expect(withCookie.status).toBe(200);
    expect((await app.request('/api/projects', { headers: { cookie: `${AUTH_COOKIE}=nope` } })).status).toBe(401);
  });

  it('sets Secure on https', async () => {
    const { app } = makeApp(token());
    const res = await app.request('https://localhost:4000/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.headers.get('set-cookie')).toContain('Secure');
  });

  it('cookie does not authenticate /mcp', async () => {
    const { app } = makeApp(token());
    const mcp = await app.request('/mcp', {
      ...mcpInit,
      headers: { ...mcpInit.headers, cookie: `${AUTH_COOKIE}=${TOKEN}` },
    });
    expect(mcp.status).toBe(401);
  });

  it('POST /api/auth with foreign Origin -> 403 (origin guard first)', async () => {
    const { app } = makeApp(token());
    const res = await login(app, { token: TOKEN }, { origin: 'http://evil.example' });
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('OPTIONS preflight passes without token', async () => {
    const { app } = makeApp(token());
    const res = await app.request('/api/projects', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
    });
    expect(res.status).toBe(204);
  });

  it('auth off -> no 401 anywhere; POST /api/auth -> 404', async () => {
    const { app } = makeApp(AUTH_OFF);
    expect((await app.request('/api/projects')).status).toBe(200);
    expect((await app.request('/mcp', mcpInit)).status).not.toBe(401);
    const res = await login(app, { token: TOKEN });
    expect(res.status).toBe(404);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('the static UI stays public', async () => {
    const { app } = makeApp(token());
    expect((await app.request('/')).status).toBe(200);
  });
});

describe('/.well-known', () => {
  it('GET /.well-known/oauth-protected-resource -> 404 JSON, not index.html', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'awm-static-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>AWM</title>');
    const { app } = makeApp(token(), { staticDir: dir });
    for (const p of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
    ]) {
      const res = await app.request(p);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({ error: 'Not found' });
    }
    // other paths still get the SPA
    expect(await (await app.request('/projects/x')).text()).toContain('<title>AWM</title>');
  });
});

describe('MCP with a token', () => {
  /** An MCP client whose transport goes through `app.request` (no network); `headers` go into requestInit. */
  function client(app: Hono, headers: Record<string, string> = {}) {
    const fetchViaApp = (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return Promise.resolve(app.request(url, init));
    };
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost:4000/mcp'), {
      requestInit: { headers },
      fetch: fetchViaApp,
    });
    const c = new Client({ name: 'awm-auth-test', version: '0.0.0' });
    cleanup.push(() => c.close());
    return { c, transport };
  }

  it('MCP client with requestInit Authorization header lists tools on a token-protected server', async () => {
    const { app } = makeApp(token());
    const { c, transport } = client(app, bearer());
    await c.connect(transport);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toContain('register_agent');
  });

  it('MCP client without header gets 401 (connect rejects)', async () => {
    const { app } = makeApp(token());
    const { c, transport } = client(app);
    await expect(c.connect(transport)).rejects.toThrow(/401|Unauthorized/);
  });
});

describe('named users', () => {
  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;

  it('the server token is the bootstrap admin; a user token logs in and identifies the user', async () => {
    const { app, services } = makeApp(token());
    const boot = services.users.ensureBootstrap(TOKEN);
    const me = await (await app.request('/api/auth/me', { headers: bearer() })).json();
    expect(me).toMatchObject({
      user: { id: boot.id, name: 'admin', role: 'admin' },
      authRequired: true,
      canManageUsers: true,
    });

    const created = await app.request('/api/users', { method: 'POST', ...json({ name: 'Ola' }, bearer()) });
    expect(created.status).toBe(201);
    const { user, token: olaToken, loginPath } = await created.json();
    expect(user).toMatchObject({ name: 'Ola', role: 'member' });
    expect(loginPath).toBe(`/#token=${encodeURIComponent(olaToken)}`);

    const res = await login(app, { token: olaToken });
    expect(res.status).toBe(204);
    const cookie = cookieOf(res);
    expect((await (await app.request('/api/auth/me', { headers: { cookie } })).json()).user.name).toBe('Ola');
    // a member may list users but not manage them
    expect((await app.request('/api/users', { headers: { cookie } })).status).toBe(200);
    expect((await app.request('/api/users', { method: 'POST', ...json({ name: 'X' }, { cookie }) })).status).toBe(403);

    // a new login link rotates the token: the old cookie is refused
    const next = await app.request(`/api/users/${user.id}/token`, { method: 'POST', headers: bearer() });
    expect(next.status).toBe(200);
    expect((await app.request('/api/projects', { headers: { cookie } })).status).toBe(401);

    // sign out clears the cookie
    const out = await app.request('/api/auth', { method: 'DELETE', headers: bearer() });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toMatch(/^awm_token=;.*Max-Age=0/);
  });

  it('a deactivated user is refused; a viewer is read-only and kept off /mcp', async () => {
    const { app, services } = makeApp(token());
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    const member = services.users.create({ name: 'Mo', role: 'member' });
    const v = { authorization: `Bearer ${viewer.token}` };
    expect((await app.request('/api/projects', { headers: v })).status).toBe(200);
    const write = await app.request('/api/projects', { method: 'POST', ...json({ name: 'p' }, v) });
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({ error: 'Forbidden: viewers have read-only access' });
    expect((await app.request('/mcp', { ...mcpInit, headers: { ...mcpInit.headers, ...v } })).status).toBe(403);
    expect((await app.request('/api/auth', { method: 'DELETE', headers: v })).status).toBe(204);
    // A push subscription is the viewer's own browser setting: not 403.
    const push = await app.request('/api/push/unsubscribe', {
      method: 'POST',
      ...json({ endpoint: 'https://push.example/x' }, v),
    });
    expect(push.status).toBe(204);
    // So is watching a task (and the /api/me notification routes): not 403.
    const { project } = services.agents.register({ name: 'bot', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 't' });
    const watch = await app.request(`/api/tasks/${task.id}/watch`, { method: 'PUT', headers: v });
    expect(watch.status).toBe(200);
    expect(await watch.json()).toMatchObject({ count: 1, watching: true });
    expect((await app.request(`/api/tasks/${task.id}/watch`, { method: 'DELETE', headers: v })).status).toBe(200);
    expect((await app.request(`/api/tasks/${task.id}`, { method: 'PATCH', ...json({ title: 'x' }, v) })).status).toBe(
      403,
    );

    services.users.update(member.user.id, { active: false });
    expect((await app.request('/api/projects', { headers: { authorization: `Bearer ${member.token}` } })).status).toBe(
      401,
    );
    expect((await login(app, { token: member.token })).status).toBe(401);
  });

  it('auth off: a user cookie still identifies the user, an unknown one is ignored; login works once users exist', async () => {
    const { app, services } = makeApp(AUTH_OFF);
    expect((await login(app, { token: 'whatever-token-123456' })).status).toBe(404);
    const anon = await (await app.request('/api/auth/me')).json();
    expect(anon).toEqual({ user: null, authRequired: false, canManageUsers: true, canInvite: true });
    const created = await (
      await app.request('/api/users', { method: 'POST', ...json({ name: 'Ola', role: 'admin' }) })
    ).json();
    const res = await login(app, { token: created.token });
    expect(res.status).toBe(204);
    const cookie = cookieOf(res);
    expect((await (await app.request('/api/auth/me', { headers: { cookie } })).json()).user.name).toBe('Ola');
    expect((await app.request('/api/projects', { headers: { cookie: 'awm_token=unknown-token-abcdef' } })).status).toBe(
      200,
    );
    expect((await login(app, { token: 'unknown-token-abcdef' })).status).toBe(401);

    // a human message posted with the cookie is signed with the user name
    const project = services.projects.getOrCreateByName('demo');
    const msg = await app.request('/api/messages', {
      method: 'POST',
      ...json({ projectId: project.id, text: 'hello' }, { cookie }),
    });
    expect(await msg.json()).toMatchObject({ fromAgentId: null, fromUserId: created.user.id, fromName: 'Ola' });
  });
});
