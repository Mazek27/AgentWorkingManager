import type { CustomField, CustomFieldWithCount } from '@awm/shared';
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

describe('REST custom fields', () => {
  it('create, list, patch, archive, delete', async () => {
    const p = services.projects.create({ name: 'demo' });
    const base = `/api/projects/${p.id}/fields`;
    const created = await req(base, 'POST', {
      name: 'Severity',
      type: 'choice',
      options: [{ name: 'low' }, { name: 'high', color: 'red' }],
      onCard: true,
    });
    expect(created.status).toBe(201);
    const f = (await created.json()) as CustomField;
    expect(f).toMatchObject({ name: 'Severity', type: 'choice', onCard: true, position: 1, archivedAt: null });
    expect(f.options[1]).toMatchObject({ name: 'high', color: 'red' });

    expect((await req(base, 'POST', { name: 'severity', type: 'text' })).status).toBe(409);
    expect((await req(base, 'POST', { name: 'X', type: 'choice' })).status).toBe(400);
    expect((await req('/api/projects/nope/fields', 'POST', { name: 'X', type: 'text' })).status).toBe(404);

    const listed = (await (await req(base, 'GET')).json()) as CustomFieldWithCount[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ taskCount: 0, optionCounts: {} });

    expect((await req(`/api/fields/${f.id}`, 'PATCH', { type: 'text' })).status).toBe(400);
    const patched = await req(`/api/fields/${f.id}`, 'PATCH', { name: 'Sev', inList: true });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ name: 'Sev', inList: true });
    expect((await req('/api/fields/nope', 'PATCH', { name: 'x' })).status).toBe(404);

    expect((await req(`/api/fields/${f.id}`, 'DELETE')).status).toBe(409);
    expect((await req(`/api/fields/${f.id}`, 'PATCH', { archived: true })).status).toBe(200);
    expect(((await (await req(base, 'GET')).json()) as unknown[]).length).toBe(0);
    expect(((await (await req(`${base}?includeArchived=true`, 'GET')).json()) as unknown[]).length).toBe(1);
    expect((await req(`/api/fields/${f.id}`, 'DELETE')).status).toBe(204);
    expect((await req(`/api/fields/${f.id}`, 'DELETE')).status).toBe(404);
  });
});
