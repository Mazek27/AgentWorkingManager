import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function makeApp(): { app: Hono; services: Services } {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const app = createApp({ services, bus, mcp, port: 4000, staticDir: '/nonexistent-awm-static-dir', auth: AUTH_OFF });
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  return { app, services };
}

const req = (app: Hono, path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
  const headers: Record<string, string> = { host: 'localhost:4000' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return app.request(path, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
};

describe('/api/me notifications', () => {
  it('feed, mark read and settings for a signed-in user (viewers included); anonymous 409', async () => {
    const { app, services } = makeApp();
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    const { agent, project } = services.agents.register({ name: 'bot', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'Fix login' }, { agentId: agent.id });

    expect((await req(app, '/api/me/notifications')).status).toBe(409);
    expect(await (await req(app, '/api/me/notification-settings')).json()).toEqual({
      error: 'Notifications need a signed-in user',
    });

    expect((await req(app, `/api/tasks/${task.id}/watch`, { method: 'PUT', token: viewer.token })).status).toBe(200);
    services.tasks.update(task.id, { status: 'blocked' }, { agentId: agent.id });

    const feed = await (await req(app, '/api/me/notifications?unread=1&limit=10', { token: viewer.token })).json();
    expect(feed).toMatchObject({
      unreadCount: 1,
      nextBefore: null,
      notifications: [{ kind: 'blocked', reason: 'watching', taskId: task.id }],
    });
    expect((await req(app, '/api/me/notifications?limit=0', { token: viewer.token })).status).toBe(400);

    expect(await (await req(app, '/api/me/notifications/unread-count', { token: viewer.token })).json()).toEqual({
      unreadCount: 1,
    });
    expect((await req(app, '/api/me/notifications/unread-count')).status).toBe(409);

    const read = await req(app, '/api/me/notifications/read', {
      method: 'POST',
      body: { all: true },
      token: viewer.token,
    });
    expect(await read.json()).toEqual({ unreadCount: 0 });
    expect(
      (await req(app, '/api/me/notifications/read', { method: 'POST', body: { ids: [] }, token: viewer.token })).status,
    ).toBe(400);

    const put = await req(app, '/api/me/notification-settings', {
      method: 'PUT',
      body: { kinds: { done: { channels: ['inApp'], scope: 'all' } } },
      token: viewer.token,
    });
    expect(put.status).toBe(200);
    expect((await put.json()).global).toEqual({ kinds: { done: { channels: ['inApp'], scope: 'all' } } });
    expect(
      (
        await req(app, '/api/me/notification-settings', {
          method: 'PUT',
          body: { kinds: { done: { channels: ['fax'] } } },
          token: viewer.token,
        })
      ).status,
    ).toBe(400);
    // projectDigest only allows the email channel.
    const digestIn = { kinds: { projectDigest: { channels: ['inApp'] } } };
    expect(
      (await req(app, '/api/me/notification-settings', { method: 'PUT', body: digestIn, token: viewer.token })).status,
    ).toBe(400);
    expect(
      (
        await req(app, `/api/me/notification-settings/projects/${project.id}`, {
          method: 'PUT',
          body: digestIn,
          token: viewer.token,
        })
      ).status,
    ).toBe(400);

    const override = await req(app, `/api/me/notification-settings/projects/${project.id}`, {
      method: 'PUT',
      body: { kinds: {}, muted: true },
      token: viewer.token,
    });
    expect((await override.json()).projects).toEqual([{ projectId: project.id, override: { kinds: {}, muted: true } }]);
    expect(
      (
        await req(app, '/api/me/notification-settings/projects/nope', {
          method: 'PUT',
          body: { kinds: {} },
          token: viewer.token,
        })
      ).status,
    ).toBe(404);
    const removed = await req(app, `/api/me/notification-settings/projects/${project.id}`, {
      method: 'DELETE',
      token: viewer.token,
    });
    expect((await removed.json()).projects).toEqual([]);
  });
});

describe('user email (PUT /api/me/email, masking)', () => {
  it('a viewer sets and clears their own address; invalid 400; anonymous 409', async () => {
    const { app, services } = makeApp();
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    const put = (email: unknown, token?: string) =>
      req(app, '/api/me/email', { method: 'PUT', body: { email }, ...(token ? { token } : {}) });
    expect((await put('a@b.pl')).status).toBe(409);
    const ok = await put('  Vic@Example.COM ', viewer.token);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: viewer.user.id, email: 'vic@example.com' });
    expect((await put('nope', viewer.token)).status).toBe(400);
    expect(((await (await put(null, viewer.token)).json()) as { email: string | null }).email).toBeNull();
  });

  it('email is visible to an admin, the anonymous owner and the user itself, never to other members', async () => {
    const { app, services } = makeApp();
    const ola = services.users.create({ name: 'Ola', role: 'member', email: 'ola@example.com' });
    const bob = services.users.create({ name: 'Bob', role: 'member', email: 'bob@example.com' });
    const adm = services.users.create({ name: 'Ada', role: 'admin' });
    const emails = async (token?: string) => {
      const list = (await (await req(app, '/api/users', token ? { token } : {})).json()) as Array<{
        name: string;
        email: string | null;
      }>;
      return Object.fromEntries(list.map((u) => [u.name, u.email]));
    };
    expect(await emails()).toEqual({ Ada: null, Bob: 'bob@example.com', Ola: 'ola@example.com' });
    expect(await emails(adm.token)).toEqual({ Ada: null, Bob: 'bob@example.com', Ola: 'ola@example.com' });
    expect(await emails(ola.token)).toEqual({ Ada: null, Bob: null, Ola: 'ola@example.com' });
    const meOla = (await (await req(app, '/api/auth/me', { token: ola.token })).json()) as { user: { email: string } };
    expect(meOla.user.email).toBe('ola@example.com');
    expect(JSON.stringify(await (await req(app, '/api/auth/me', { token: bob.token })).json())).not.toContain('ola@');
    expect(
      (await req(app, `/api/users/${ola.user.id}`, { method: 'PATCH', body: { email: 'x@y.pl' }, token: bob.token }))
        .status,
    ).toBe(403);
    const patched = await req(app, `/api/users/${ola.user.id}`, {
      method: 'PATCH',
      body: { email: null },
      token: adm.token,
    });
    expect(((await patched.json()) as { email: string | null }).email).toBeNull();
  });
});
