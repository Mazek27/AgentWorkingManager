import type { AddressInfo } from 'node:net';
import type { RegisterAgentResult, TaskDetail } from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { createMcpHandler, type McpHandler } from './index.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let httpServer: ServerType;
let client: Client;

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  handler = createMcpHandler(createServices(opened.db, new EventBus()));
  const app = new Hono();
  app.all('/mcp', (c) => handler.handle(c.req.raw));
  const port = await new Promise<number>((resolve) => {
    httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => resolve(info.port));
  });
  client = new Client({ name: 'awm-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
});

afterAll(async () => {
  await client?.close();
  await handler?.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  sqlite?.close();
});

const raw = async (name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as CallToolResult;
async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = await raw(name, args);
  if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
  return res.structuredContent as T;
}

describe('MCP task keys', () => {
  it('every taskId input takes a task key; results keep the nanoid and carry the key', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'k',
      project: 'AgentWorkingManager',
    });
    const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'First' });
    expect(a).toMatchObject({ key: 'AWM-1', number: 1 });
    const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Second', blockedBy: ['awm-1'] });
    expect(b).toMatchObject({ key: 'AWM-2', blockedBy: [a.id] });
    expect(await call<TaskDetail>('get_task', { taskId: 'awm-2', agentId })).toMatchObject({ id: b.id, key: 'AWM-2' });
    await call('add_note', { taskId: 'AWM-1', agentId, text: 'by key' });
    const updated = await call<{ ok: true; task: TaskDetail }>('update_task', {
      taskId: 'AWM-1',
      agentId,
      title: 'Renamed',
    });
    expect(updated.task).toMatchObject({ id: a.id, title: 'Renamed' });
    const listed = await call<{ tasks: { id: string; key: string }[] }>('list_tasks', { projectId, agentId });
    expect(listed.tasks.map((t) => t.key)).toEqual(['AWM-1', 'AWM-2']);
    const missing = await raw('get_task', { taskId: 'AWM-9', agentId });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain('AWM-9');
    const { tools } = await client.listTools();
    const getTask = tools.find((t) => t.name === 'get_task')!;
    // biome-ignore lint/correctness/noUnsafeOptionalChaining: test; throws (fails) if the schema is missing
    expect((getTask.inputSchema.properties?.taskId as { description?: string }).description).toContain('AWM-12');
  });
});
