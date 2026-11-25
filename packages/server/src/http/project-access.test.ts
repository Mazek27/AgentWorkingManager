import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AWM_WS_PROTOCOL, type ProjectAccess, type User } from '@awm/shared';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type AwmApp, createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, runAsUser, type Services } from '../services/index.js';
import { GLOBAL_API_ROUTES, scopeOf } from './project-access.js';

const TOKEN = 'server-token-abcdefghijklmnop';
const auth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: false };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Stack {
  app: AwmApp;
  services: Services;
  loopback: { value: boolean };
}

function makeStack(): Stack {
  const { sqlite, db } = openDb(':memory:');
  const services = createServices(db, new EventBus());
  const mcp = createMcpHandler(services);
  const loopback = { value: false };
  const app = createApp({
    services,
    bus: new EventBus(),
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => loopback.value,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
  });
  return { app, services, loopback };
}

type Req = (path: string, init?: { method?: string; body?: unknown; token?: string | null }) => Promise<Response>;

const requester =
  (app: AwmApp, token: string | null): Req =>
  (path, init = {}) => {
    const headers: Record<string, string> = { host: 'localhost:4000' };
    const t = init.token === undefined ? token : init.token;
    if (t) headers.authorization = `Bearer ${t}`;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    return Promise.resolve(
      app.request(path, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      }),
    );
  };

/** A restricted project (owner Olga, member Marek), an open one, and every kind of resource in the restricted one. */
function seed(services: Services) {
  const mk = (name: string, role: User['role'] = 'member') => services.users.create({ name, role });
  const owner = mk('Olga');
  const member = mk('Marek');
  const outsider = mk('Zofia');
  const admin = mk('Ada', 'admin');
  const p = runAsUser({ id: owner.user.id, name: 'Olga', role: 'member' }, () =>
    services.projects.create({ name: 'secret' }),
  );
  services.access.addMember(p.id, member.user.id, 'member');
  services.access.setVisibility(p.id, 'restricted');
  const open = services.projects.create({ name: 'public' });
  const { agent } = services.agents.register({ name: 'bot', project: 'secret' });
  const task = services.tasks.create({ projectId: p.id, title: 'hidden task', subtasks: ['step'] });
  const subtaskId = services.tasks.get(task.id)!.subtasks[0].id;
  const label = services.labels.create(p.id, { name: 'api' });
  const appType = services.appTypes.create(p.id, { name: 'UI' });
  const field = services.fields.create(p.id, { name: 'Severity', type: 'text' });
  const question = services.questions.ask(task.id, { question: 'Which DB?' }, { agentId: agent.id });
  const openTask = services.tasks.create({ projectId: open.id, title: 'public task' });
  // Blocked tasks show in the overview.
  services.tasks.update(task.id, { status: 'blocked' });
  services.tasks.update(openTask.id, { status: 'blocked' });
  return { owner, member, outsider, admin, p, open, agent, task, subtaskId, label, appType, field, question, openTask };
}

describe('scopeOf', () => {
  it('maps id-addressed prefixes to their kind', () => {
    expect(scopeOf('/api/projects/p1')).toEqual({ kind: 'project', id: 'p1' });
    expect(scopeOf('/api/projects/p1/github/issues')).toEqual({ kind: 'project', id: 'p1' });
    expect(scopeOf('/api/projects/p1/views/v1')).toEqual({ kind: 'project', id: 'p1' });
    expect(scopeOf('/api/tasks/t1/github/export')).toEqual({ kind: 'task', id: 't1' });
    expect(scopeOf('/api/subtasks/s1/move')).toEqual({ kind: 'subtask', id: 's1' });
    expect(scopeOf('/api/documents/d1')).toEqual({ kind: 'document', id: 'd1' });
    expect(scopeOf('/api/questions/q1/answer')).toEqual({ kind: 'question', id: 'q1' });
    expect(scopeOf('/api/decisions/x')).toEqual({ kind: 'decision', id: 'x' });
    expect(scopeOf('/api/labels/x')).toEqual({ kind: 'label', id: 'x' });
    expect(scopeOf('/api/app-types/x')).toEqual({ kind: 'appType', id: 'x' });
    expect(scopeOf('/api/fields/x')).toEqual({ kind: 'field', id: 'x' });
    expect(scopeOf('/api/milestones/x/forecast')).toEqual({ kind: 'milestone', id: 'x' });
    expect(scopeOf('/api/schedules/x/run')).toEqual({ kind: 'schedule', id: 'x' });
    expect(scopeOf('/api/templates/x')).toEqual({ kind: 'template', id: 'x' });
    expect(scopeOf('/api/webhooks/x/test')).toEqual({ kind: 'webhook', id: 'x' });
    expect(scopeOf('/api/webhook-deliveries/x/retry')).toEqual({ kind: 'webhookDelivery', id: 'x' });
    expect(scopeOf('/api/agents/a1/inbox')).toEqual({ kind: 'agent', id: 'a1' });
    expect(scopeOf('/api/workers/a1/runs')).toEqual({ kind: 'agent', id: 'a1' });
    expect(scopeOf('/api/worker-runs/r1')).toEqual({ kind: 'workerRun', id: 'r1' });
  });

  it('leaves global and list routes alone', () => {
    for (const path of [
      '/api/projects',
      '/api/tasks',
      '/api/agents',
      '/api/agents/register',
      '/api/workers',
      '/api/workers/register',
      '/api/search',
      '/api/overview',
      '/api/users/u1',
      '/api/github/status',
      '/api/meta',
    ]) {
      expect(scopeOf(path)).toBeNull();
    }
  });
});

describe('route classification', () => {
  it('every mounted /api route is either id-scoped or listed as global', () => {
    const { app } = makeStack();
    const globals = GLOBAL_API_ROUTES.map((r) => {
      const [method, path] = r.split(' ');
      return { method: method!, path: path! };
    });
    const isGlobal = (method: string, path: string) =>
      globals.some((g) =>
        g.path.endsWith('/*')
          ? path === g.path.slice(0, -2) || path.startsWith(g.path.slice(0, -1))
          : g.path === path && (g.method === 'ALL' || g.method === method),
      );
    const apiRoutes = app.routes.filter((r) => r.path.startsWith('/api/') && r.method !== 'ALL');
    expect(apiRoutes.length).toBeGreaterThan(100);
    const unclassified = apiRoutes
      .map((r) => ({ method: r.method, path: r.path.replace(/\/$/, '') }))
      .filter(({ method, path }) => !scopeOf(path.replace(/:[A-Za-z]+/g, 'X')) && !isGlobal(method, path))
      .map(({ method, path }) => `${method} ${path}`);
    expect(unclassified).toEqual([]);
  });
});

describe('REST enforcement', () => {
  it('hides a restricted project from a user without a membership (404 like an unknown id)', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const z = requester(app, s.outsider.token);
    const notFound = async (path: string, method = 'GET', body?: unknown) => {
      const res = await z(path, { method, ...(body !== undefined ? { body } : {}) });
      expect(res.status, `${method} ${path}`).toBe(404);
      return ((await res.json()) as { error: string }).error;
    };
    expect(await notFound(`/api/projects/${s.p.id}`)).toBe(`Project not found: ${s.p.id}`);
    expect(await notFound(`/api/projects/${s.p.id}/tasks`)).toBe(`Project not found: ${s.p.id}`);
    expect(await notFound(`/api/tasks/${s.task.id}`)).toBe(`Task not found: ${s.task.id}`);
    const key = `${services.projects.get(s.p.id)!.key}-${services.tasks.get(s.task.id)!.number}`;
    expect(await notFound(`/api/tasks/${key}`)).toBe(`Task not found: ${key}`);
    expect(await notFound(`/api/tasks/${s.task.id}`, 'PATCH', { title: 'x' })).toBe(`Task not found: ${s.task.id}`);
    expect(await notFound(`/api/subtasks/${s.subtaskId}`, 'PATCH', { title: 'x' })).toBe(
      `Subtask not found: ${s.subtaskId}`,
    );
    expect(await notFound(`/api/questions/${s.question.id}/answer`, 'POST', { answer: 'pg' })).toBe(
      `Question not found: ${s.question.id}`,
    );
    expect(await notFound(`/api/labels/${s.label.id}`, 'PATCH', { name: 'x' })).toBe(`Label not found: ${s.label.id}`);
    expect(await notFound(`/api/app-types/${s.appType.id}`, 'DELETE')).toBe(`App type not found: ${s.appType.id}`);
    expect(await notFound(`/api/projects/${s.p.id}/app-types`)).toBe(`Project not found: ${s.p.id}`);
    expect(await notFound(`/api/fields/${s.field.id}`, 'PATCH', { name: 'x' })).toBe(`Field not found: ${s.field.id}`);
    expect(await notFound(`/api/projects/${s.p.id}/fields`)).toBe(`Project not found: ${s.p.id}`);
    expect(await notFound(`/api/agents/${s.agent.id}/inbox`)).toBe(`Agent not found: ${s.agent.id}`);
    expect(await notFound('/api/tasks', 'POST', { projectId: s.p.id, title: 'sneak' })).toBe(
      `Project not found: ${s.p.id}`,
    );
    expect(await notFound('/api/messages', 'POST', { projectId: s.p.id, text: 'hi' })).toBe(
      `Project not found: ${s.p.id}`,
    );
    expect(await notFound(`/api/projects/${s.p.id}/access`)).toBe(`Project not found: ${s.p.id}`);

    // Lists leave it out.
    const projects = (await (await z('/api/projects')).json()) as { id: string }[];
    expect(projects.map((p) => p.id)).toEqual([s.open.id]);
    const agents = (await (await z('/api/agents')).json()) as { projectId: string }[];
    expect(agents.every((a) => a.projectId !== s.p.id)).toBe(true);
    const overview = (await (await z('/api/overview')).json()) as {
      tasks: { projectId: string }[];
      agents: { projectId: string }[];
    };
    expect(overview.tasks.map((t) => t.projectId)).toEqual([s.open.id]);
    expect(overview.agents.every((a) => a.projectId !== s.p.id)).toBe(true);
    const search = (await (await z('/api/search?q=task')).json()) as { results: { projectId: string }[] };
    expect(search.results.map((r) => r.projectId)).toEqual([s.open.id]);
    const byId = (await (await z(`/api/search?q=${s.task.id}`)).json()) as { results: unknown[] };
    expect(byId.results).toEqual([]);
    expect(await (await z('/api/questions?status=open')).json()).toEqual([]);

    // The open project is unchanged for everyone.
    expect((await z(`/api/projects/${s.open.id}`)).status).toBe(200);
    expect((await z(`/api/tasks/${s.openTask.id}`)).status).toBe(200);
  });

  it('members, admins, the server token and loopback anonymous requests see it', async () => {
    const { app, services, loopback } = makeStack();
    const s = seed(services);
    for (const token of [s.member.token, s.owner.token, s.admin.token, TOKEN]) {
      const r = requester(app, token);
      expect((await r(`/api/tasks/${s.task.id}`)).status).toBe(200);
      const projects = (await (await r('/api/projects')).json()) as { id: string }[];
      expect(projects.map((p) => p.id).sort()).toEqual([s.p.id, s.open.id].sort());
      const search = (await (await r('/api/search?q=hidden')).json()) as { results: unknown[] };
      expect(search.results.length).toBeGreaterThan(0);
    }
    loopback.value = true;
    expect((await requester(app, null)(`/api/projects/${s.p.id}`)).status).toBe(200);
  });

  it('access routes: owners manage, members get 403, invariants answer 409, memberships are filtered', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const owner = requester(app, s.owner.token);
    const member = requester(app, s.member.token);
    const outsider = requester(app, s.outsider.token);

    const access = (await (await member(`/api/projects/${s.p.id}/access`)).json()) as ProjectAccess;
    expect(access).toMatchObject({ visibility: 'restricted', myRole: 'member', canManage: false });
    expect(access.members.map((m) => [m.userName, m.role])).toEqual([
      ['Olga', 'owner'],
      ['Marek', 'member'],
    ]);

    const forbidden = await member(`/api/projects/${s.p.id}/access`, { method: 'PATCH', body: { visibility: 'open' } });
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: string }).error).toBe(
      'Forbidden: only a project owner or an admin can manage access',
    );
    expect(
      (await member(`/api/projects/${s.p.id}/members/${s.outsider.user.id}`, { method: 'PUT', body: {} })).status,
    ).toBe(403);

    // Owner grants Zofia (default role member); she now sees the project.
    const granted = await owner(`/api/projects/${s.p.id}/members/${s.outsider.user.id}`, { method: 'PUT', body: {} });
    expect(granted.status).toBe(200);
    expect(((await granted.json()) as ProjectAccess).members.map((m) => m.userName)).toContain('Zofia');
    expect((await outsider(`/api/tasks/${s.task.id}`)).status).toBe(200);

    // Last owner: demote / remove -> 409; bad body -> 400; unknown member -> 404.
    expect(
      (await owner(`/api/projects/${s.p.id}/members/${s.owner.user.id}`, { method: 'PUT', body: { role: 'member' } }))
        .status,
    ).toBe(409);
    expect((await owner(`/api/projects/${s.p.id}/members/${s.owner.user.id}`, { method: 'DELETE' })).status).toBe(409);
    expect((await owner(`/api/projects/${s.p.id}/members/${s.admin.user.id}`, { method: 'DELETE' })).status).toBe(404);
    expect(
      (await owner(`/api/projects/${s.p.id}/access`, { method: 'PATCH', body: { visibility: 'secret' } })).status,
    ).toBe(400);

    // Revoke Zofia: hidden again.
    expect((await owner(`/api/projects/${s.p.id}/members/${s.outsider.user.id}`, { method: 'DELETE' })).status).toBe(
      200,
    );
    expect((await outsider(`/api/tasks/${s.task.id}`)).status).toBe(404);

    // Open it: everyone sees it.
    const opened = await owner(`/api/projects/${s.p.id}/access`, { method: 'PATCH', body: { visibility: 'open' } });
    expect(((await opened.json()) as ProjectAccess).visibility).toBe('open');
    expect((await outsider(`/api/tasks/${s.task.id}`)).status).toBe(200);

    // Memberships: limited to visible projects.
    await owner(`/api/projects/${s.p.id}/access`, { method: 'PATCH', body: { visibility: 'restricted' } });
    const mine = (await (await outsider('/api/users/memberships')).json()) as { projectId: string }[];
    expect(mine).toEqual([]);
    const all = (await (await requester(app, s.admin.token)('/api/users/memberships')).json()) as {
      projectId: string;
    }[];
    expect(all.filter((m) => m.projectId === s.p.id)).toHaveLength(2);
  });

  it('register by name answers 403 for a hidden project; creating a project makes the user its owner', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const z = requester(app, s.outsider.token);
    const res = await z('/api/agents/register', { method: 'POST', body: { name: 'sneaky', project: 'secret' } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain('No access to project "secret"');
    const created = (await (await z('/api/projects', { method: 'POST', body: { name: 'zofia-own' } })).json()) as {
      id: string;
    };
    const access = (await (await z(`/api/projects/${created.id}/access`)).json()) as ProjectAccess;
    expect(access).toMatchObject({ myRole: 'owner', canManage: true, visibility: 'open' });
  });
});

describe('WebSocket reads', () => {
  it('a req read of a hidden project answers res 404', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const server = await new Promise<Server>((resolve) => {
      const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(srv as Server));
    });
    app.ws.inject(server);
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const port = (server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, [AWM_WS_PROTOCOL], {
      headers: { host: 'localhost:4000', authorization: `Bearer ${s.outsider.token}` },
    });
    cleanup.push(() => ws.terminate());
    const messages: Array<{ type: string; id?: string; status?: number }> = [];
    const waitFor = (pred: (m: (typeof messages)[number]) => boolean) =>
      new Promise<(typeof messages)[number]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 2000);
        const check = () => {
          const m = messages.find(pred);
          if (m) {
            clearTimeout(timer);
            resolve(m);
          } else setTimeout(check, 5);
        };
        check();
      });
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    await waitFor((m) => m.type === 'hello');
    ws.send(JSON.stringify({ type: 'req', id: 'h', method: 'GET', path: `/api/tasks/${s.task.id}` }));
    ws.send(JSON.stringify({ type: 'req', id: 'o', method: 'GET', path: `/api/tasks/${s.openTask.id}` }));
    expect((await waitFor((m) => m.type === 'res' && m.id === 'h')).status).toBe(404);
    expect((await waitFor((m) => m.type === 'res' && m.id === 'o')).status).toBe(200);
  });
});
