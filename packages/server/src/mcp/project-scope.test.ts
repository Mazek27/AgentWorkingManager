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
const errorText = (res: CallToolResult) => (res.content[0] as { text: string }).text;

const MISMATCH =
  'Agent belongs to another project: the task is in project "LinuxServer"; call register_agent with project "LinuxServer" and pass that agentId';

describe('MCP project scoping of agent writes (CONTRACT "Project scoping of agent writes")', () => {
  it('rejects every task write by an agent of another project with the claim_task error; reads stay open', async () => {
    const owner = await call<RegisterAgentResult>('register_agent', { name: 'ls-agent', project: 'LinuxServer' });
    const stranger = await call<RegisterAgentResult>('register_agent', { name: 'vm-agent', project: 'VideoMaker' });
    const task = await call<TaskDetail>('create_task', {
      projectId: owner.projectId,
      agentId: owner.agentId,
      title: 'LS-7',
      subtasks: [{ title: 'Step' }],
      criteria: ['Works'],
    });
    const subtaskId = task.subtasks[0]!.id;
    const agentId = stranger.agentId;

    const writes: Array<[string, Record<string, unknown>]> = [
      ['claim_task', { taskId: task.id, agentId }],
      ['update_subtask', { subtaskId, agentId, status: 'in_progress' }],
      ['update_task', { taskId: task.id, agentId, status: 'done', summary: { changed: 'x' } }],
      ['add_note', { taskId: task.id, agentId, text: 'cross-project' }],
      ['ask_human', { taskId: task.id, agentId, question: 'Which?' }],
      ['add_links', { taskId: task.id, agentId, files: ['a.ts'] }],
    ];
    for (const [name, args] of writes) {
      const res = await raw(name, args);
      expect(res.isError, name).toBe(true);
      expect(errorText(res), name).toContain(MISMATCH);
    }
    // Task keys resolve to the same check.
    const byKey = await raw('add_note', { taskId: task.key ?? task.id, agentId, text: 'by key' });
    expect(byKey.isError).toBe(true);

    // Nothing was written.
    const after = await call<TaskDetail>('get_task', { taskId: task.id, agentId, view: 'full' });
    expect(after.status).toBe('todo');
    expect(after.subtasks[0]!.status).toBe('todo');
    expect(after.questions ?? []).toHaveLength(0);
    expect(after.noteEntries ?? []).toHaveLength(0);

    // The task's own agent still writes.
    await call('claim_task', { taskId: task.id, agentId: owner.agentId });
    await call('add_note', { taskId: task.id, agentId: owner.agentId, text: 'own project' });
  });
});
