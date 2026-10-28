import type { PathReservation, ReservePathsResult } from '@awm/shared';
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

describe('path reservation routes', () => {
  it('reserves, warns on overlap (200), lists per task and project, releases', async () => {
    const { agent } = services.agents.register({ name: 'alice', project: 'demo' });
    const t1 = services.tasks.create({ projectId: agent.projectId, title: 'one' });
    const t2 = services.tasks.create({ projectId: agent.projectId, title: 'two' });

    const r1 = await req(`/api/tasks/${t1.id}/paths`, 'POST', { paths: ['src/a'] });
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as ReservePathsResult).warnings).toEqual([]);

    const r2 = await req(`/api/tasks/${t2.key}/paths`, 'POST', { paths: ['src/a/x.ts'] });
    expect(r2.status).toBe(200);
    const body = (await r2.json()) as ReservePathsResult;
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]?.otherTaskId).toBe(t1.id);

    expect(((await (await req(`/api/tasks/${t2.id}/paths`, 'GET')).json()) as PathReservation[]).length).toBe(1);
    const all = (await (await req(`/api/projects/${agent.projectId}/paths`, 'GET')).json()) as PathReservation[];
    expect(all.length).toBe(2);

    expect((await req(`/api/tasks/${t1.id}/paths`, 'POST', { paths: [] })).status).toBe(400);
    const del = await req(`/api/tasks/${t1.id}/paths`, 'DELETE');
    expect(await del.json()).toEqual({ released: 1 });
    const delSome = await req(`/api/tasks/${t2.id}/paths`, 'DELETE', { paths: ['src/a/x.ts'] });
    expect(await delSome.json()).toEqual({ released: 1 });
  });
});
