import type { Project, TaskDetail } from '@awm/shared';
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

const req = (path: string, method = 'GET', body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: 'localhost:4000', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('REST task keys', () => {
  it('a task key works in /api/tasks/:id routes; unknown keys are 404', async () => {
    const p = services.projects.create({ name: 'AgentWorkingManager' });
    const t = services.tasks.create({ projectId: p.id, title: 'T' });
    const got = await req('/api/tasks/awm-1');
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ id: t.id, key: 'AWM-1', number: 1 });
    const patched = await req('/api/tasks/AWM-1', 'PATCH', { title: 'Renamed' });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as TaskDetail).title).toBe('Renamed');
    expect((await req('/api/tasks/AWM-1/notes', 'POST', { text: 'hi' })).status).toBe(200);
    expect((await req('/api/tasks/AWM-2')).status).toBe(404);
    expect((await req(`/api/projects/${p.id}/tasks`)).status).toBe(200);
  });

  it('project key on create and update: 400 invalid, 409 taken', async () => {
    const created = await req('/api/projects', 'POST', { name: 'Orbit', key: 'orb' });
    expect(created.status).toBe(201);
    const orbit = (await created.json()) as Project;
    expect(orbit.key).toBe('ORB');
    const other = (await (await req('/api/projects', 'POST', { name: 'Other' })).json()) as Project;
    expect(other.key).toBe('OTH');
    expect((await req(`/api/projects/${other.id}`, 'PATCH', { key: '1X' })).status).toBe(400);
    const taken = await req(`/api/projects/${other.id}`, 'PATCH', { key: 'Orb' });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: 'Project key already exists: ORB' });
    const ok = await req(`/api/projects/${other.id}`, 'PATCH', { key: 'zz9' });
    expect(((await ok.json()) as Project).key).toBe('ZZ9');
    expect((await req('/api/projects', 'POST', { name: 'Third', key: 'ZZ9' })).status).toBe(409);
  });
});
