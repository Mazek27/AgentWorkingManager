import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskDetail } from '@awm/shared';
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
  app = createApp({ services, bus, mcp: createMcpHandler(services), port: 4000, staticDir: '/nonexistent-awm-static-dir' });
  close = () => sqlite.close();
});

afterEach(() => close());

const req = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: 'localhost:4000', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('REST bulk update / delete and clone', () => {
  it('PATCH /api/projects/:id/tasks/bulk updates the tasks; 400 for an empty patch; 404 for an unknown id', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const b = services.tasks.create({ projectId: p.id, title: 'B' });
    const ok = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: [a.id, b.id], patch: { status: 'blocked' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ changed: [a.id, b.id] });
    expect(services.tasks.mustGet(b.id).status).toBe('blocked');
    expect((await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: [a.id], patch: {} })).status).toBe(400);
    expect((await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: ['nope'], patch: { priority: 'p0' } })).status).toBe(404);
  });

  it('POST /api/projects/:id/tasks/bulk-delete trashes the tasks', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const res = await req(`/api/projects/${p.id}/tasks/bulk-delete`, 'POST', { ids: [a.id] });
    expect(res.status).toBe(200);
    expect(services.tasks.get(a.id)).toBeNull();
  });

  it('POST /api/tasks/:id/clone returns 201 with the copy, with or without a body', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.tasks.create({ projectId: p.id, title: 'A', subtasks: ['s'] });
    const res = await req(`/api/tasks/${a.id}/clone`, 'POST');
    expect(res.status).toBe(201);
    const copy = (await res.json()) as TaskDetail;
    expect([copy.title, copy.subtasks.length]).toEqual(['Copy: A', 1]);
    const named = await req(`/api/tasks/${a.id}/clone`, 'POST', { title: 'B' });
    expect(((await named.json()) as TaskDetail).title).toBe('B');
    expect((await req('/api/tasks/nope/clone', 'POST')).status).toBe(404);
  });
});
