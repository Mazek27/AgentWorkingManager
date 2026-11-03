import type { Comment, CommentsPage, Mentionable, User } from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AwmApp, createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

const TOKEN = 'server-token-abcdefghijklmnop';
const auth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: false };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function makeStack() {
  const { sqlite, db } = openDb(':memory:');
  const services = createServices(db, new EventBus());
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus: new EventBus(),
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => false,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
  });
  return { app, services };
}

type Req = (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>;
const requester =
  (app: AwmApp, token: string): Req =>
  (path, init = {}) => {
    const headers: Record<string, string> = { host: 'localhost:4000', authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    return Promise.resolve(
      app.request(path, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      }),
    );
  };

function seed(services: Services) {
  const mk = (name: string, role: User['role'] = 'member') => services.users.create({ name, role });
  const karol = mk('Karol');
  const ola = mk('Ola');
  const outsider = mk('Zofia');
  const viewer = mk('Vera', 'viewer');
  const admin = mk('Ada', 'admin');
  const p = services.projects.create({ name: 'demo' });
  services.access.addMember(p.id, karol.user.id, 'owner');
  services.access.addMember(p.id, ola.user.id, 'member');
  services.access.addMember(p.id, viewer.user.id, 'member');
  services.access.setVisibility(p.id, 'restricted');
  const { agent } = services.agents.register({ name: 'reviewer', project: 'demo' });
  const task = services.tasks.create({ projectId: p.id, title: 'T' });
  return { karol, ola, outsider, viewer, admin, p, agent, task };
}

describe('comments REST', () => {
  it('adds (201 Comment only), lists and pages comments of a task', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const karol = requester(app, s.karol.token);
    const res = await karol(`/api/tasks/${s.task.id}/comments`, {
      method: 'POST',
      body: { body: 'hi @reviewer @nobody' },
    });
    expect(res.status).toBe(201);
    const comment = (await res.json()) as Comment & { unresolved?: unknown };
    expect(comment).toMatchObject({ taskId: s.task.id, body: 'hi @reviewer @nobody', userName: 'Karol' });
    expect(comment.mentions).toEqual([{ kind: 'agent', id: s.agent.id, name: 'reviewer' }]);
    expect(comment.unresolved).toBeUndefined();

    await karol(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: { body: 'second' } });
    const page = (await (await karol(`/api/tasks/${s.task.id}/comments?limit=1`)).json()) as CommentsPage;
    expect(page.total).toBe(2);
    expect(page.comments.map((c) => c.body)).toEqual(['second']);
    const older = (await (
      await karol(`/api/tasks/${s.task.id}/comments?beforeId=${page.comments[0]!.id}`)
    ).json()) as CommentsPage;
    expect(older.comments.map((c) => c.id)).toEqual([comment.id]);
    expect((await karol(`/api/tasks/${s.task.id}/comments?limit=0`)).status).toBe(400);
  });

  it('validates input and unknown ids', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const karol = requester(app, s.karol.token);
    expect((await karol(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: { body: '' } })).status).toBe(400);
    expect((await karol(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: {} })).status).toBe(400);
    expect((await karol('/api/tasks/nope/comments', { method: 'POST', body: { body: 'x' } })).status).toBe(404);
    expect((await karol('/api/comments/nope', { method: 'PATCH', body: { body: 'x' } })).status).toBe(404);
    expect((await karol('/api/comments/nope', { method: 'DELETE' })).status).toBe(404);
  });

  it('edits own comments (409 for others), deletes by author or admin with 204', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const karol = requester(app, s.karol.token);
    const ola = requester(app, s.ola.token);
    const admin = requester(app, s.admin.token);
    const c = (await (
      await karol(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: { body: 'one' } })
    ).json()) as Comment;

    const edited = await karol(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: 'two' } });
    expect(edited.status).toBe(200);
    expect(((await edited.json()) as Comment).editedAt).not.toBeNull();
    expect((await karol(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: '' } })).status).toBe(400);
    expect((await ola(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: 'x' } })).status).toBe(409);
    expect((await ola(`/api/comments/${c.id}`, { method: 'DELETE' })).status).toBe(409);

    const del = await admin(`/api/comments/${c.id}`, { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe('');
    expect((await karol(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: 'x' } })).status).toBe(409);
    const page = (await (await karol(`/api/tasks/${s.task.id}/comments`)).json()) as CommentsPage;
    expect(page).toMatchObject({ total: 0, comments: [{ id: c.id, body: '' }] });
  });

  it('answers mentionables of a project', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const res = await requester(app, s.karol.token)(`/api/projects/${s.p.id}/mentionables`);
    expect(res.status).toBe(200);
    const list = (await res.json()) as Mentionable[];
    expect(list.map((m) => m.name)).toEqual(expect.arrayContaining(['Karol', 'Ola', 'reviewer']));
    expect(list.map((m) => m.name)).not.toContain('Zofia');
    expect((await requester(app, s.admin.token)('/api/projects/nope/mentionables')).status).toBe(404);
  });

  it('gives viewers 403 on writes but lets them read', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const c = services.comments.add(s.task.id, { body: 'x' }, { agentId: s.agent.id }).comment;
    const viewer = requester(app, s.viewer.token);
    expect((await viewer(`/api/tasks/${s.task.id}/comments`)).status).toBe(200);
    expect((await viewer(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: { body: 'y' } })).status).toBe(
      403,
    );
    expect((await viewer(`/api/comments/${c.id}`, { method: 'PATCH', body: { body: 'y' } })).status).toBe(403);
    expect((await viewer(`/api/comments/${c.id}`, { method: 'DELETE' })).status).toBe(403);
  });

  it('hides comments of a restricted project from outsiders (404)', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const c = services.comments.add(s.task.id, { body: 'secret' }, { agentId: s.agent.id }).comment;
    const z = requester(app, s.outsider.token);
    const cases: Array<[string, string, unknown?]> = [
      [`/api/tasks/${s.task.id}/comments`, 'GET'],
      [`/api/tasks/${s.task.id}/comments`, 'POST', { body: 'x' }],
      [`/api/comments/${c.id}`, 'PATCH', { body: 'x' }],
      [`/api/comments/${c.id}`, 'DELETE'],
      [`/api/projects/${s.p.id}/mentionables`, 'GET'],
    ];
    for (const [path, method, body] of cases) {
      expect((await z(path, { method, ...(body !== undefined ? { body } : {}) })).status, `${method} ${path}`).toBe(
        404,
      );
    }
    expect(services.comments.get(c.id).deletedAt).toBeNull();
  });

  it('replies with parentCommentId and toggles reactions on comments and messages (viewers 403, outsiders 404)', async () => {
    const { app, services } = makeStack();
    const s = seed(services);
    const karol = requester(app, s.karol.token);
    const ola = requester(app, s.ola.token);
    const root = (await (
      await karol(`/api/tasks/${s.task.id}/comments`, { method: 'POST', body: { body: 'root' } })
    ).json()) as Comment;
    const reply = await ola(`/api/tasks/${s.task.id}/comments`, {
      method: 'POST',
      body: { body: 'reply', parentCommentId: root.id },
    });
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as Comment).parentCommentId).toBe(root.id);

    const toggled = await ola(`/api/comments/${root.id}/reactions`, { method: 'POST', body: { emoji: '👀' } });
    expect(toggled.status).toBe(200);
    expect(await toggled.json()).toMatchObject({ added: true, reactions: [{ emoji: '👀', count: 1, mine: true }] });
    const page = (await (await karol(`/api/tasks/${s.task.id}/comments`)).json()) as CommentsPage;
    expect(page.comments.find((c) => c.id === root.id)?.reactions).toEqual([
      { emoji: '👀', count: 1, mine: false, by: ['Ola'] },
    ]);
    expect((await karol(`/api/comments/${root.id}/reactions`, { method: 'POST', body: { emoji: '🎉' } })).status).toBe(
      400,
    );
    const vera = requester(app, s.viewer.token);
    expect((await vera(`/api/comments/${root.id}/reactions`, { method: 'POST', body: { emoji: '👍' } })).status).toBe(
      403,
    );
    const zofia = requester(app, s.outsider.token);
    expect((await zofia(`/api/comments/${root.id}/reactions`, { method: 'POST', body: { emoji: '👍' } })).status).toBe(
      404,
    );

    const msg = services.messages.post({ projectId: s.p.id, text: 'hello' }, { agentId: s.agent.id });
    const onMsg = await karol(`/api/messages/${msg.id}/reactions`, { method: 'POST', body: { emoji: '✅' } });
    expect(await onMsg.json()).toMatchObject({ targetKind: 'message', added: true });
    const msgs = (await (await karol(`/api/projects/${s.p.id}/messages`)).json()) as Array<{ reactions?: unknown[] }>;
    expect(msgs[0]?.reactions).toEqual([{ emoji: '✅', count: 1, mine: true, by: ['Karol'] }]);
    expect((await zofia(`/api/messages/${msg.id}/reactions`, { method: 'POST', body: { emoji: '✅' } })).status).toBe(
      404,
    );
  });
});
