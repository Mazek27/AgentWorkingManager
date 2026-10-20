import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

let app: Hono;
let services: Services;
let close: () => void;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
  close = () => sqlite.close();
});

afterEach(() => close());

const req = async (path: string, method: string, body: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { host: 'localhost:4000', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe('REST modelWarning (CONTRACT "Subtask model")', () => {
  it('POST /api/tasks lists explicit steps without a model; absent when all have one', async () => {
    const p = services.projects.create({ name: 'demo' });
    const t = await req('/api/tasks', 'POST', {
      projectId: p.id,
      title: 'T',
      subtasks: ['plain', { title: 'sized', estimate: 'S' }, { title: 'ok', model: 'haiku' }],
    });
    expect(t.status).toBe(201);
    expect(t.body.modelWarning).toContain('2 subtask(s) have no model (opus|sonnet|haiku): plain; sized.');
    const all = await req('/api/tasks', 'POST', {
      projectId: p.id,
      title: 'U',
      subtasks: [{ title: 'a', model: 'opus' }],
    });
    expect(Object.keys(all.body)).not.toContain('modelWarning');
  });

  it('POST /api/projects/:id/tasks/bulk carries modelWarning', async () => {
    const p = services.projects.create({ name: 'demo' });
    const bulk = await req(`/api/projects/${p.id}/tasks/bulk`, 'POST', {
      tasks: [
        { title: 'A', subtasks: ['x'] },
        { title: 'B', subtasks: [{ title: 'y', model: 'sonnet' }] },
      ],
    });
    expect(bulk.status).toBe(201);
    expect(bulk.body.modelWarning).toContain('1 subtask(s) have no model');
    expect(bulk.body.modelWarning).toContain(': x.');
  });

  it('PUT /api/tasks/:id/subtasks/sync lists only the steps it created without a model', async () => {
    const p = services.projects.create({ name: 'demo' });
    const t = services.tasks.create({ projectId: p.id, title: 'T', subtasks: ['old'] });
    const synced = await req(`/api/tasks/${t.id}/subtasks/sync`, 'PUT', {
      items: [
        { title: 'old', status: 'done' },
        { title: 's1', status: 'todo' },
        { title: 's2', status: 'todo', model: 'opus' },
      ],
    });
    expect(synced.status).toBe(200);
    expect(synced.body.modelWarning).toContain('1 subtask(s) have no model');
    expect(synced.body.modelWarning).toContain(': s1.');
    const again = await req(`/api/tasks/${t.id}/subtasks/sync`, 'PUT', { items: [{ title: 's1', status: 'done' }] });
    expect(Object.keys(again.body)).not.toContain('modelWarning');
  });

  it('POST /api/tasks/:id/subtasks keeps the bare array', async () => {
    const p = services.projects.create({ name: 'demo' });
    const t = services.tasks.create({ projectId: p.id, title: 'T' });
    const res = await app.request(`/api/tasks/${t.id}/subtasks`, {
      method: 'POST',
      headers: { host: 'localhost:4000', 'content-type': 'application/json' },
      body: JSON.stringify({ titles: ['n1'] }),
    });
    expect(res.status).toBe(201);
    expect(Array.isArray(await res.json())).toBe(true);
  });
});
