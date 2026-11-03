import type { ServerEvent, ToolCallsPostResult, ToolCallsResult } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, registerAgentResult, type Services } from '../services/index.js';

let app: Hono;
let services: Services;
let events: ServerEvent[];
let close: () => void;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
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

const call = (i: number, extra: Record<string, unknown> = {}) => ({
  tool: 'Read',
  summary: `Read file${i}.ts`,
  ms: 10 + i,
  status: 'ok',
  at: new Date(Date.UTC(2026, 10, 3, 12, 0, i % 60)).toISOString(),
  ...extra,
});

const setup = (toolTrace = true) => {
  const { agent } = services.agents.register({ name: 'alice', project: 'demo' });
  if (toolTrace) services.projects.update(agent.projectId, { toolTrace: true });
  return agent;
};

describe('tool-call trace', () => {
  it('is off by default: the project, the register result and batches', async () => {
    const agent = setup(false);
    expect(services.projects.mustGet(agent.projectId).toolTrace).toBe(false);
    const reg = registerAgentResult(services.agents.register({ name: 'alice', project: 'demo' }), 50);
    expect(reg.toolTrace).toBe(false);
    const res = await req(`/api/agents/${agent.id}/tool-calls`, 'POST', { calls: [call(1)] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ToolCallsPostResult;
    expect(body).toMatchObject({ enabled: false, accepted: 0, calls: [] });
    expect(events.some((e) => e.type === 'agent.tool_calls')).toBe(false);
  });

  it('PATCH /api/projects/:id {toolTrace} turns it on and register_agent reports it', async () => {
    const agent = setup(false);
    const res = await req(`/api/projects/${agent.projectId}`, 'PATCH', { toolTrace: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { toolTrace: boolean }).toolTrace).toBe(true);
    const reg = registerAgentResult(services.agents.register({ name: 'alice', project: 'demo' }), 50);
    expect(reg.toolTrace).toBe(true);
  });

  it('keeps the last 50 calls newest first, strips unknown fields, cuts the summary and emits agent.tool_calls', async () => {
    const agent = setup();
    const first = Array.from({ length: 40 }, (_, i) => call(i, { args: { secret: 'x' }, result: 'y' }));
    let res = await req(`/api/agents/${agent.id}/tool-calls`, 'POST', { calls: first });
    expect(res.status).toBe(200);
    res = await req(`/api/agents/${agent.id}/tool-calls`, 'POST', {
      calls: Array.from({ length: 20 }, (_, i) => call(40 + i, { summary: 'x'.repeat(300) })),
    });
    const posted = (await res.json()) as ToolCallsPostResult;
    expect(posted.accepted).toBe(20);
    const got = (await (await req(`/api/agents/${agent.id}/tool-calls`, 'GET')).json()) as ToolCallsResult;
    expect(got.enabled).toBe(true);
    expect(got.calls).toHaveLength(50);
    expect(got.calls[0]?.summary).toHaveLength(120);
    expect(got.calls[49]?.summary).toBe('Read file10.ts');
    for (const c of got.calls) expect(Object.keys(c).sort()).toEqual(['at', 'id', 'ms', 'status', 'summary', 'tool']);
    expect(JSON.stringify(got)).not.toContain('secret');
    expect(events.filter((e) => e.type === 'agent.tool_calls')).toEqual([
      { type: 'agent.tool_calls', projectId: agent.projectId, agentId: agent.id },
      { type: 'agent.tool_calls', projectId: agent.projectId, agentId: agent.id },
    ]);
  });

  it('rejects an invalid batch (400) and an unknown agent (404)', async () => {
    const agent = setup();
    expect((await req(`/api/agents/${agent.id}/tool-calls`, 'POST', { calls: [] })).status).toBe(400);
    expect(
      (await req(`/api/agents/${agent.id}/tool-calls`, 'POST', { calls: [call(1, { status: 'running' })] })).status,
    ).toBe(400);
    expect((await req('/api/agents/nope/tool-calls', 'POST', { calls: [call(1)] })).status).toBe(404);
    expect((await req('/api/agents/nope/tool-calls', 'GET')).status).toBe(404);
  });

  it('drops the buffer when the trace is switched off', async () => {
    const agent = setup();
    await req(`/api/agents/${agent.id}/tool-calls`, 'POST', { calls: [call(1)] });
    expect(services.toolCalls.size).toBe(1);
    services.projects.update(agent.projectId, { toolTrace: false });
    const got = services.toolCalls.list(agent.id);
    expect(got).toEqual({ agentId: agent.id, enabled: false, calls: [] });
    expect(services.toolCalls.size).toBe(0);
  });
});
