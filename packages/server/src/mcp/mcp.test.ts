import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AWM_PROTOCOL_VERSION,
  RegisterAgentResultSchema,
  type RegisterAgentResult,
  type ServerEvent,
  type Subtask,
  type TaskDetail,
} from '@awm/shared';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices } from '../services/index.js';
import { createMcpHandler, type McpHandler } from './index.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let httpServer: ServerType;
let client: Client;
let url: URL;
const events: ServerEvent[] = [];

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  bus.subscribe((e) => events.push(e));
  handler = createMcpHandler(createServices(opened.db, bus));

  const app = new Hono();
  app.all('/mcp', (c) => handler.handle(c.req.raw));
  const port = await new Promise<number>((resolve) => {
    httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => resolve(info.port));
  });
  url = new URL(`http://127.0.0.1:${port}/mcp`);

  client = new Client({ name: 'awm-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url));
});

afterAll(async () => {
  await client?.close();
  await handler?.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  sqlite?.close();
});

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
  const text = res.content[0];
  expect(text?.type).toBe('text');
  // text content mirrors structuredContent
  expect(JSON.parse((text as { text: string }).text)).toEqual(res.structuredContent);
  return res.structuredContent as T;
}

describe('MCP over Streamable HTTP (stateless)', () => {
  it('exposes the server instructions and 10 tools', async () => {
    expect(client.getServerVersion()?.name).toBe('awm');
    expect(client.getInstructions()).toContain('register_agent');
    expect(client.getInstructions()).toContain('agent name unique to this session');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'add_note',
        'add_subtasks',
        'create_task',
        'get_task',
        'list_projects',
        'list_tasks',
        'register_agent',
        'sync_subtasks',
        'update_subtask',
        'update_task',
      ].sort(),
    );
    const update = tools.find((t) => t.name === 'update_task');
    expect(Object.keys(update?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['taskId', 'agentId', 'status', 'notes']),
    );
  });

  it('runs the full agent protocol', async () => {
    const reg = await call<{ agentId: string; projectId: string; projectName: string; openTasks: unknown[] }>(
      'register_agent',
      { name: 'claude-code', project: 'demo', rootPath: '/tmp/demo' },
    );
    expect(reg.projectName).toBe('demo');
    expect(reg.openTasks).toEqual([]);
    const { agentId, projectId } = reg;

    const created = await call<TaskDetail>('create_task', {
      projectId,
      agentId,
      title: 'Implement MCP',
      subtasks: ['server', 'tools', 'tests'],
    });
    expect(created.assignedAgentId).toBe(agentId);
    expect(created.status).toBe('todo');
    expect(created.subtasks.map((s) => s.title)).toEqual(['server', 'tools', 'tests']);

    events.length = 0;
    const first = created.subtasks[0]!;
    const sub = await call<Subtask>('update_subtask', { subtaskId: first.id, agentId, status: 'in_progress' });
    expect(sub.status).toBe('in_progress');

    const detail = await call<TaskDetail>('get_task', { taskId: created.id, agentId });
    expect(detail.status).toBe('in_progress');
    expect(detail.activity.length).toBeLessThanOrEqual(20);
    expect(detail.activity[0]?.agentName).toBe('claude-code');

    const noted = await call<TaskDetail>('add_note', { taskId: created.id, agentId, text: 'Chose stateless mode.' });
    expect(noted.notes).toMatch(/\] Chose stateless mode\.$/);

    const added = await call<{ subtasks: Subtask[] }>('add_subtasks', { taskId: created.id, agentId, titles: ['docs'] });
    expect(added.subtasks).toHaveLength(1);

    const synced = await call<TaskDetail>('sync_subtasks', {
      taskId: created.id,
      agentId,
      items: [
        { title: 'server', status: 'done' },
        { title: 'review', status: 'todo' },
      ],
    });
    expect(synced.subtasks.map((s) => [s.title, s.status])).toEqual([
      ['server', 'done'],
      ['tools', 'todo'],
      ['tests', 'todo'],
      ['docs', 'todo'],
      ['review', 'todo'],
    ]);
    expect(synced.activity[0]?.agentName).toBe('claude-code');

    const { tasks } = await call<{ tasks: unknown[] }>('list_tasks', { projectId, status: 'in_progress', agentId });
    expect(tasks).toHaveLength(1);

    const done = await call<TaskDetail>('update_task', {
      taskId: created.id,
      agentId,
      status: 'done',
      notes: 'Done: server, tools. Remaining: docs.',
    });
    expect(done.status).toBe('done');
    expect(done.notes).toBe('Done: server, tools. Remaining: docs.');

    expect(events).toContainEqual({ type: 'task.changed', projectId, taskId: created.id });

    const { projects } = await call<{ projects: { name: string; taskCounts: { done: number } }[] }>('list_projects');
    expect(projects).toEqual([expect.objectContaining({ name: 'demo', taskCounts: expect.objectContaining({ done: 1 }) })]);
  });

  it('returns isError for unknown ids and invalid input', async () => {
    const missing = (await client.callTool({ name: 'get_task', arguments: { taskId: 'nope' } })) as CallToolResult;
    expect(missing.isError).toBe(true);
    expect(missing.content[0]).toMatchObject({ type: 'text', text: 'Task not found: nope' });

    const missingUpdate = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: 'nope', status: 'done' },
    })) as CallToolResult;
    expect(missingUpdate.isError).toBe(true);

    const invalid = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: 'x', status: 'finished' },
    })) as CallToolResult;
    expect(invalid.isError).toBe(true);
  });

  it('instructions mention protocol v1 and protocolVersion', () => {
    const text = client.getInstructions() ?? '';
    expect(text.startsWith(`AWM agent protocol v${AWM_PROTOCOL_VERSION}.`)).toBe(true);
    expect(text).toContain(`protocolVersion = ${AWM_PROTOCOL_VERSION}`);
    expect(text).toContain('protocolNotice');
  });

  it('register_agent result has protocolVersion and no protocolNotice when current', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', {
      name: 'v-current',
      project: 'proto',
      protocolVersion: AWM_PROTOCOL_VERSION,
    });
    expect(reg.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
    expect(reg).not.toHaveProperty('protocolNotice');
    expect(RegisterAgentResultSchema.parse(reg)).toEqual(reg);
  });

  it('register_agent without protocolVersion returns protocolNotice mentioning awm init', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'v-legacy', project: 'proto' });
    expect(reg.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
    expect(reg.protocolNotice).toContain('unversioned (protocol 0)');
    expect(reg.protocolNotice).toContain('awm init');
  });

  it('register_agent with newer protocolVersion returns rebuild notice', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', {
      name: 'v-newer',
      project: 'proto',
      protocolVersion: AWM_PROTOCOL_VERSION + 1,
    });
    expect(reg.protocolNotice).toContain(`protocol ${AWM_PROTOCOL_VERSION + 1}`);
    expect(reg.protocolNotice).toContain('rebuild and restart AWM');
  });

  it('register_agent rejects non-integer protocolVersion with isError', async () => {
    for (const protocolVersion of [1.5, -1, 'one']) {
      const res = (await client.callTool({
        name: 'register_agent',
        arguments: { name: 'v-bad', project: 'proto', protocolVersion },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
    }
  });

  it('answers GET with 405 (no standalone SSE stream in stateless mode)', async () => {
    const res = await fetch(url, { headers: { accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
