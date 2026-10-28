import type { AddressInfo } from 'node:net';
import type { OverlapWarning } from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler, type McpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

// AWM-578: `warnings` (file overlaps with other open tasks) over REST and MCP.
let services: Services;
let app: Hono;
let handler: McpHandler;
let close: () => void;
let httpServer: ServerType | undefined;
let client: Client | undefined;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  handler = createMcpHandler(services);
  app = createApp({ services, bus, mcp: handler, port: 4000, staticDir: '/nonexistent-awm-static-dir' });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  close = () => sqlite.close();
});

afterEach(async () => {
  await client?.close();
  await handler.close();
  if (httpServer) await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
  client = undefined;
  httpServer = undefined;
  close();
});

const setup = () => {
  const a = services.agents.register({ name: 'alice', project: 'demo' });
  const b = services.agents.register({ name: 'bob', project: 'demo' });
  const projectId = a.project.id;
  const t1 = services.tasks.create({ projectId, title: 'first' });
  const t2 = services.tasks.create({ projectId, title: 'second' });
  services.tasks.claim(t1.id, a.agent.id);
  services.tasks.addLinks(t1.id, { files: ['x.ts'] }, { agentId: a.agent.id });
  return { a: a.agent.id, b: b.agent.id, t1, t2 };
};

const hdr = (agentId: string) => ({ 'content-type': 'application/json', 'x-awm-agent-id': agentId });

describe('overlap warnings over REST', () => {
  it('POST links returns warnings only when a file overlaps', async () => {
    const { b, t1, t2 } = setup();
    services.tasks.claim(t2.id, b);
    const clean = await app.request(`/api/tasks/${t2.id}/links`, {
      method: 'POST',
      headers: hdr(b),
      body: JSON.stringify({ files: ['y.ts'] }),
    });
    expect(((await clean.json()) as { warnings?: unknown }).warnings).toBeUndefined();
    const res = await app.request(`/api/tasks/${t2.id}/links`, {
      method: 'POST',
      headers: hdr(b),
      body: JSON.stringify({ files: ['x.ts'] }),
    });
    const body = (await res.json()) as { id: string; warnings?: OverlapWarning[] };
    expect(body.id).toBe(t2.id);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings?.[0]).toMatchObject({ kind: 'file_overlap', otherTaskId: t1.id, files: ['x.ts'] });
  });

  it('POST claim returns warnings for the claimed task files; GET task shows current overlaps', async () => {
    const { b, t1, t2 } = setup();
    services.tasks.addLinks(t2.id, { files: ['x.ts'] }, { agentId: b });
    const claim = await app.request(`/api/tasks/${t2.id}/claim`, { method: 'POST', headers: hdr(b) });
    const claimed = (await claim.json()) as { status: string; warnings?: OverlapWarning[] };
    expect(claimed.status).toBe('in_progress');
    expect(claimed.warnings?.map((w) => w.otherTaskId)).toEqual([t1.id]);

    const got = await app.request(`/api/tasks/${t2.id}`);
    const detail = (await got.json()) as { warnings?: OverlapWarning[] };
    expect(detail.warnings?.[0]).toMatchObject({ otherTaskId: t1.id, files: ['x.ts'] });
    const plain = await app.request(`/api/tasks/${t1.id}`);
    expect(((await plain.json()) as { warnings?: unknown[] }).warnings).toHaveLength(1);
  });

  it('GET task without overlaps has no warnings field', async () => {
    const a = services.agents.register({ name: 'solo', project: 'p' });
    const t = services.tasks.create({ projectId: a.project.id, title: 'only' });
    const res = await app.request(`/api/tasks/${t.id}`);
    expect(((await res.json()) as { warnings?: unknown }).warnings).toBeUndefined();
  });
});

describe('overlap warnings over MCP', () => {
  async function connect() {
    const mcpApp = new Hono();
    mcpApp.all('/mcp', (c) => handler.handle(c.req.raw));
    const port = await new Promise<number>((resolve) => {
      httpServer = serve({ fetch: mcpApp.fetch, port: 0, hostname: '127.0.0.1' }, (i: AddressInfo) => resolve(i.port));
    });
    client = new Client({ name: 'awm-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  }
  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const res = (await client?.callTool({ name, arguments: args })) as CallToolResult;
    if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
    return res.structuredContent as T;
  };

  it('add_links, claim_task and get_task return warnings (and omit them without overlaps)', async () => {
    const { b, t1, t2 } = setup();
    const solo = services.agents.register({ name: 'solo', project: 'other' });
    const soloTask = services.tasks.create({ projectId: solo.project.id, title: 'only' });
    await connect();
    const clean = await call<{ warnings?: unknown }>('add_links', { taskId: t2.id, agentId: b, files: ['y.ts'] });
    expect(clean.warnings).toBeUndefined();
    const links = await call<{ ok: boolean; warnings?: OverlapWarning[] }>('add_links', {
      taskId: t2.id,
      agentId: b,
      files: ['x.ts'],
    });
    expect(links.ok).toBe(true);
    expect(links.warnings?.[0]).toMatchObject({ kind: 'file_overlap', otherTaskId: t1.id, files: ['x.ts'] });

    const claimed = await call<{ status: string; warnings?: OverlapWarning[] }>('claim_task', {
      taskId: t2.id,
      agentId: b,
    });
    expect(claimed.status).toBe('in_progress');
    expect(claimed.warnings?.[0]).toMatchObject({ otherTaskId: t1.id });

    const brief = await call<{ warnings?: OverlapWarning[] }>('get_task', { taskId: t2.id });
    expect(brief.warnings?.[0]?.message).toContain('also linked by');
    const full = await call<{ warnings?: OverlapWarning[] }>('get_task', { taskId: t2.id, view: 'full' });
    expect(full.warnings).toHaveLength(1);
    const none = await call<{ warnings?: unknown }>('get_task', { taskId: soloTask.id });
    expect(none.warnings).toBeUndefined();
  });
});
