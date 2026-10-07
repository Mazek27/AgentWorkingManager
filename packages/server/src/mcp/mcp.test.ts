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
import { createServices, type Services } from '../services/index.js';
import { createMcpHandler, type McpHandler } from './index.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let services: Services;
let httpServer: ServerType;
let client: Client;
let url: URL;
const events: ServerEvent[] = [];

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  bus.subscribe((e) => events.push(e));
  services = createServices(opened.db, bus);
  handler = createMcpHandler(services);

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
  it('exposes the server instructions and 12 tools', async () => {
    expect(client.getServerVersion()?.name).toBe('awm');
    expect(client.getInstructions()).toContain('register_agent');
    expect(client.getInstructions()).toContain('agent name unique to this session');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'add_note',
        'add_subtasks',
        'claim_task',
        'create_task',
        'get_task',
        'list_projects',
        'list_tasks',
        'register_agent',
        'release_task',
        'sync_subtasks',
        'update_subtask',
        'update_task',
      ].sort(),
    );
    const update = tools.find((t) => t.name === 'update_task');
    expect(Object.keys(update?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['taskId', 'agentId', 'status', 'notes', 'blockedBy']),
    );
  });

  it('runs the full agent protocol', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'claude-code', project: 'demo', rootPath: '/tmp/demo' });
    expect(reg.projectName).toBe('demo');
    expect(reg.claimableTasks).toEqual([]);
    expect(reg.otherOpenCount).toBe(0);
    const { agentId, projectId } = reg;

    // a task created from the UI shows up as claimable and is taken with claim_task
    const ui = await call<TaskDetail>('create_task', { projectId, title: 'From the UI' });
    const again = await call<RegisterAgentResult>('register_agent', { name: 'claude-code', project: 'demo' });
    expect(again.claimableTasks.map((t) => t.id)).toEqual([ui.id]);
    const claimed = await call<TaskDetail>('claim_task', { taskId: ui.id, agentId });
    expect(claimed).toMatchObject({ assignedAgentId: agentId, status: 'in_progress' });
    expect(claimed.activity.map((a) => a.type)).toContain('task.claimed');
    await call('update_task', { taskId: ui.id, agentId, status: 'done' });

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
    expect(projects).toEqual([expect.objectContaining({ name: 'demo', taskCounts: expect.objectContaining({ done: 2 }) })]);
  });

  it('claim_task conflict between two agents returns isError naming the holder', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'agent-a', project: 'claims' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'agent-b', project: 'claims' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Contested' });
    await call<TaskDetail>('claim_task', { taskId: t.id, agentId: a.agentId });
    const res = (await client.callTool({ name: 'claim_task', arguments: { taskId: t.id, agentId: b.agentId } })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^Task is held by agent-a \(last seen /) });

    const viaUpdate = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: t.id, agentId: b.agentId, assignedAgentId: b.agentId },
    })) as CallToolResult;
    expect(viaUpdate.isError).toBe(true);
    expect(viaUpdate.content[0]).toMatchObject({ text: 'Task is held by agent-a; use claim_task' });

    const regB = await call<RegisterAgentResult>('register_agent', { name: 'agent-b', project: 'claims' });
    expect(regB.claimableTasks.map((x) => x.id)).not.toContain(t.id);
    expect(regB.otherOpenCount).toBe(1);

    const noAgent = (await client.callTool({ name: 'claim_task', arguments: { taskId: t.id } })) as CallToolResult;
    expect(noAgent.isError).toBe(true);
  });

  it('register_agent returns orphaned tasks of a stale agent and a tool call with agentId resumes it', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'agent-gone', project: 'stale' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Abandoned', agentId: a.agentId });
    await call<TaskDetail>('claim_task', { taskId: t.id, agentId: a.agentId });
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 20 * 60_000).toISOString(), a.agentId);
    expect(services.agents.sweepStale().agentIds).toEqual([a.agentId]);

    const b = await call<RegisterAgentResult>('register_agent', { name: 'agent-next', project: 'stale' });
    const orphan = b.claimableTasks.find((x) => x.id === t.id);
    expect(orphan).toMatchObject({ orphaned: true, assignedAgentId: a.agentId });
    expect(orphan?.assignedAgent?.staleAt).toEqual(expect.any(String));

    // Any call that passes agentId is a heartbeat: the agent is back and the task is no longer orphaned.
    const back = await call<TaskDetail>('get_task', { taskId: t.id, agentId: a.agentId });
    expect(back.activity.map((x) => x.type)).toContain('task.orphaned');
    const { tasks } = await call<{ tasks: TaskDetail[] }>('list_tasks', { projectId: a.projectId });
    expect(tasks.find((x) => x.id === t.id)).toMatchObject({ orphaned: false, assignedAgent: { staleAt: null } });
  });

  it('release_task returns {taskId, status} and the task becomes claimable again', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'agent-r', project: 'releases' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'agent-s', project: 'releases' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Handoff', agentId: a.agentId });
    await call<TaskDetail>('claim_task', { taskId: t.id, agentId: a.agentId });
    const released = await call<{ taskId: string; status: string }>('release_task', {
      taskId: t.id,
      agentId: a.agentId,
      note: 'Left off after step 1.',
    });
    expect(released).toEqual({ taskId: t.id, status: 'todo' });
    const regB = await call<RegisterAgentResult>('register_agent', { name: 'agent-s', project: 'releases' });
    expect(regB.claimableTasks.map((x) => x.id)).toContain(t.id);
    const claimed = await call<TaskDetail>('claim_task', { taskId: t.id, agentId: b.agentId });
    expect(claimed.assignedAgentId).toBe(b.agentId);
    expect(claimed.notes).toMatch(/Left off after step 1\.$/);

    const notMine = (await client.callTool({ name: 'release_task', arguments: { taskId: t.id, agentId: a.agentId } })) as CallToolResult;
    expect(notMine.isError).toBe(true);
    expect(notMine.content[0]).toMatchObject({ text: 'Task is not assigned to you' });
  });

  it('blockedBy round-trip via create_task / update_task; register_agent and list_tasks expose isReady', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'dep-agent', project: 'deps' });
    const { agentId, projectId } = reg;
    const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Schema' });
    const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'API', blockedBy: [a.id] });
    expect(b).toMatchObject({ blockedBy: [a.id], isReady: false });
    expect(b.blockedByTasks).toEqual([{ id: a.id, title: 'Schema', status: 'todo' }]);
    const c = await call<TaskDetail>('create_task', { projectId, agentId, title: 'UI' });
    const updated = await call<TaskDetail>('update_task', { taskId: c.id, agentId, blockedBy: [b.id] });
    expect(updated.blockedBy).toEqual([b.id]);
    expect((await call<TaskDetail>('get_task', { taskId: a.id })).blocks.map((t) => t.id)).toEqual([b.id]);

    const { tasks } = await call<{ tasks: Array<{ id: string; isReady: boolean; blockedBy: string[] }> }>('list_tasks', {
      projectId,
    });
    expect(tasks.map((t) => [t.id, t.isReady])).toEqual([
      [a.id, true],
      [b.id, false],
      [c.id, false],
    ]);
    const again = await call<RegisterAgentResult>('register_agent', { name: 'dep-agent', project: 'deps' });
    expect(again.claimableTasks.map((t) => t.id)).toEqual([a.id]);
    expect(again.otherOpenCount).toBe(2);
    expect(RegisterAgentResultSchema.parse(again)).toEqual(again);
  });

  it('cycle and not-ready in_progress return isError', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'cyc', project: 'cycles' });
    const a = await call<TaskDetail>('create_task', { projectId, title: 'A' });
    const b = await call<TaskDetail>('create_task', { projectId, title: 'B', blockedBy: [a.id] });
    const cycle = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: a.id, agentId, blockedBy: [b.id] },
    })) as CallToolResult;
    expect(cycle.isError).toBe(true);
    expect(cycle.content[0]).toMatchObject({ text: `Dependency cycle: #${a.id} -> #${b.id} -> #${a.id}` });

    for (const [name, args] of [
      ['update_task', { taskId: b.id, agentId, status: 'in_progress' }],
      ['claim_task', { taskId: b.id, agentId }],
      ['create_task', { projectId, agentId, title: 'C', status: 'in_progress', blockedBy: [a.id] }],
    ] as const) {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      expect(res.content[0], name).toMatchObject({ text: expect.stringContaining('is waiting on: #' + a.id + " 'A' (todo)") });
    }
    const unknown = (await client.callTool({
      name: 'create_task',
      arguments: { projectId, title: 'D', blockedBy: ['nope'] },
    })) as CallToolResult;
    expect(unknown.content[0]).toMatchObject({ text: 'Task not found: nope' });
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

  it('instructions explain the heartbeat and orphaned takeover', () => {
    const text = client.getInstructions() ?? '';
    expect(text).toContain('it is your heartbeat');
    expect(text).toContain('orphaned: true');
  });

  it('instructions mention the protocol version, protocolVersion, claim_task and release_task', () => {
    const text = client.getInstructions() ?? '';
    expect(text.startsWith(`AWM agent protocol v${AWM_PROTOCOL_VERSION}.`)).toBe(true);
    expect(text).toContain(`protocolVersion = ${AWM_PROTOCOL_VERSION}`);
    expect(text).toContain('protocolNotice');
    expect(text).toContain('claim_task');
    expect(text).toContain('claimableTasks');
    expect(text).toContain('release_task');
    expect(text).toContain('isReady: true');
    expect(text).toContain('blockedBy');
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
