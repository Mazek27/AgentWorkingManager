import type { TaskDetail } from '@awm/shared';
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
    const ok = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', {
      ids: [a.id, b.id],
      patch: { status: 'blocked' },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ changed: [a.id, b.id] });
    expect(services.tasks.mustGet(b.id).status).toBe('blocked');
    expect((await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: [a.id], patch: {} })).status).toBe(400);
    expect(
      (await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: ['nope'], patch: { priority: 'p0' } })).status,
    ).toBe(404);
  });

  it('PATCH bulk sets / clears dueDate; an invalid date is 400', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const url = `/api/projects/${p.id}/tasks/bulk`;
    expect((await req(url, 'PATCH', { ids: [a.id], patch: { dueDate: '2026-10-20' } })).status).toBe(200);
    expect(services.tasks.mustGet(a.id).dueDate).toBe('2026-10-20');
    expect((await req(url, 'PATCH', { ids: [a.id], patch: { dueDate: null } })).status).toBe(200);
    expect(services.tasks.mustGet(a.id).dueDate).toBeNull();
    expect((await req(url, 'PATCH', { ids: [a.id], patch: { dueDate: '2026-13-40' } })).status).toBe(400);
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

  it('custom fields over REST: create 409 for a missing required field, PATCH / bulk merge values, fields filter 200 / 400', async () => {
    const p = services.projects.create({ name: 'demo' });
    const sev = services.fields.create(p.id, {
      name: 'Severity',
      type: 'choice',
      options: [{ name: 'low' }, { name: 'high' }],
      required: true,
    });
    const pts = services.fields.create(p.id, { name: 'Points', type: 'number', inList: true });
    const [low, high] = sev.options.map((o) => o.id);
    const missing = await req('/api/tasks', 'POST', { projectId: p.id, title: 'A' });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: 'Required fields missing: Severity (choice: low, high)' });
    const created = await req('/api/tasks', 'POST', { projectId: p.id, title: 'A', fieldValues: { [sev.id]: low } });
    expect(created.status).toBe(201);
    const a = (await created.json()) as TaskDetail;
    expect(a.fields).toEqual({ [sev.id]: low });
    const patched = await req(`/api/tasks/${a.id}`, 'PATCH', { fields: { points: 3 } });
    expect(((await patched.json()) as TaskDetail).fields).toEqual({ [sev.id]: low, [pts.id]: 3 });
    expect((await req(`/api/tasks/${a.id}`, 'PATCH', { fields: { points: 'x' } })).status).toBe(400);
    expect((await req(`/api/tasks/${a.id}`, 'PATCH', { fields: { severity: 'mid' } })).status).toBe(404);
    expect((await req(`/api/tasks/${a.id}`, 'PATCH', { fieldValues: { [sev.id]: null } })).status).toBe(409);
    const bulk = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', {
      ids: [a.id],
      patch: { fieldValues: { [sev.id]: high } },
    });
    expect(await bulk.json()).toEqual({ changed: [a.id] });
    const list = await req(
      `/api/projects/${p.id}/tasks?fields=${encodeURIComponent(`${pts.id}:2..;${sev.id}:${high}`)}`,
      'GET',
    );
    expect(list.status).toBe(200);
    // Lists carry the onCard / inList fields plus every choice / boolean field (swimlane grouping).
    expect(((await list.json()) as TaskDetail[]).map((t) => t.fields)).toEqual([{ [pts.id]: 3, [sev.id]: high }]);
    expect((await req(`/api/projects/${p.id}/tasks?fields=${pts.id}:true`, 'GET')).status).toBe(400);
    expect((await req(`/api/projects/${p.id}/tasks?fields=nocolon`, 'GET')).status).toBe(400);
  });

  it('PATCH bulk sets / clears parentId; the parent itself in the ids is 409 and nothing is written', async () => {
    const p = services.projects.create({ name: 'demo' });
    const epic = services.tasks.create({ projectId: p.id, title: 'Epic' });
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const b = services.tasks.create({ projectId: p.id, title: 'B' });
    const bad = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', {
      ids: [a.id, epic.id, b.id],
      patch: { parentId: epic.id },
    });
    expect(bad.status).toBe(409);
    expect(services.tasks.mustGet(a.id).parentId).toBeNull();
    const ok = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', {
      ids: [a.id, b.id],
      patch: { parentId: epic.id },
    });
    expect(ok.status).toBe(200);
    expect(services.tasks.mustGet(a.id).parentId).toBe(epic.id);
    expect(services.tasks.mustGet(b.id).parentId).toBe(epic.id);
    const clear = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', {
      ids: [a.id, b.id],
      patch: { parentId: null },
    });
    expect(clear.status).toBe(200);
    expect(services.tasks.mustGet(a.id).parentId).toBeNull();
  });

  it('POST bulk create takes parentId as a batch key and as an existing id', async () => {
    const p = services.projects.create({ name: 'demo' });
    const existing = services.tasks.create({ projectId: p.id, title: 'Existing' });
    const res = await req(`/api/projects/${p.id}/tasks/bulk`, 'POST', {
      tasks: [
        { key: 'e', title: 'Epic' },
        { title: 'Kid', parentId: 'e' },
        { title: 'Kid 2', parentId: existing.id },
      ],
    });
    expect(res.status).toBe(201);
    const { tasks } = (await res.json()) as { tasks: { id: string }[] };
    expect(services.tasks.mustGet(tasks[1].id).parentId).toBe(tasks[0].id);
    expect(services.tasks.mustGet(tasks[2].id).parentId).toBe(existing.id);
  });
});
