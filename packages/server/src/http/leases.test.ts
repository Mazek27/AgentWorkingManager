import type { AcquireLeaseResult, ListLeasesResult } from '@awm/shared';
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

const req = (path: string, method: string, body?: unknown, agentId?: string) =>
  app.request(path, {
    method,
    headers: {
      host: 'localhost:4000',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(agentId ? { 'x-awm-agent-id': agentId } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const setup = () => {
  const a = services.agents.register({ name: 'a', project: 'demo' });
  const b = services.agents.register({ name: 'b', project: 'demo' });
  return { projectId: a.project.id, a: a.agent.id, b: b.agent.id };
};

describe('REST leases', () => {
  it('acquire (200), queue, list, renew, release', async () => {
    const { projectId, a, b } = setup();
    const base = `/api/projects/${projectId}/leases/merge-deploy`;
    const got = await req(`${base}/acquire`, 'POST', {}, a);
    expect(got.status).toBe(200);
    expect(((await got.json()) as AcquireLeaseResult).acquired).toBe(true);
    const q = (await (await req(`${base}/acquire`, 'POST', { wait: true }, b)).json()) as AcquireLeaseResult;
    expect(q).toMatchObject({ acquired: false, position: 1 });
    const list = (await (await req(`/api/projects/${projectId}/leases`, 'GET')).json()) as ListLeasesResult;
    expect(list.leases).toHaveLength(1);
    expect(list.leases[0]).toMatchObject({ name: 'merge-deploy' });
    expect((await req(`${base}/renew`, 'POST', { ttlSeconds: 60 }, a)).status).toBe(200);
    expect((await req(`${base}/renew`, 'POST', {}, b)).status).toBe(409);
    const rel = await req(`${base}/release`, 'POST', undefined, a);
    expect(rel.status).toBe(200);
    expect(await rel.json()).toMatchObject({ released: true });
  });

  it('400 for a missing / unknown agent, an agent of another project, a bad name or body; 404 project', async () => {
    const { projectId, a } = setup();
    const other = services.agents.register({ name: 'x', project: 'other' }).agent.id;
    const base = `/api/projects/${projectId}/leases/merge-deploy`;
    expect((await req(`${base}/acquire`, 'POST', {})).status).toBe(400);
    expect((await req(`${base}/acquire`, 'POST', {}, 'nope')).status).toBe(400);
    expect((await req(`${base}/acquire`, 'POST', {}, other)).status).toBe(400);
    expect((await req(`${base}/release`, 'POST', undefined, other)).status).toBe(400);
    expect((await req(`/api/projects/${projectId}/leases/Bad%20Name/acquire`, 'POST', {}, a)).status).toBe(400);
    expect((await req(`${base}/acquire`, 'POST', { ttlSeconds: 1 }, a)).status).toBe(400);
    expect((await req('/api/projects/nope/leases', 'GET')).status).toBe(404);
  });

  it('DELETE force-releases for a UI user (200), 404 when free; an agent may not force (403)', async () => {
    const { projectId, a } = setup();
    const base = `/api/projects/${projectId}/leases/merge-deploy`;
    expect((await req(base, 'DELETE')).status).toBe(404);
    await req(`${base}/acquire`, 'POST', {}, a);
    expect((await req(base, 'DELETE', undefined, a)).status).toBe(403);
    const res = await req(base, 'DELETE');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'merge-deploy', holder: null });
  });
});
