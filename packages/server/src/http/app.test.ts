import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

let app: Hono;
let bus: EventBus;
let close: () => void;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  bus = new EventBus();
  const services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    heartbeatMs: 30,
  });
  // Hono's app.request() sets no Host header; default to the allowed one unless a test overrides it.
  const rawRequest = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return rawRequest(input, { ...init, headers });
  }) as typeof app.request;
  close = () => sqlite.close();
});

afterEach(() => close());

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function createProject(name = 'demo') {
  const res = await app.request('/api/projects', json('POST', { name }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; name: string };
}

describe('REST', () => {
  it('creates and lists projects with taskCounts', async () => {
    const p = await createProject();
    const res = await app.request('/api/projects');
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; taskCounts: Record<string, number> }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(p.id);
    expect(list[0]!.taskCounts).toEqual({ total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0 });

    const one = await app.request(`/api/projects/${p.id}`);
    expect(one.status).toBe(200);
    const patched = await app.request(`/api/projects/${p.id}`, json('PATCH', { description: 'hi' }));
    expect(((await patched.json()) as { description: string }).description).toBe('hi');
  });

  it('task lifecycle: create with subtasks, promote parent, note, activity, delete', async () => {
    const p = await createProject();
    const created = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'T1', subtasks: ['a', 'b'] }),
    );
    expect(created.status).toBe(201);
    const task = (await created.json()) as {
      id: string;
      status: string;
      subtasks: Array<{ id: string }>;
      subtaskCounts: { total: number };
    };
    expect(task.status).toBe('todo');
    expect(task.subtasks).toHaveLength(2);
    expect(task.subtaskCounts.total).toBe(2);

    const sub = await app.request(`/api/subtasks/${task.subtasks[0]!.id}`, json('PATCH', { status: 'in_progress' }));
    expect(sub.status).toBe(200);
    expect(((await sub.json()) as { status: string }).status).toBe('in_progress');

    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as { status: string };
    expect(detail.status).toBe('in_progress');

    const note = await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: 'hello' }));
    expect(note.status).toBe(200);
    expect(((await note.json()) as { notes: string }).notes).toContain('hello');

    const added = await app.request(`/api/tasks/${task.id}/subtasks`, json('POST', { titles: ['c'] }));
    expect(added.status).toBe(201);
    expect((await added.json()) as unknown[]).toHaveLength(1);

    const tasks = await app.request(`/api/projects/${p.id}/tasks?status=in_progress`);
    expect(((await tasks.json()) as unknown[]).length).toBe(1);

    const activity = await app.request(`/api/projects/${p.id}/activity?limit=5`);
    const acts = (await activity.json()) as Array<{ type: string; agentId: string | null }>;
    expect(acts.length).toBeGreaterThan(0);
    expect(acts.length).toBeLessThanOrEqual(5);
    expect(acts.every((a) => a.agentId === null)).toBe(true);
    expect(acts.map((a) => a.type)).toContain('note.added');

    const agents = await app.request(`/api/projects/${p.id}/agents`);
    expect(await agents.json()).toEqual([]);
    expect(await (await app.request('/api/agents')).json()).toEqual([]);

    const del = await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe('');
    const gone = await app.request(`/api/tasks/${task.id}`);
    expect(gone.status).toBe(404);
  });

  it('deletes subtasks with an empty 204', async () => {
    const p = await createProject();
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T', subtasks: ['x'] }))
    ).json()) as { subtasks: Array<{ id: string }> };
    const res = await app.request(`/api/subtasks/${task.subtasks[0]!.id}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('returns JSON 404 for unknown resources', async () => {
    const res = await app.request('/api/tasks/nope');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { error: string }).error).toMatch(/not found/i);

    expect((await app.request('/api/projects/nope')).status).toBe(404);
    expect((await app.request('/api/projects/nope/tasks')).status).toBe(404);
    expect((await app.request('/api/subtasks/nope', json('PATCH', { status: 'done' }))).status).toBe(404);
    const unknownRoute = await app.request('/api/does-not-exist');
    expect(unknownRoute.status).toBe(404);
    expect(((await unknownRoute.json()) as { error: string }).error).toBeTruthy();
  });

  it('returns 400 with zod details for invalid bodies and queries', async () => {
    const res = await app.request('/api/projects', json('POST', { name: '' }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; details: unknown[] };
    expect(body.error).toBe('Validation failed');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThan(0);

    const malformed = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);

    const p = await createProject();
    const badQuery = await app.request(`/api/projects/${p.id}/tasks?status=bogus`);
    expect(badQuery.status).toBe(400);
  });

  it('returns 409 for duplicate project names', async () => {
    await createProject('dup');
    const res = await app.request('/api/projects', json('POST', { name: 'dup' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBeTruthy();
  });

  it('serves a placeholder page when the UI is not built, and keeps /api JSON', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('pnpm build');
  });

  it('mounts the MCP handler at /mcp', async () => {
    const res = await app.request('/mcp', { method: 'POST' });
    expect(res.status).toBeGreaterThan(0);
  });
});

describe('CSRF guard', () => {
  const post = (headers: Record<string, string>, url = 'http://localhost:4000/api/projects') =>
    app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ name: `p-${Math.random()}` }),
    });

  it('rejects a foreign Origin on writes with 403', async () => {
    const res = await post({ origin: 'http://evil.example', host: 'localhost:4000' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden origin' });
    const del = await app.request('/api/tasks/x', { method: 'DELETE', headers: { origin: 'http://evil.example' } });
    expect(del.status).toBe(403);
  });

  it('allows own origin, Vite dev origin and requests without Origin', async () => {
    expect((await post({})).status).toBe(201);
    expect((await post({ origin: 'http://localhost:4000', host: 'localhost:4000' })).status).toBe(201);
    expect((await post({ origin: 'http://127.0.0.1:4000', host: '127.0.0.1:4000' })).status).toBe(201);
    expect((await post({ origin: 'http://localhost:5173', host: 'localhost:4000' })).status).toBe(201);
    // Reads are never blocked.
    const get = await app.request('/api/projects', { headers: { origin: 'http://evil.example' } });
    expect(get.status).toBe(200);
  });

  it('requires application/json bodies (415)', async () => {
    const res = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: 'Expected application/json' });
  });

  it('allows requests without Origin to /mcp but rejects foreign Origin', async () => {
    const ok = await app.request('/mcp', { method: 'POST' });
    expect(ok.status).not.toBe(403);
    const bad = await app.request('/mcp', { method: 'POST', headers: { origin: 'http://evil.example' } });
    expect(bad.status).toBe(403);
  });

  it('rejects unknown or missing Host (DNS rebinding) on every route', async () => {
    const get = await app.request('/api/projects', { headers: { host: 'evil.example' } });
    expect(get.status).toBe(403);
    expect(await get.json()).toEqual({ error: 'Forbidden host' });
    const rebind = await post({ origin: 'http://evil.example', host: 'evil.example' });
    expect(rebind.status).toBe(403);
    expect((await app.request('/mcp', { method: 'POST', headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await app.request('/', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await app.request('/api/projects', { headers: { host: 'localhost:9999' } })).status).toBe(403);
  });
});

describe('SSE', () => {
  it('sends hello, forwards change events and heartbeats, and unsubscribes on abort', async () => {
    const ac = new AbortController();
    const res = await app.request('/api/events', { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 3000;
      while (!buf.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}; got: ${buf}`);
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended; got: ${buf}`);
        buf += decoder.decode(value, { stream: true });
      }
    };

    await readUntil('event: hello');
    expect(buf).toContain('data: {"ok":true}');
    expect(bus.listenerCount).toBe(1);

    const p = await createProject();
    await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'live' }));
    await readUntil('"type":"task.changed"');
    expect(buf).toContain('event: change');

    await readUntil(': ping');

    ac.abort();
    await reader.cancel().catch(() => {});
    const deadline = Date.now() + 2000;
    while (bus.listenerCount > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(bus.listenerCount).toBe(0);
  });
});
