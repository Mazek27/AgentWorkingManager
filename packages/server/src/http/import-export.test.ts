import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { ExportEnvelopeSchema } from '@awm/shared';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { parseCsv } from '../services/csv.js';
import { createServices, type Services } from '../services/index.js';
import { DEFAULT_LIMITS } from './limits.js';

let services: Services;
let closers: Array<() => void> = [];

function makeApp(): Hono {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  const app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    limits: DEFAULT_LIMITS,
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  closers.push(() => sqlite.close());
  return app;
}

afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function seed() {
  const { project } = services.agents.register({ name: 'alice', project: 'My Project' });
  const a = services.tasks.create({ projectId: project.id, title: 'A' });
  services.tasks.create({ projectId: project.id, title: 'B', status: 'done', blockedBy: [a.id] });
  return { project, a };
}

describe('GET /api/projects/:id/export/tasks', () => {
  it('streams the JSON envelope with download headers', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export/tasks`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const day = new Date().toISOString().slice(0, 10);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="My-Project-all-${day}.json"; filename*=UTF-8''My-Project-all-${day}.json`,
    );
    const env = ExportEnvelopeSchema.parse(await res.json());
    expect(env.tasks.map((t) => t.title)).toEqual(['A', 'B']);
    expect(env.counts).toEqual({ tasks: 2, subtasks: 0 });
  });

  it('serves CSV with scope and flags', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export/tasks?format=csv&scope=done&includeArchived=false`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toContain(`-done-`);
    expect(res.headers.get('content-disposition')).toContain('.csv"');
    const rows = parseCsv(await res.text());
    expect(rows).toHaveLength(2);
    expect(rows[1]![1]).toBe('B');
  });

  it('treats empty parameters as absent', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export/tasks?format=&scope=&documents=`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('400 for an invalid query, 404 for an unknown project (before streaming)', async () => {
    const app = makeApp();
    const { project } = seed();
    for (const q of ['format=xml', 'scope=weird', 'includeArchived=maybe']) {
      const res = await app.request(`/api/projects/${project.id}/export/tasks?${q}`);
      expect(res.status).toBe(400);
    }
    const missing = await app.request('/api/projects/nope/export/tasks');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-disposition')).toBeNull();
    expect(await missing.json()).toHaveProperty('error');
  });

  it('leaves the changelog export untouched', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export?format=json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('entries');
  });
});
