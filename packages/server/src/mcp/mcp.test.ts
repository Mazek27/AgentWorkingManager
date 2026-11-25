import type { AddressInfo } from 'node:net';
import {
  type AttachDocumentResult,
  AWM_PROTOCOL_VERSION,
  type CreateTasksResult,
  CreateTasksResultSchema,
  DOCUMENT_GET_MAX_CHARS,
  DOCUMENT_MCP_MAX_CHARS,
  type DocumentMeta,
  type RegisterAgentResult,
  RegisterAgentResultSchema,
  type ReviewReport,
  ReviewReportSchema,
  type ServerEvent,
  SetReviewSettingsInput,
  type Subtask,
  type TaskDetail,
  type TaskDocument,
} from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import type { GitHubClient } from '../github/client.js';
import { createRateLimitPause } from '../github/rate-limit.js';
import { createBranchCheckService } from '../services/branch-check.js';
import { createServices, runAsUser, type Services } from '../services/index.js';
import { GUIDE_URI, MCP_GUIDE } from './guide.js';
import { createMcpHandler, type McpHandler } from './index.js';
import { MCP_TASK_NOTE_ENTRIES_LIMIT } from './results.js';
import { MARKDOWN_TEXT, REVIEW_HANDOFF_HINT } from './tools.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let services: Services;
let httpServer: ServerType;
let client: Client;
let url: URL;
const events: ServerEvent[] = [];
let bus: EventBus;

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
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

async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(res.content)}`);
  const text = res.content[0];
  expect(text?.type).toBe('text');
  // text content mirrors structuredContent
  expect(JSON.parse((text as { text: string }).text)).toEqual(res.structuredContent);
  return res.structuredContent as T;
}

/** update_task answers {ok, task, ...warnings}; flattens it to the brief task with the warnings next to it. */
async function updateTask<T>(args: Record<string, unknown>): Promise<T> {
  const { ok, task, ...rest } = await call<{ ok: true; task: Record<string, unknown> }>('update_task', args);
  expect(ok).toBe(true);
  return { ...task, ...rest } as T;
}

describe('MCP over Streamable HTTP (stateless)', () => {
  it('exposes the server instructions and 46 tools', async () => {
    expect(client.getServerVersion()?.name).toBe('awm');
    expect(client.getInstructions()).toContain('register_agent');
    expect(client.getInstructions()?.length).toBeLessThanOrEqual(3600);
    expect(MCP_GUIDE).toContain('attach it to the task as a document (attach_document');
    expect(client.getInstructions()).toContain('agent name unique to this session');
    expect(client.getInstructions()).toContain('ask_human');
    expect(client.getInstructions()).toContain('read_messages');
    expect(client.getInstructions()).toContain('post_message');
    expect(client.getInstructions()).toContain('summary {changed, files, remaining}');
    expect(client.getInstructions()).toContain('recentHandoffs');
    expect(client.getInstructions()).toContain('After each commit, call add_links');
    expect(client.getInstructions()).toContain('Read projectNotes');
    expect(MCP_GUIDE).toContain('set_project_notes mode "append"');
    expect(client.getInstructions()).toContain('Read projectNotes and decisions');
    expect(client.getInstructions()).toContain('propose_decision');
    expect(client.getInstructions()).toContain(GUIDE_URI);
    expect(MCP_GUIDE).toContain('propose it with propose_decision');
    expect(MCP_GUIDE).toContain('pass template: "<name>" to create_task');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'acquire_lease',
        'add_comment',
        'add_links',
        'add_note',
        'add_subtasks',
        'ask_human',
        'attach_document',
        'cancel_question',
        'claim_task',
        'create_task',
        'create_tasks',
        'delete_app_type',
        'delete_comment',
        'delete_label',
        'edit_comment',
        'delete_milestone',
        'delete_schedule',
        'define_field',
        'delete_template',
        'get_board_review',
        'get_document',
        'get_project_notes',
        'clone_task',
        'complete_sprint',
        'link_tasks',
        'unlink_tasks',
        'get_task',
        'list_app_types',
        'list_comments',
        'list_decisions',
        'list_fields',
        'list_documents',
        'list_labels',
        'list_projects',
        'list_milestones',
        'list_sprints',
        'list_reservations',
        'list_schedules',
        'propose_decision',
        'vote_decision',
        'list_tasks',
        'list_templates',
        'mark_messages_read',
        'post_message',
        'react',
        'read_messages',
        'recall',
        'register_agent',
        'release_lease',
        'renew_lease',
        'release_reservation',
        'release_task',
        'report_check',
        'reserve_number',
        'reserve_paths',
        'release_paths',
        'restore_task',
        'run_schedule',
        'set_field',
        'set_agent_description',
        'set_app_type',
        'set_label',
        'set_sprint',
        'set_milestone',
        'set_project_notes',
        'set_schedule',
        'set_template',
        'sync_subtasks',
        'update_subtask',
        'update_task',
        'wait_for_answer',
        'add_criteria',
        'update_criterion',
        'remove_criterion',
      ].sort(),
    );
    // Saved views are for humans (REST / UI only): no MCP tool.
    expect(tools.filter((t) => /(^|_)views?(_|$)/.test(t.name))).toEqual([]);
    const update = tools.find((t) => t.name === 'update_task');
    expect(Object.keys(update?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining([
        'taskId',
        'agentId',
        'status',
        'notes',
        'blockedBy',
        'summary',
        'files',
        'commits',
        'prs',
      ]),
    );
    const addLinks = tools.find((t) => t.name === 'add_links');
    expect(Object.keys(addLinks?.inputSchema.properties ?? {}).sort()).toEqual(
      ['agentId', 'commitMeta', 'commits', 'files', 'prs', 'subtaskId', 'taskId'].sort(),
    );
  });

  it('keeps the tools/list JSON lean (client limit) without the size-only schema parts', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(74);
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(55000);
    const text = JSON.stringify(tools);
    expect(text).not.toContain('$schema');
    expect(text).not.toContain('taskSupport');
    expect(text).not.toContain('"pattern":"^(?:(?:\\\\d\\\\d[2468][048]');
    expect(text).not.toContain('"minLength":1');
    expect(text).not.toContain('9007199254740991');
    const getTask = tools.find((t) => t.name === 'get_task');
    const view = (getTask?.inputSchema.properties as Record<string, { description?: string }> | undefined)?.view;
    expect(view?.description).toBeTruthy();
    // Validation is unchanged: empty ids and the date format stay server-side.
    const empty = await client.callTool({ name: 'get_task', arguments: { taskId: '' } });
    expect((empty as CallToolResult).isError).toBe(true);
    const update = await client.callTool({ name: 'update_task', arguments: { taskId: 'x', dueDate: '2026-02-30' } });
    expect((update as CallToolResult).isError).toBe(true);
  });

  it('asks for Markdown in every free-text field the UI renders (protocol 13)', async () => {
    expect(MCP_GUIDE).toContain('are Markdown (GFM)');
    const { tools } = await client.listTools();
    type Schema = { description?: string; properties?: Record<string, Schema>; items?: Schema };
    const prop = (tool: string, ...path: string[]) => {
      let s = tools.find((t) => t.name === tool)?.inputSchema as Schema | undefined;
      for (const key of path) s = key === '[]' ? s?.items : s?.properties?.[key];
      return s?.description ?? '';
    };
    const fields: [string, ...string[]][] = [
      ['create_task', 'description'],
      ['create_tasks', 'tasks', '[]', 'description'],
      ['update_task', 'description'],
      ['update_task', 'notes'],
      ['update_task', 'summary'],
      ['update_subtask', 'notes'],
      ['add_note', 'text'],
      ['attach_document', 'content'],
      ['release_task', 'note'],
    ];
    for (const [tool, ...path] of fields)
      expect(prop(tool, ...path), `${tool}.${path.join('.')}`).toContain(MARKDOWN_TEXT);
    expect(prop('create_task', 'title')).not.toContain('Markdown');
  });

  it('register_agent accepts repoUrl and resolves the project by it', async () => {
    const first = await call<RegisterAgentResult>('register_agent', {
      name: 'a1',
      project: 'demo',
      repoUrl: 'https://github.com/o/r',
    });
    const second = await call<RegisterAgentResult>('register_agent', {
      name: 'a2',
      project: 'renamed-dir',
      repoUrl: 'git@github.com:o/r.git',
    });
    expect(second.projectId).toBe(first.projectId);
  });

  it('runs the full agent protocol', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', {
      name: 'claude-code',
      project: 'demo',
      rootPath: '/tmp/demo',
    });
    expect(reg.projectName).toBe('demo');
    expect(reg.claimableTasks).toEqual([]);
    expect(reg.otherOpenCount).toBe(0);
    const { agentId, projectId } = reg;

    // a task created from the UI shows up as claimable and is taken with claim_task
    const ui = await call<TaskDetail>('create_task', { projectId, title: 'From the UI' });
    const again = await call<RegisterAgentResult>('register_agent', { name: 'claude-code', project: 'demo' });
    expect(again.claimableTasks.map((t) => t.id)).toEqual([ui.id]);
    const claimed = await call<TaskDetail>('claim_task', { view: 'full', taskId: ui.id, agentId });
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

    const detail = await call<TaskDetail>('get_task', { view: 'full', taskId: created.id, agentId });
    expect(detail.status).toBe('in_progress');
    expect(detail.activity.length).toBeLessThanOrEqual(20);
    expect(detail.activity[0]?.agentName).toBe('claude-code');

    const noted = await call<{ ok: true; taskId: string; noteEntryId: string }>('add_note', {
      taskId: created.id,
      agentId,
      text: 'Chose stateless mode.',
    });
    expect(noted).toEqual({ ok: true, taskId: created.id, noteEntryId: expect.any(String) });
    const afterNote = await call<TaskDetail>('get_task', { view: 'full', taskId: created.id, agentId });
    expect(afterNote.notes).toBeNull();
    expect(afterNote.noteEntries.at(-1)).toMatchObject({
      id: noted.noteEntryId,
      body: 'Chose stateless mode.',
      agentName: 'claude-code',
    });

    const added = await call<{ subtasks: Subtask[] }>('add_subtasks', {
      taskId: created.id,
      agentId,
      titles: ['docs'],
    });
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

    const { tasks } = await call<{ tasks: unknown[] }>('list_tasks', {
      compact: false,
      projectId,
      status: 'in_progress',
      agentId,
    });
    expect(tasks).toHaveLength(1);

    const done = await updateTask<TaskDetail>({
      taskId: created.id,
      agentId,
      status: 'done',
      notes: 'Done: server, tools. Remaining: docs.',
    });
    expect(done.status).toBe('done');
    expect((await call<TaskDetail>('get_task', { view: 'full', taskId: created.id, agentId })).notes).toBe(
      'Done: server, tools. Remaining: docs.',
    );

    expect(events).toContainEqual({
      type: 'task.changed',
      projectId,
      taskId: created.id,
      status: 'done',
      from: 'in_progress',
    });

    const { projects } = await call<{ projects: { name: string; taskCounts: { done: number } }[] }>('list_projects');
    expect(projects).toEqual([
      expect.objectContaining({ name: 'demo', taskCounts: expect.objectContaining({ done: 2 }) }),
    ]);
  });

  it('update_task stores summary.retro and get_task returns it', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'retro',
      project: 'retro-proj',
    });
    const t = await call<TaskDetail>('create_task', { projectId, title: 'Retro', agentId });
    await updateTask({
      taskId: t.id,
      agentId,
      summary: { changed: 'c', remaining: '', retro: { friction: [' flaky test '], notes: 'n' } },
    });
    const brief = await call<TaskDetail>('get_task', { taskId: t.id, agentId });
    expect(brief.summary?.retro).toEqual({ friction: ['flaky test'], notes: 'n' });
    const full = await call<TaskDetail>('get_task', { taskId: t.id, agentId, detail: 'full' });
    expect(full.summary?.retro).toEqual({ friction: ['flaky test'], notes: 'n' });
  });

  it('update_task cuts a long handoff and attaches the full text as a document', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'overflow',
      project: 'overflow-proj',
    });
    const mk = async () => call<TaskDetail>('create_task', { projectId, title: 'Long handoff', agentId });
    const date = new Date().toISOString().slice(0, 10);
    const name = `handoff-${date}.md`;
    const docsOf = (id: string) => call<{ documents: DocumentMeta[] }>('list_documents', { taskId: id, agentId });

    // changed over 2000 chars
    const t1 = await mk();
    const changed = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${'x'.repeat(90)}`).join('\n\n');
    expect(changed.length).toBeGreaterThan(4500);
    const r1 = await updateTask<TaskDetail & { summaryOverflow?: { documentId: string; name: string } }>({
      taskId: t1.id,
      agentId,
      summary: { changed, files: ['a.ts'], remaining: 'short' },
    });
    expect(r1.summary?.changed.length).toBeLessThanOrEqual(2000);
    expect(r1.summary?.changed.endsWith(`(full text in document \`${name}\`)`)).toBe(true);
    expect(r1.summary?.remaining).toBe('short');
    expect(r1.summaryOverflow?.name).toBe(name);
    const docs1 = (await docsOf(t1.id)).documents;
    expect(docs1.map((d) => d.name)).toEqual([name]);
    expect(r1.summaryOverflow?.documentId).toBe(docs1[0]?.id);
    const full = await call<TaskDocument>('get_document', { documentId: docs1[0]?.id, agentId });
    expect(full.content).toContain(changed);
    expect(full.content).toContain('- `a.ts`');

    // remaining alone
    const t2 = await mk();
    const r2 = await updateTask<TaskDetail & { summaryOverflow?: { name: string } }>({
      taskId: t2.id,
      agentId,
      summary: { changed: 'ok', remaining: 'r'.repeat(5000) },
    });
    expect(r2.summary?.changed).toBe('ok');
    expect(r2.summary?.remaining.length).toBeLessThanOrEqual(2000);
    expect(r2.summaryOverflow?.name).toBe(name);
    expect((await docsOf(t2.id)).documents).toHaveLength(1);

    // short summary: no document
    const t3 = await mk();
    const r3 = await updateTask<TaskDetail & { summaryOverflow?: unknown }>({
      taskId: t3.id,
      agentId,
      summary: { changed: 'c'.repeat(2000), remaining: '' },
    });
    expect(r3.summaryOverflow).toBeUndefined();
    expect((await docsOf(t3.id)).documents).toHaveLength(0);

    // over the MCP cap is still rejected
    const bad = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: t3.id, agentId, summary: { changed: 'c'.repeat(20001) } },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);

    // a rejected update attaches nothing
    const t4 = await mk();
    const rej = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: t4.id, agentId, assignedAgentId: 'nope-not-an-agent', summary: { changed } },
    })) as CallToolResult;
    expect(rej.isError).toBe(true);
    expect((await docsOf(t4.id)).documents).toHaveLength(0);
  });

  it('sync_subtasks blocking 3 subtasks emits 3 hinted activity.added events', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'syncer',
      project: 'hints',
    });
    const t = await call<TaskDetail>('create_task', { projectId, title: 'Burst', subtasks: ['a', 'b', 'c'], agentId });
    const start = events.length;
    await call<TaskDetail>('sync_subtasks', {
      taskId: t.id,
      agentId,
      items: ['a', 'b', 'c'].map((title) => ({ title, status: 'blocked' })),
    });
    const hints = events
      .slice(start)
      .filter((e) => e.type === 'activity.added' && e.activity?.type === 'subtask.status_changed')
      .map((e) => [e.taskId, e.activity?.status, e.activity?.subtaskTitle, e.activity?.agentName]);
    expect(hints).toEqual([
      [t.id, 'blocked', 'a', 'syncer'],
      [t.id, 'blocked', 'b', 'syncer'],
      [t.id, 'blocked', 'c', 'syncer'],
    ]);
  });

  it('claim_task conflict between two agents returns isError naming the holder', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'agent-a', project: 'claims' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'agent-b', project: 'claims' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Contested' });
    await call<TaskDetail>('claim_task', { taskId: t.id, agentId: a.agentId });
    const res = (await client.callTool({
      name: 'claim_task',
      arguments: { taskId: t.id, agentId: b.agentId },
    })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringMatching(/^Task is held by agent-a \(last seen /),
    });

    const other = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Free one' });
    const held = (await client.callTool({
      name: 'claim_task',
      arguments: { taskId: t.id, agentId: b.agentId },
    })) as CallToolResult;
    expect(held.isError).toBe(true);
    const heldText = (held.content[0] as { text: string }).text;
    expect(heldText).toMatch(/^Task is held by agent-a \(last seen .*\)\. Ready instead: /);
    expect(heldText).toContain(`"Free one"`);
    expect(heldText).not.toContain(`"${t.title}"`);
    expect(held.structuredContent).toMatchObject({ nextReady: [{ id: other.id, title: 'Free one' }] });
    expect((held.structuredContent as { nextReady: unknown[] }).nextReady).toHaveLength(1);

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
    const back = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId: a.agentId });
    expect(back.activity.map((x) => x.type)).toContain('task.orphaned');
    const { tasks } = await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId: a.projectId });
    // List items carry the agent as {id, name}; staleness is in `orphaned`.
    expect(tasks.find((x) => x.id === t.id)).toMatchObject({
      orphaned: false,
      assignedAgent: { id: a.agentId, name: expect.any(String) },
    });
    expect(tasks.find((x) => x.id === t.id)?.assignedAgent).not.toHaveProperty('staleAt');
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
    expect(claimed.noteEntries.map((e) => e.body)).toEqual(['Left off after step 1.']);

    const notMine = (await client.callTool({
      name: 'release_task',
      arguments: { taskId: t.id, agentId: a.agentId },
    })) as CallToolResult;
    expect(notMine.isError).toBe(true);
    expect(notMine.content[0]).toMatchObject({ text: 'Task is not assigned to you' });
  });

  it('update_task / release_task with taskIds: one change on many tasks, per-task results, all or nothing', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'bulk-a', project: 'bulk-edits' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'bulk-b', project: 'bulk-edits' });
    const mk = (title: string) =>
      call<TaskDetail>('create_task', { projectId: a.projectId, title, agentId: a.agentId });
    const [t1, t2, t3] = [await mk('one'), await mk('two'), await mk('three')];
    const dep = await mk('dep');

    const upd = await call<{ ok: true; results: { taskId: string; key?: string; status: string }[] }>('update_task', {
      taskIds: [t1.id, t2.key ?? t2.id, t3.id, t1.id],
      blockedBy: [dep.id],
      priority: 'p1',
      agentId: a.agentId,
    });
    expect(upd.ok).toBe(true);
    expect(upd.results.map((r) => [r.taskId, r.status])).toEqual([
      [t1.id, 'todo'],
      [t2.id, 'todo'],
      [t3.id, 'todo'],
    ]);
    for (const t of [t1, t2, t3]) {
      expect(await call<TaskDetail>('get_task', { taskId: t.id })).toMatchObject({
        blockedBy: [dep.id],
        priority: 'p1',
      });
    }

    // all or nothing: an unknown id fails the call and leaves the others unchanged
    const bad = (await client.callTool({
      name: 'update_task',
      arguments: { taskIds: [t1.id, 'nope'], priority: 'p3', agentId: a.agentId },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain('nope');
    expect((await call<TaskDetail>('get_task', { taskId: t1.id })).priority).toBe('p1');
    const both = (await client.callTool({
      name: 'update_task',
      arguments: { taskId: t1.id, taskIds: [t2.id], priority: 'p3', agentId: a.agentId },
    })) as CallToolResult;
    expect(both.isError).toBe(true);

    await call('update_task', { taskIds: [t1.id, t2.id, t3.id], blockedBy: [], agentId: a.agentId });
    for (const t of [t1, t2, t3]) await call('claim_task', { taskId: t.id, agentId: a.agentId });
    const t4 = await call<TaskDetail>('create_task', { projectId: b.projectId, title: 'four', agentId: b.agentId });
    await call('claim_task', { taskId: t4.id, agentId: b.agentId });
    const notMine = (await client.callTool({
      name: 'release_task',
      arguments: { taskIds: [t1.id, t4.id], agentId: a.agentId },
    })) as CallToolResult;
    expect(notMine.isError).toBe(true);
    expect(JSON.stringify(notMine.content)).toContain(`${t4.id}: Task is not assigned to you`);
    expect((await call<TaskDetail>('get_task', { taskId: t1.id })).assignedAgentId).toBe(a.agentId);

    const rel = await call<{ ok: true; results: { taskId: string; status: string }[] }>('release_task', {
      taskIds: [t1.id, t2.id, t3.id],
      agentId: a.agentId,
      note: 'Replanning.',
    });
    expect(rel).toEqual({
      ok: true,
      results: [t1, t2, t3].map((t) => ({ taskId: t.id, status: 'todo' })),
    });
    for (const t of [t1, t2, t3]) {
      expect(await call<TaskDetail>('get_task', { taskId: t.id })).toMatchObject({
        assignedAgentId: null,
        status: 'todo',
      });
    }
  });

  it('blockedBy round-trip via create_task / update_task; register_agent and list_tasks expose isReady', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'dep-agent', project: 'deps' });
    const { agentId, projectId } = reg;
    const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Schema' });
    const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'API', blockedBy: [a.id] });
    expect(b).toMatchObject({ blockedBy: [a.id], isReady: false });
    expect(b.blockedByTasks).toEqual([{ id: a.id, key: expect.any(String), title: 'Schema', status: 'todo' }]);
    const c = await call<TaskDetail>('create_task', { projectId, agentId, title: 'UI' });
    const updated = await updateTask<TaskDetail>({ taskId: c.id, agentId, blockedBy: [b.id] });
    expect(updated.blockedBy).toEqual([b.id]);
    expect((await call<TaskDetail>('get_task', { taskId: a.id })).blocks.map((t) => t.id)).toEqual([b.id]);

    const { tasks } = await call<{ tasks: Array<{ id: string; isReady: boolean; blockedBy: string[] }> }>(
      'list_tasks',
      {
        projectId,
      },
    );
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

  it('list_tasks and claimableTasks carry hasNotes, not the notes text; get_task returns the notes', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'lean-agent',
      project: 'lean',
    });
    const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Noted' });
    await updateTask<TaskDetail>({ taskId: t.id, agentId, notes: 'x'.repeat(5000) });
    const { tasks } = await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', {
      compact: false,
      projectId,
      agentId,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: t.id, hasNotes: true });
    expect(tasks[0]).not.toHaveProperty('notes');
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'lean-agent', project: 'lean' });
    expect(reg.claimableTasks[0]).toMatchObject({ id: t.id, hasNotes: true });
    expect(reg.claimableTasks[0]).not.toHaveProperty('notes');
    expect((await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId })).notes).toBe('x'.repeat(5000));
  });

  it('get_task and list_tasks omit gateCheck while null; get_task carries it after a record', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'gate-agent',
      project: 'gate-lean',
    });
    const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Gated' });
    expect(await call<TaskDetail>('get_task', { taskId: t.id, agentId })).not.toHaveProperty('gateCheck');
    const sha = 'a'.repeat(40);
    services.gates.recordCheck(t.id, {
      step: 'push',
      sha,
      base: 'origin/main',
      dirty: false,
      mode: 'warn',
      results: [{ gate: 'size', status: 'pass', detail: 'ok' }],
    });
    expect((await call<TaskDetail>('get_task', { taskId: t.id, agentId })).gateCheck).toMatchObject({ ok: true, sha });
    const other = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Plain' });
    const { tasks } = await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', {
      compact: false,
      projectId,
      agentId,
    });
    expect(tasks.find((x) => x.id === other.id)).not.toHaveProperty('gateCheck');
  });

  it('list_tasks pages 25 at a time with total / truncated / nextCursor; compact items are one-liners', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'page-agent',
      project: 'list-paging',
    });
    await call('set_milestone', { projectId, name: 'M1' });
    const first = await call<TaskDetail>('create_task', {
      projectId,
      title: 'T00',
      description: 'long '.repeat(100),
      milestone: 'M1',
      subtasks: [{ title: 's1' }],
    });
    for (let i = 1; i < 30; i++) {
      await call('create_task', {
        projectId,
        title: `T${String(i).padStart(2, '0')}`,
        blockedBy: i === 1 ? [first.id] : [],
      });
    }
    type Page = {
      tasks: Array<Record<string, unknown>>;
      total: number;
      nextCursor: string | null;
      truncated: boolean;
      hint?: string;
    };
    const p1 = await call<Page>('list_tasks', { projectId, agentId });
    expect(p1.tasks).toHaveLength(25);
    expect(p1).toMatchObject({ total: 30, truncated: true });
    expect(p1.nextCursor).toEqual(expect.any(String));
    expect(p1.hint).toContain('5 more');
    expect(p1.tasks[0]).toEqual({
      id: first.id,
      key: first.key,
      title: 'T00',
      status: 'todo',
      priority: 'p2',
      isReady: true,
      subtasks: { done: 0, total: 1 },
      milestone: 'M1',
    });
    expect(p1.tasks[1]).toMatchObject({ title: 'T01', isReady: false, blockedBy: [first.key] });
    const p2 = await call<Page>('list_tasks', { projectId, agentId, cursor: p1.nextCursor });
    expect(p2.tasks.map((t) => t.title)).toEqual(['T25', 'T26', 'T27', 'T28', 'T29']);
    expect(p2).toMatchObject({ total: 30, truncated: false, nextCursor: null });
    expect(p2).not.toHaveProperty('hint');
    const small = await call<Page>('list_tasks', { projectId, limit: 2, compact: false });
    expect(small.tasks).toHaveLength(2);
    expect(small.tasks[0]).toMatchObject({ hasNotes: false, descriptionTruncated: true, assignedAgent: null });
    expect(small).toMatchObject({ total: 30, truncated: true });
    expect((await call<Page>('list_tasks', { projectId, limit: 200 })).tasks).toHaveLength(30);
  });

  it('list_tasks hides done tasks by default and returns lean items (short description, {id, name} agent)', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'list-agent',
      project: 'lean-list',
    });
    const long = await call<TaskDetail>('create_task', {
      projectId,
      agentId,
      title: 'Long',
      description: 'd'.repeat(400),
    });
    const done = await call<TaskDetail>('create_task', { projectId, title: 'Finished', description: 'short' });
    await updateTask<TaskDetail>({ taskId: done.id, agentId, status: 'done' });
    const titles = async (args: Record<string, unknown>) =>
      (
        await call<{ tasks: Array<{ title: string }> }>('list_tasks', { compact: false, projectId, agentId, ...args })
      ).tasks.map((t) => t.title);
    expect(await titles({})).toEqual(['Long']);
    expect(await titles({ includeDone: true })).toEqual(['Long', 'Finished']);
    expect(await titles({ status: 'done' })).toEqual(['Finished']);
    const { tasks } = await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', {
      compact: false,
      projectId,
      agentId,
    });
    expect(tasks[0]).toMatchObject({
      id: long.id,
      description: 'd'.repeat(300),
      descriptionTruncated: true,
      assignedAgent: { id: agentId, name: 'list-agent' },
    });
    for (const k of ['dodCheck', 'externalRef', 'archivedAt']) expect(tasks[0]).not.toHaveProperty(k);
    const finished = (
      await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', { compact: false, projectId, status: 'done' })
    ).tasks[0];
    expect(finished).toMatchObject({ description: 'short' });
    expect(finished).not.toHaveProperty('descriptionTruncated');
    expect((await call<TaskDetail>('get_task', { taskId: long.id, agentId })).description).toBe('d'.repeat(400));
  });

  it('create_tasks creates a batch with key-based blockedBy in one transaction; errors roll back everything', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'bulk-agent',
      project: 'bulk',
    });
    const existing = await call<TaskDetail>('create_task', { projectId, title: 'Existing' });
    const start = events.length;
    const res = await call<CreateTasksResult>('create_tasks', {
      projectId,
      agentId,
      tasks: [
        { key: 'ui', title: 'UI', blockedBy: ['api'] },
        { key: 'api', title: 'API', subtasks: ['route', 'tests'], blockedBy: [existing.id] },
        { title: 'Docs' },
      ],
    });
    expect(CreateTasksResultSchema.parse(res)).toEqual(res);
    const [ui, api, docs] = res.tasks;
    expect(res.tasks.map((t) => [t.key, t.title, t.position, t.isReady])).toEqual([
      ['ui', 'UI', 2, false],
      ['api', 'API', 3, false],
      [undefined, 'Docs', 4, true],
    ]);
    expect(ui!.blockedBy).toEqual([api!.id]);
    expect(api!.blockedBy).toEqual([existing.id]);
    expect(api!.subtaskIds).toHaveLength(2);
    expect(docs).not.toHaveProperty('key');
    expect((await call<TaskDetail>('get_task', { taskId: ui!.id })).assignedAgentId).toBe(agentId);
    const batchEvents = events.slice(start).filter((e) => e.type === 'task.changed' || e.type === 'activity.added');
    expect(batchEvents).toEqual([
      { type: 'task.changed', projectId },
      { type: 'activity.added', projectId },
    ]);

    const before = (await call<{ tasks: unknown[] }>('list_tasks', { compact: false, projectId })).tasks.length;
    for (const tasks of [
      [{ key: 'a', title: 'A', blockedBy: ['nope'] }],
      [
        { key: 'a', title: 'A', blockedBy: ['b'] },
        { key: 'b', title: 'B', blockedBy: ['a'] },
      ],
      [
        { key: 'a', title: 'A' },
        { key: 'a', title: 'A again' },
      ],
    ]) {
      const bad = (await client.callTool({
        name: 'create_tasks',
        arguments: { projectId, agentId, tasks },
      })) as CallToolResult;
      expect(bad.isError, JSON.stringify(tasks)).toBe(true);
    }
    expect((await call<{ tasks: unknown[] }>('list_tasks', { compact: false, projectId })).tasks).toHaveLength(before);
  });

  it('cycle and not-ready in_progress return isError', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'cyc',
      project: 'cycles',
    });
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
      expect(res.content[0], name).toMatchObject({
        text: expect.stringContaining(`is waiting on: #${a.id} 'A' (todo)`),
      });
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

  it('instructions cover priority order, priority and labels on create, and wipWarning (since protocol 22)', () => {
    const text = client.getInstructions() ?? '';
    expect(text).toContain('claim_task the highest-priority task from claimableTasks');
    expect(text).toContain('WIP limit');
    // the long form lives in the awm://guide resource
    expect(MCP_GUIDE).toContain('claimableTasks lists your own tasks first, then the others by priority');
    expect(MCP_GUIDE).toContain('take the highest-priority ready task');
    expect(MCP_GUIDE).toContain('create_task, create_tasks and update_task take priority (default p2)');
    expect(MCP_GUIDE).toContain("labels: names from register_agent's labels");
    expect(MCP_GUIDE).toContain("update_task labels replaces the task's whole set");
    expect(MCP_GUIDE).toContain(
      'Never invent a label (an unknown name fails); call set_label only when the user asks.',
    );
    expect(MCP_GUIDE).toMatch(/^13\. WIP limit: claim_task may return wipWarning .*release_task/m);
  });

  it('instructions cover the optional role and delegation through /awm:awm-delegate (since protocol 24)', async () => {
    const text = client.getInstructions() ?? '';
    expect(MCP_GUIDE).toMatch(
      /^14\. Roles and delegation: register_agent takes an optional role \(planner \| implementer \| reviewer \| other/m,
    );
    expect(MCP_GUIDE).toContain('/awm:awm-delegate');
    expect(MCP_GUIDE).toContain('"AWM-Delegate: task=<id> [subtask=<id>] role=<role>"');
    expect(text).toContain('"AWM-Delegate: task=<id> [subtask=<id>] role=<role>"');
    const { tools } = await client.listTools();
    const reg = tools.find((t) => t.name === 'register_agent');
    expect(JSON.stringify(reg?.inputSchema)).toContain('Omitted keeps the stored role');
    expect(JSON.stringify(reg?.inputSchema)).toContain('implementer');
    expect(JSON.stringify(tools.find((t) => t.name === 'list_tasks')?.inputSchema)).toContain(
      'Role of the assigned agent',
    );
  });

  it('register_agent and list_tasks descriptions name priority, labels and hasNotes', async () => {
    const { tools } = await client.listTools();
    const reg = tools.find((t) => t.name === 'register_agent')?.description ?? '';
    expect(reg).toContain('claimableTasks');
    expect(reg).toContain(GUIDE_URI);
    const list = tools.find((t) => t.name === 'list_tasks')?.description ?? '';
    expect(list).toContain('hasNotes');
    expect(list).toContain('done hidden unless status "done" or includeDone');
    expect(list).toContain('nextCursor');
    // The long form (every result field, filters) lives in awm://guide.
    expect(MCP_GUIDE).toContain('yours first, then by priority, then board order');
    expect(MCP_GUIDE).toContain('hasNotes but not the notes text');
    expect(MCP_GUIDE).toContain('Filters: status, priority, milestone');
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

  it('set_agent_description stores the text; more than 2 sentences or 140 characters is isError', async () => {
    const reg = await call<{ agentId: string; agentCredential?: string }>('register_agent', {
      name: 'describe-agent',
      project: 'describe-project-mcp',
      protocolVersion: AWM_PROTOCOL_VERSION,
    });
    const agentId = reg.agentCredential ?? reg.agentId;
    const set = await call<{ description: string }>('set_agent_description', {
      agentId,
      description: 'Reads flow.ts and fixes it. Then opens a PR.',
    });
    expect(set.description).toBe('Reads flow.ts and fixes it. Then opens a PR.');
    for (const description of ['One. Two. Three.', 'x'.repeat(141)]) {
      const bad = await client.callTool({ name: 'set_agent_description', arguments: { agentId, description } });
      expect(bad.isError).toBe(true);
    }
  });

  it('register_agent takes an optional role; list_tasks filters by it; a bad role is isError', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', {
      name: 'r-impl',
      project: 'roles-mcp',
      role: 'implementer',
    });
    expect(reg.role).toBe('implementer');
    const kept = await call<RegisterAgentResult>('register_agent', { name: 'r-impl', project: 'roles-mcp' });
    expect(kept.role).toBe('implementer');
    const cleared = await call<RegisterAgentResult>('register_agent', {
      name: 'r-clear',
      project: 'roles-mcp',
      role: 'planner',
    });
    expect(cleared.role).toBe('planner');
    expect(
      (await call<RegisterAgentResult>('register_agent', { name: 'r-clear', project: 'roles-mcp', role: null })).role,
    ).toBeNull();
    const plain = await call<RegisterAgentResult>('register_agent', { name: 'r-plain', project: 'roles-mcp' });
    expect(plain.role).toBeNull();
    await call('create_task', { projectId: reg.projectId, agentId: reg.agentId, title: 'impl work' });
    await call('create_task', { projectId: reg.projectId, agentId: plain.agentId, title: 'plain work' });
    const listed = await call<{ tasks: Array<{ title: string }> }>('list_tasks', {
      projectId: reg.projectId,
      role: 'implementer',
    });
    expect(listed.tasks.map((t) => t.title)).toEqual(['impl work']);
    const bad = (await client.callTool({
      name: 'register_agent',
      arguments: { name: 'r-bad', project: 'roles-mcp', role: 'boss' },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
    const badList = (await client.callTool({
      name: 'list_tasks',
      arguments: { projectId: reg.projectId, role: 'boss' },
    })) as CallToolResult;
    expect(badList.isError).toBe(true);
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

  describe('handoff summary', () => {
    type Brief = { taskId: string; changed: string; remaining: string; agentName: string | null };
    type WithHint = TaskDetail & { hint?: string };

    it('update_task done with summary returns it; get_task returns it; no hint', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'h1',
        project: 'handoff-a',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Work' });
      const done = await updateTask<WithHint>({
        taskId: t.id,
        agentId,
        status: 'done',
        summary: { changed: 'Did the work', files: ['src/a.ts', 'src/a.ts'], remaining: 'docs' },
      });
      expect(done.summary).toMatchObject({
        changed: 'Did the work',
        files: ['src/a.ts'],
        remaining: 'docs',
        agentId,
        agentName: 'h1',
      });
      expect(done).not.toHaveProperty('hint');
      const got = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId });
      expect(got.activity.map((a) => a.type)).toContain('task.handoff');
      expect(got.summary).toEqual(done.summary);
    });

    it('update_task done without summary succeeds with hint; with an existing summary no hint', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'h2',
        project: 'handoff-b',
      });
      const bare = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Bare' });
      const done = await updateTask<WithHint>({ taskId: bare.id, agentId, status: 'done' });
      expect(done.status).toBe('done');
      expect(done.summary).toBeNull();
      expect(done.hint).toContain('summary {changed, files, remaining}');

      const prior = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Prior' });
      await call('update_task', { taskId: prior.id, agentId, summary: { changed: 'half way' } });
      const done2 = await updateTask<WithHint>({ taskId: prior.id, agentId, status: 'done' });
      expect(done2).not.toHaveProperty('hint');
      const progress = await updateTask<WithHint>({ taskId: bare.id, agentId, title: 'Renamed' });
      expect(progress).not.toHaveProperty('hint');
    });

    it('register_agent returns recentHandoffs; claim_task returns dependencyHandoffs', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'h3',
        project: 'handoff-c',
      });
      const dep = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Dep' });
      await call('update_task', {
        taskId: dep.id,
        agentId,
        status: 'done',
        summary: { changed: 'Built the base', remaining: 'wire the UI' },
      });
      const next = await call<TaskDetail>('create_task', { projectId, title: 'Next', blockedBy: [dep.id] });

      const reg = await call<RegisterAgentResult>('register_agent', { name: 'h3b', project: 'handoff-c' });
      expect(RegisterAgentResultSchema.parse(reg)).toEqual(reg);
      expect(reg.recentHandoffs).toEqual([
        expect.objectContaining({
          taskId: dep.id,
          title: 'Dep',
          status: 'done',
          changed: 'Built the base',
          remaining: 'wire the UI',
          agentName: 'h3',
        }),
      ]);
      const claimed = await call<TaskDetail & { dependencyHandoffs: Brief[] }>('claim_task', {
        taskId: next.id,
        agentId: reg.agentId,
      });
      expect(claimed.dependencyHandoffs).toEqual([
        expect.objectContaining({ taskId: dep.id, remaining: 'wire the UI' }),
      ]);
    });

    it('returns isError for an invalid summary', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'h4',
        project: 'handoff-d',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'X' });
      for (const summary of [
        { changed: '' },
        { changed: 'x', files: Array.from({ length: 51 }, (_, i) => `f${i}`) },
        { changed: 'x'.repeat(20001) },
      ]) {
        const res = (await client.callTool({
          name: 'update_task',
          arguments: { taskId: t.id, agentId, summary },
        })) as CallToolResult;
        expect(res.isError).toBe(true);
      }
      expect((await call<TaskDetail>('get_task', { taskId: t.id })).summary).toBeNull();
    });
  });

  describe('messages', () => {
    type Brief = {
      id: string;
      fromAgentId: string | null;
      fromName: string | null;
      toAgentId: string | null;
      text: string;
    };
    type ReadResult = { messages: Brief[]; skipped: number };

    it('post_message / read_messages round trip between two agents (broadcast + direct)', async () => {
      const a = await call<RegisterAgentResult>('register_agent', {
        name: 'msg-a',
        project: 'm-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      const b = await call<RegisterAgentResult>('register_agent', {
        name: 'msg-b',
        project: 'm-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      expect(RegisterAgentResultSchema.parse(b)).toBeTruthy();
      expect(b.unreadMessages).toBe(0);
      expect(b.liveAgents).toEqual([{ id: a.agentId, name: 'msg-a' }]);

      const posted = await call<{ id: string; createdAt: string }>('post_message', {
        projectId: a.projectId,
        text: '  refactoring db/  ',
        agentId: a.agentId,
      });
      expect(Object.keys(posted).sort()).toEqual(['createdAt', 'id']);
      await call('post_message', {
        projectId: a.projectId,
        text: 'just for you',
        toAgentId: b.agentId,
        agentId: a.agentId,
      });
      services.messages.post({ projectId: a.projectId, text: 'from the human' });

      const again = await call<RegisterAgentResult>('register_agent', {
        name: 'msg-b',
        project: 'm-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      expect(again.unreadMessages).toBe(3);
      const read = await call<ReadResult>('read_messages', { agentId: b.agentId });
      expect(read.skipped).toBe(0);
      expect(read.messages.map((m) => [m.text, m.fromName, m.toAgentId])).toEqual([
        ['refactoring db/', 'msg-a', null],
        ['just for you', 'msg-a', b.agentId],
        ['from the human', null, null],
      ]);
      expect(read.messages[0]?.id).toBe(posted.id);
      expect((await call<ReadResult>('read_messages', { agentId: b.agentId })).messages).toEqual([]);
      const history = await call<ReadResult>('read_messages', {
        agentId: b.agentId,
        since: '2000-01-01T00:00:00Z',
        limit: 1,
      });
      expect(history).toMatchObject({ messages: [{ text: 'from the human' }], skipped: 2 });
      // The sender does not get its own messages back, but sees the human's.
      expect((await call<ReadResult>('read_messages', { agentId: a.agentId })).messages.map((m) => m.text)).toEqual([
        'from the human',
      ]);
    });

    it('read_messages walks 250 messages in pages of 100 via nextCursor; a bad cursor is an error', async () => {
      type Paged = ReadResult & { nextCursor: string | null };
      const a = await call<RegisterAgentResult>('register_agent', {
        name: 'pg-a',
        project: 'pg-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      const b = await call<RegisterAgentResult>('register_agent', {
        name: 'pg-b',
        project: 'pg-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      for (let i = 1; i <= 250; i++)
        services.messages.post({ projectId: a.projectId, text: `p${i}`, agentId: a.agentId });
      const seen: string[] = [];
      let cursor: string | undefined;
      let calls = 0;
      let last: Paged;
      do {
        last = await call<Paged>('read_messages', { agentId: b.agentId, limit: 100, ...(cursor ? { cursor } : {}) });
        calls++;
        seen.push(...last.messages.map((m) => m.text));
        cursor = last.nextCursor ?? undefined;
      } while (cursor && calls < 10);
      expect(calls).toBe(3);
      expect(last.nextCursor).toBeNull();
      expect(new Set(seen).size).toBe(250);
      expect(services.messages.unreadCount(b.agentId)).toBe(0);
      const bad = (await client.callTool({
        name: 'read_messages',
        arguments: { agentId: b.agentId, cursor: 'nope' },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
    });

    it('read_messages markRead page / all and mark_messages_read', async () => {
      type Paged = ReadResult & { nextCursor: string | null };
      const a = await call<RegisterAgentResult>('register_agent', {
        name: 'mr-a',
        project: 'mr-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      const b = await call<RegisterAgentResult>('register_agent', {
        name: 'mr-b',
        project: 'mr-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      for (let i = 1; i <= 250; i++)
        services.messages.post({ projectId: a.projectId, text: `m${i}`, agentId: a.agentId });
      const first = await call<Paged>('read_messages', { agentId: b.agentId, limit: 100, markRead: 'page' });
      expect(first.messages).toHaveLength(100);
      expect(first.nextCursor).not.toBeNull();
      expect(services.messages.unreadCount(b.agentId)).toBe(0);
      const seen = new Set(first.messages.map((m) => m.text));
      let cursor = first.nextCursor ?? undefined;
      let guard = 0;
      while (cursor && guard++ < 5) {
        const next = await call<Paged>('read_messages', { agentId: b.agentId, limit: 100, markRead: 'page', cursor });
        next.messages.forEach((m) => seen.add(m.text));
        cursor = next.nextCursor ?? undefined;
      }
      expect(seen.size).toBe(250);

      for (let i = 1; i <= 150; i++)
        services.messages.post({ projectId: a.projectId, text: `n${i}`, agentId: a.agentId });
      const all = await call<Paged>('read_messages', { agentId: b.agentId, limit: 20, markRead: 'all' });
      expect(all.nextCursor).toBeNull();
      expect(services.messages.unreadCount(b.agentId)).toBe(0);

      for (let i = 1; i <= 10; i++)
        services.messages.post({ projectId: a.projectId, text: `k${i}`, agentId: a.agentId });
      const peek = await call<ReadResult>('read_messages', {
        agentId: b.agentId,
        since: '2000-01-01T00:00:00Z',
        limit: 100,
      });
      const mid = peek.messages[peek.messages.length - 5]!;
      const part = await call<{ marked: number; unread: number }>('mark_messages_read', {
        agentId: b.agentId,
        upTo: mid.id,
      });
      expect(part.marked).toBe(6);
      expect(part.unread).toBe(4);
      const rest = await call<{ marked: number; unread: number }>('mark_messages_read', { agentId: b.agentId });
      expect(rest).toEqual({ marked: 4, unread: 0 });
      const bad = (await client.callTool({
        name: 'mark_messages_read',
        arguments: { agentId: b.agentId, upTo: 'ghost' },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
      const withSince = (await client.callTool({
        name: 'read_messages',
        arguments: { agentId: b.agentId, since: '2000-01-01T00:00:00Z', markRead: 'page' },
      })) as CallToolResult;
      expect(withSince.isError).toBe(true);
    });

    it('post_message without agentId, unknown agent, self-message and invalid since return isError', async () => {
      const a = await call<RegisterAgentResult>('register_agent', { name: 'msg-c', project: 'm-proj2' });
      const tool = async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect((await tool('post_message', { projectId: a.projectId, text: 'anon' })).isError).toBe(true);
      const ghost = await tool('post_message', { projectId: a.projectId, text: 'x', agentId: 'ghost' });
      expect(ghost).toMatchObject({ isError: true, content: [{ text: 'Agent not found: ghost' }] });
      const self = await tool('post_message', {
        projectId: a.projectId,
        text: 'x',
        agentId: a.agentId,
        toAgentId: a.agentId,
      });
      expect(self).toMatchObject({ isError: true, content: [{ text: 'Cannot message yourself' }] });
      expect((await tool('post_message', { projectId: a.projectId, text: '   ', agentId: a.agentId })).isError).toBe(
        true,
      );
      expect((await tool('read_messages', { agentId: 'ghost' })).isError).toBe(true);
      expect((await tool('read_messages', { agentId: a.agentId, since: 'yesterday' })).isError).toBe(true);
      expect(services.messages.listForProject(a.projectId)).toEqual([]);
    });
  });

  describe('questions', () => {
    const setup = async (name: string) => {
      const reg = await call<RegisterAgentResult>('register_agent', {
        name,
        project: 'q-proj',
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      const task = await call<TaskDetail>('create_task', {
        projectId: reg.projectId,
        title: `Q task ${name}`,
        subtasks: ['step'],
        agentId: reg.agentId,
      });
      return { agentId: reg.agentId, task };
    };
    type QResult = { questionId: string; taskId: string; status: string; answer?: string | null; timedOut?: boolean };

    it('ask_human -> wait_for_answer returns the answer given via services.questions.answer during the wait', async () => {
      const { agentId, task } = await setup('q-agent-1');
      const asked = await call<QResult>('ask_human', {
        taskId: task.id,
        question: 'Which DB?',
        options: ['sqlite', 'pg'],
        agentId,
      });
      expect(asked).toEqual({ questionId: expect.any(String), taskId: task.id, status: 'open' });
      const waiting = call<QResult>('wait_for_answer', { questionId: asked.questionId, timeoutSec: 10, agentId });
      await new Promise((r) => setTimeout(r, 50));
      expect(sqlite.inTransaction).toBe(false);
      services.questions.answer(asked.questionId, { answer: 'sqlite' });
      await expect(waiting).resolves.toEqual({
        questionId: asked.questionId,
        taskId: task.id,
        status: 'answered',
        answer: 'sqlite',
        timedOut: false,
      });
    });

    it('ask_human stores an optional kind and rejects an unknown one', async () => {
      const { agentId, task } = await setup('q-agent-kind');
      const asked = await call<QResult>('ask_human', {
        taskId: task.id,
        question: 'Ship it?',
        kind: 'approval',
        agentId,
      });
      expect(services.questions.get(asked.questionId)?.kind).toBe('approval');
      const plain = await call<QResult>('ask_human', { taskId: task.id, question: 'Plain?', agentId });
      expect(services.questions.get(plain.questionId)?.kind).toBeNull();
      const bad = (await client.callTool({
        name: 'ask_human',
        arguments: { taskId: task.id, question: 'Bad?', kind: 'nope', agentId },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
    });

    it('wait_for_answer with timeoutSec 0 returns open + timedOut; cancel_question cancels', async () => {
      const { agentId, task } = await setup('q-agent-2');
      const asked = await call<QResult>('ask_human', { taskId: task.id, question: 'Proceed?', agentId });
      const polled = await call<QResult>('wait_for_answer', { questionId: asked.questionId, timeoutSec: 0, agentId });
      expect(polled).toMatchObject({ status: 'open', answer: null, timedOut: true });
      const cancelled = await call<QResult>('cancel_question', {
        questionId: asked.questionId,
        reason: 'moot; decided by the user in chat',
        agentId,
      });
      expect(cancelled).toEqual({ questionId: asked.questionId, taskId: task.id, status: 'cancelled' });
      expect(services.questions.mustGet(asked.questionId).cancelReason).toBe('moot; decided by the user in chat');
      const longReason = (await client.callTool({
        name: 'cancel_question',
        arguments: { questionId: asked.questionId, reason: 'x'.repeat(501) },
      })) as CallToolResult;
      expect(longReason.isError).toBe(true);
      const again = (await client.callTool({
        name: 'cancel_question',
        arguments: { questionId: asked.questionId },
      })) as CallToolResult;
      expect(again.isError).toBe(true);
      // 120 s (older plugins) is accepted and clamped to 50 s; the cancelled question returns at once.
      const waitSpy = vi.spyOn(services.questions, 'waitForAnswer');
      const long = (await client.callTool({
        name: 'wait_for_answer',
        arguments: { questionId: asked.questionId, timeoutSec: 120 },
      })) as CallToolResult;
      expect(long.isError).not.toBe(true);
      expect(waitSpy).toHaveBeenCalledWith(asked.questionId, 50_000, expect.anything());
      waitSpy.mockRestore();
      const missing = (await client.callTool({
        name: 'wait_for_answer',
        arguments: { questionId: 'nope' },
      })) as CallToolResult;
      expect(missing.isError).toBe(true);
      expect(missing.content[0]).toMatchObject({ text: 'Question not found: nope' });
    });

    it('ask_human on a done task / unknown subtask returns isError', async () => {
      const { agentId, task } = await setup('q-agent-3');
      const badSub = (await client.callTool({
        name: 'ask_human',
        arguments: { taskId: task.id, question: 'x', subtaskId: 'nope', agentId },
      })) as CallToolResult;
      expect(badSub.isError).toBe(true);
      await updateTask<TaskDetail>({ taskId: task.id, status: 'done', agentId });
      const done = (await client.callTool({
        name: 'ask_human',
        arguments: { taskId: task.id, question: 'x', agentId },
      })) as CallToolResult;
      expect(done.isError).toBe(true);
      expect(done.content[0]).toMatchObject({ text: 'Task is done' });
    });

    it('get_task includes questions (no cancelled, max 10) and openQuestions', async () => {
      const { agentId, task } = await setup('q-agent-4');
      const ask = (question: string) => call<QResult>('ask_human', { taskId: task.id, question, agentId });
      const cancelled = await ask('withdrawn');
      await call<QResult>('cancel_question', { questionId: cancelled.questionId, agentId });
      for (let i = 0; i < 12; i++) {
        const q = await ask(`q${i}`);
        if (i < 10) services.questions.answer(q.questionId, { answer: `a${i}` });
      }
      const detail = await call<TaskDetail>('get_task', { taskId: task.id, agentId });
      expect(detail.openQuestions).toBe(2);
      expect(detail.questions).toHaveLength(10);
      expect(detail.questions[0]).toMatchObject({ question: 'q11', status: 'open' });
      expect(detail.questions.some((q) => q.status === 'cancelled')).toBe(false);
    });

    it('a client disconnecting mid wait_for_answer releases the waiter', async () => {
      const { agentId, task } = await setup('q-agent-6');
      const asked = await call<QResult>('ask_human', { taskId: task.id, question: 'Anyone?', agentId });
      const baseline = bus.listenerCount;
      const ac = new AbortController();
      const req = fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'wait_for_answer', arguments: { questionId: asked.questionId, timeoutSec: 60 } },
        }),
        signal: ac.signal,
      }).catch(() => null);
      for (let i = 0; i < 50 && bus.listenerCount === baseline; i++) await new Promise((r) => setTimeout(r, 10));
      expect(bus.listenerCount).toBe(baseline + 1);
      ac.abort();
      await req;
      for (let i = 0; i < 100 && bus.listenerCount !== baseline; i++) await new Promise((r) => setTimeout(r, 10));
      expect(bus.listenerCount).toBe(baseline);
      expect(services.questions.get(asked.questionId)?.status).toBe('open');
    });

    it('wait_for_answer reports a task deleted while waiting as isError', async () => {
      const { agentId, task } = await setup('q-agent-5');
      const asked = await call<QResult>('ask_human', { taskId: task.id, question: 'Still there?', agentId });
      const waiting = client.callTool({
        name: 'wait_for_answer',
        arguments: { questionId: asked.questionId, timeoutSec: 10 },
      });
      await new Promise((r) => setTimeout(r, 50));
      services.tasks.delete(task.id);
      const res = (await waiting) as CallToolResult;
      expect(res.isError).toBe(true);
      expect(res.content[0]).toMatchObject({ text: `Task not found: ${task.id} (deleted; restore_task to undo)` });
    });
  });

  describe('links', () => {
    type LinksRes = {
      ok: true;
      taskId: string;
      subtaskId?: string;
      added: { files: number; commits: number; prs?: number };
      total: { files: number; commits: number; prs: number };
    };

    it('add_links stores commitMeta (source manual) and get_task returns it; a non-matching sha is an error', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l2',
        project: 'links-meta',
        rootPath: '/repo',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'M' });
      await call<LinksRes>('add_links', {
        taskId: t.id,
        agentId,
        commits: ['abc1234'],
        commitMeta: [{ sha: 'abc1234', subject: 'Hi', author: 'Bo' }],
      });
      const d = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id });
      expect(d.commitMeta).toEqual([
        expect.objectContaining({ sha: 'abc1234', subject: 'Hi', author: 'Bo', source: 'manual' }),
      ]);
      const bad = (await client.callTool({
        name: 'add_links',
        arguments: { taskId: t.id, agentId, commits: ['abc1234'], commitMeta: [{ sha: 'fffffff' }] },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
    });

    it('add_links links files and commits to a task and a subtask and returns a small result', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l1',
        project: 'links-a',
        rootPath: '/repo',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'L', subtasks: ['step'] });
      const r = await call<LinksRes>('add_links', {
        taskId: t.id,
        agentId,
        files: ['/repo/src/a.ts', 'b.ts'],
        commits: ['ABC1234'],
      });
      expect(r).toEqual({
        ok: true,
        taskId: t.id,
        added: { files: 2, commits: 1 },
        total: { files: 2, commits: 1, prs: 0 },
      });
      const sub = t.subtasks[0]!;
      const s = await call<LinksRes>('add_links', { taskId: t.id, subtaskId: sub.id, agentId, commits: ['def5678'] });
      expect(s).toMatchObject({ subtaskId: sub.id, added: { files: 0, commits: 1 }, total: { files: 0, commits: 1 } });

      const d = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id });
      expect(d).toMatchObject({ files: ['src/a.ts', 'b.ts'], commits: ['abc1234'] });
      expect(d.subtasks[0]).toMatchObject({ files: [], commits: ['def5678'] });
      expect(d.activity[0]).toMatchObject({ type: 'links.changed', agentName: 'l1' });

      await updateTask({ taskId: t.id, agentId, files: ['b.ts'], commits: [] });
      expect(await call<TaskDetail>('get_task', { view: 'full', taskId: t.id })).toMatchObject({
        files: ['b.ts'],
        commits: [],
      });
      const subReplaced = await call<Subtask>('update_subtask', { subtaskId: sub.id, agentId, commits: [] });
      expect(subReplaced.commits).toEqual([]);
      const listed = await call<{ tasks: Record<string, unknown>[] }>('list_tasks', { compact: false, projectId });
      expect(listed.tasks[0]).not.toHaveProperty('files');
    });

    it('add_links returns isError for an invalid SHA, empty input and an unknown subtask', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l2',
        project: 'links-b',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'L' });
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ commits: ['not-a-sha'] }, /7-40 char hex SHA/],
        [{}, /provide files, commits or prs/],
        [{ prs: ['ftp://x/pull/1'] }, /Invalid|URL|protocol/i],
        [{ files: ['x'.repeat(501)] }, /Input validation|Invalid input/],
        [{ subtaskId: 'nope', files: ['a.ts'] }, /Subtask not found: nope/],
      ];
      for (const [args, message] of cases) {
        const res = (await client.callTool({
          name: 'add_links',
          arguments: { taskId: t.id, agentId, ...args },
        })) as CallToolResult;
        expect(res.isError, JSON.stringify(args)).toBe(true);
        expect((res.content[0] as { text: string }).text).toMatch(message);
      }
      const unknown = (await client.callTool({
        name: 'add_links',
        arguments: { taskId: 'nope', files: ['a'] },
      })) as CallToolResult;
      expect(unknown.content[0]).toMatchObject({ text: 'Task not found: nope' });
      expect((await call<TaskDetail>('get_task', { view: 'full', taskId: t.id })).files).toEqual([]);
    });

    it('add_links links PR URLs to the task only; update_task prs replaces them', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l3',
        project: 'links-c',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'P', subtasks: ['step'] });
      const pr = 'https://github.com/o/r/pull/12';
      const r = await call<LinksRes>('add_links', { taskId: t.id, agentId, prs: [`${pr}/`], commits: ['abc1234'] });
      expect(r).toMatchObject({ total: { prs: 1 }, added: { prs: 1, commits: 1 } });
      const again = await call<LinksRes>('add_links', { taskId: t.id, agentId, prs: [`${pr}?x=1`] });
      expect(again.added).toEqual({ files: 0, commits: 0 });

      const sub = (await client.callTool({
        name: 'add_links',
        arguments: { taskId: t.id, subtaskId: t.subtasks[0]!.id, agentId, prs: [pr] },
      })) as CallToolResult;
      expect(sub.isError).toBe(true);
      expect((sub.content[0] as { text: string }).text).toMatch(/prs are task-level: omit subtaskId/);

      expect((await call<TaskDetail>('get_task', { taskId: t.id })).prs).toEqual([pr]);
      const listed = await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', { compact: false, projectId });
      expect(listed.tasks[0]).toMatchObject({ prCount: 1 });
      expect(listed.tasks[0]).not.toHaveProperty('prs');
      await updateTask({ taskId: t.id, agentId, prs: ['https://github.com/o/r/pull/13'] });
      expect((await call<TaskDetail>('get_task', { taskId: t.id })).prs).toEqual(['https://github.com/o/r/pull/13']);
    });
  });

  describe('templates', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Listed = { templates: Array<{ name: string; description: string | null; subtasks: string[] }> };

    it('set_template takes object steps; list_templates shows steps only when rich; create_task copies estimate and model', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 't2',
        project: 'tpl-rich',
      });
      const set = await call<{ subtasks: string[]; steps: Array<{ estimate: string | number | null }> }>(
        'set_template',
        {
          projectId,
          agentId,
          name: 'rich',
          subtasks: ['Plain', { title: 'Build', estimate: 'M', model: 'sonnet' }, { title: 'Review', model: 'opus' }],
        },
      );
      expect(set.subtasks).toEqual(['Plain', 'Build', 'Review']);
      expect(set.steps).toEqual([
        { title: 'Plain', estimate: null, model: null },
        { title: 'Build', estimate: 'M', model: 'sonnet' },
        { title: 'Review', estimate: null, model: 'opus' },
      ]);
      await call('set_template', { projectId, agentId, name: 'plain', subtasks: ['a'] });
      const listed = await call<{ templates: Array<{ name: string; subtasks: string[]; steps?: unknown[] }> }>(
        'list_templates',
        { projectId, agentId },
      );
      const byName = Object.fromEntries(listed.templates.map((t) => [t.name, t]));
      expect(byName.rich.subtasks).toEqual(['Plain', 'Build', 'Review']);
      expect(byName.rich.steps).toEqual(set.steps);
      expect(byName.plain).not.toHaveProperty('steps');
      const task = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'T',
        subtasks: ['Own'],
        template: 'rich',
      });
      expect(task.subtasks.map((s) => [s.title, s.model ?? null])).toEqual([
        ['Own', null],
        ['Plain', null],
        ['Build', 'sonnet'],
        ['Review', 'opus'],
      ]);
      expect(task.subtasks.find((s) => s.title === 'Build')?.estimate).toBe(set.steps[1].estimate);
    });

    it('playbook: set_template params + verification, list_templates shows them, create_task templateParams substitutes and appends Verify: subtasks', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 't3',
        project: 'tpl-playbook',
      });
      const set = await call<{ params: unknown[]; verification: string[] }>('set_template', {
        projectId,
        agentId,
        name: 'release',
        subtasks: ['Tag {{version}}'],
        taskDescription: 'Ship {{version}} to {{env}}',
        criteria: ['Changelog mentions {{version}}'],
        params: [
          { name: 'version', required: true },
          { name: 'env', default: 'prod' },
        ],
        verification: ['{{version}} is live'],
      });
      expect(set.verification).toEqual(['{{version}} is live']);
      expect(set.params).toHaveLength(2);
      const listed = await call<{ templates: Array<{ params?: unknown[]; verification?: string[] }> }>(
        'list_templates',
        {
          projectId,
        },
      );
      expect(listed.templates[0]?.params).toHaveLength(2);
      expect(listed.templates[0]?.verification).toEqual(['{{version}} is live']);

      const task = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'Release',
        template: 'release',
        templateParams: { version: '1.2.0' },
      });
      expect(task.subtasks.map((s) => s.title)).toEqual(['Tag 1.2.0', 'Verify: 1.2.0 is live']);
      expect(task.description).toBe('Ship 1.2.0 to prod');
      expect(task.criteria.map((c) => c.text)).toEqual(['Changelog mentions 1.2.0']);

      const bulk = await call<{ tasks: Array<{ subtaskIds: string[] }> }>('create_tasks', {
        projectId,
        agentId,
        tasks: [{ title: 'R2', template: 'release', templateParams: { version: '2.0.0', env: 'stage' } }],
      });
      expect(bulk.tasks[0]?.subtaskIds).toHaveLength(2);

      const failed = await callRaw('create_task', { projectId, agentId, title: 'Bad', template: 'release' });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed)).toContain('missing required parameter(s): version');

      const noTpl = await callRaw('create_task', { projectId, agentId, title: 'Bad2', templateParams: { a: 'b' } });
      expect(noTpl.isError).toBe(true);

      const cleared = await call<{ params: unknown[]; verification: string[] }>('set_template', {
        projectId,
        agentId,
        name: 'release',
        subtasks: ['Tag'],
        params: [],
        verification: [],
      });
      expect(cleared).toMatchObject({ params: [], verification: [] });
    });

    it('set_template upserts, list_templates shows steps, create_task expands, delete_template removes', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 't1',
        project: 'tpl-a',
      });
      expect(
        await call('set_template', { projectId, agentId, name: 'Feature', subtasks: ['Run tests', 'Update docs'] }),
      ).toEqual({
        name: 'Feature',
        subtasks: ['Run tests', 'Update docs'],
        steps: [
          { title: 'Run tests', estimate: null, model: null },
          { title: 'Update docs', estimate: null, model: null },
        ],
        labels: [],
        taskDescription: null,
        criteria: [],
        priority: null,
        estimate: null,
        params: [],
        verification: [],
        created: true,
      });
      expect(
        await call('set_template', {
          projectId,
          agentId,
          name: 'feature',
          description: 'Std',
          subtasks: ['Run tests', 'Typecheck'],
        }),
      ).toEqual({
        name: 'Feature',
        subtasks: ['Run tests', 'Typecheck'],
        steps: [
          { title: 'Run tests', estimate: null, model: null },
          { title: 'Typecheck', estimate: null, model: null },
        ],
        labels: [],
        taskDescription: null,
        criteria: [],
        priority: null,
        estimate: null,
        params: [],
        verification: [],
        created: false,
      });
      await call('set_template', { projectId, agentId, name: 'bugfix', subtasks: ['Add a failing test'] });
      expect(await call<Listed>('list_templates', { projectId, agentId })).toEqual({
        templates: [
          { name: 'bugfix', description: null, subtasks: ['Add a failing test'], labels: [] },
          { name: 'Feature', description: 'Std', subtasks: ['Run tests', 'Typecheck'], labels: [] },
        ],
      });
      const task = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'Add X',
        subtasks: ['Implement X'],
        template: 'FEATURE',
      });
      expect(task.subtasks.map((s) => s.title)).toEqual(['Implement X', 'Run tests', 'Typecheck']);
      expect(task.activity.find((a) => a.type === 'task.created')?.payload).toEqual({
        title: 'Add X',
        key: expect.any(String),
        subtaskCount: 3,
        status: 'todo',
        priority: 'p2',
        template: 'Feature',
      });
      expect(await call('delete_template', { projectId, agentId, name: 'bugfix' })).toEqual({ deleted: 'bugfix' });
      expect((await call<Listed>('list_templates', { projectId })).templates.map((t) => t.name)).toEqual(['Feature']);
      const acts = services.activity.listForProject(projectId, 20).filter((a) => a.type.startsWith('template.'));
      expect(acts.map((a) => [a.type, a.agentName])).toEqual([
        ['template.deleted', 't1'],
        ['template.created', 't1'],
        ['template.updated', 't1'],
        ['template.created', 't1'],
      ]);
      expect(events).toContainEqual({ type: 'template.changed', projectId });
    });

    it('register_agent returns templates', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 't2', project: 'tpl-b' });
      expect(first.templates).toEqual([]);
      await call('set_template', { projectId: first.projectId, name: 'zeta', subtasks: ['a'] });
      await call('set_template', { projectId: first.projectId, name: 'Alpha', subtasks: ['b'] });
      const again = await call<RegisterAgentResult>('register_agent', { name: 't2', project: 'tpl-b' });
      expect(RegisterAgentResultSchema.parse(again).templates).toEqual(['Alpha', 'zeta']);
    });

    it('create_task / delete_template with unknown template return isError', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 't3',
        project: 'tpl-c',
      });
      expect(await errorText('create_task', { projectId, agentId, title: 'X', template: 'nope' })).toBe(
        'Template not found: nope (none defined)',
      );
      await call('set_template', { projectId, agentId, name: 'feature', subtasks: ['a'] });
      expect(await errorText('delete_template', { projectId, agentId, name: 'nope' })).toBe(
        'Template not found: nope (available: feature)',
      );
      expect(await errorText('set_template', { projectId, agentId, name: 'x', subtasks: [] })).toMatch(
        /Invalid input|validation/,
      );
      expect(await errorText('list_templates', { projectId: 'nope' })).toBe('Project not found: nope');
      expect((await call<{ tasks: unknown[] }>('list_tasks', { compact: false, projectId })).tasks).toEqual([]);
    });
  });

  describe('milestones', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Listed = {
      milestones: Array<{
        name: string;
        description: string | null;
        dueDate: string | null;
        taskCounts: { total: number; done: number };
        etaDate: string | null;
        risk: string;
        uncertain: boolean;
      }>;
    };

    it('set_milestone upserts, list_milestones counts tasks, list_tasks filters by name, delete_milestone detaches', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'm1', project: 'ms-a' });
      expect(await call('set_milestone', { projectId, agentId, name: 'v1.0', description: 'First release' })).toEqual({
        name: 'v1.0',
        description: 'First release',
        dueDate: null,
        created: true,
      });
      expect(await call('set_milestone', { projectId, agentId, name: 'V1.0', dueDate: '2026-12-01' })).toEqual({
        name: 'v1.0',
        description: 'First release',
        dueDate: '2026-12-01',
        created: false,
      });
      await call('set_milestone', { projectId, agentId, name: 'Beta' });
      const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'A', milestone: 'V1.0' });
      const b = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'B',
        milestone: 'v1.0',
        status: 'done',
      });
      const c = await call<TaskDetail>('create_task', { projectId, agentId, title: 'C' });
      expect(a.activity.find((x) => x.type === 'task.created')?.payload).toEqual({
        title: 'A',
        key: expect.any(String),
        subtaskCount: 0,
        status: 'todo',
        priority: 'p2',
        milestone: 'v1.0',
      });
      expect([a.milestoneId === b.milestoneId, c.milestoneId]).toEqual([true, null]);
      const listed = await call<Listed>('list_milestones', { projectId, agentId });
      expect(listed.milestones.map((m) => [m.name, m.taskCounts.total, m.taskCounts.done])).toEqual([
        ['Beta', 0, 0],
        ['v1.0', 2, 1],
      ]);
      // Forecast fields: a fresh milestone has < 3 days of data (uncertain); an empty one has no ETA.
      expect(listed.milestones[0]).toMatchObject({ etaDate: null, risk: 'ok', uncertain: true });
      // A is open and B was created done: nothing was closed in the milestone, so no ETA and the due date is at risk.
      expect(listed.milestones[1]).toMatchObject({ etaDate: null, risk: 'at_risk', uncertain: true });
      const titles = async (args: Record<string, unknown>) =>
        (
          await call<{ tasks: Array<{ title: string }> }>('list_tasks', { compact: false, projectId, ...args })
        ).tasks.map((t) => t.title);
      expect(await titles({ milestone: 'v1.0' })).toEqual(['A']);
      expect(await titles({ milestone: 'v1.0', includeDone: true })).toEqual(['A', 'B']);
      expect(await titles({ milestone: 'NONE' })).toEqual(['C']);
      expect(await titles({ milestone: 'v1.0', status: 'done' })).toEqual(['B']);
      const moved = await updateTask<TaskDetail>({ taskId: c.id, agentId, milestone: 'beta' });
      expect(moved.milestoneId).not.toBeNull();
      expect((await updateTask<TaskDetail>({ taskId: c.id, agentId, milestone: null })).milestoneId).toBeNull();
      expect(await call('delete_milestone', { projectId, agentId, name: 'V1.0' })).toEqual({ deleted: 'v1.0' });
      expect((await call<TaskDetail>('get_task', { taskId: a.id })).milestoneId).toBeNull();
      expect((await call<Listed>('list_milestones', { projectId })).milestones.map((m) => m.name)).toEqual(['Beta']);
      const acts = services.activity.listForProject(projectId, 30).filter((x) => x.type.startsWith('milestone.'));
      expect(acts.map((x) => [x.type, x.agentName])).toEqual([
        ['milestone.deleted', 'm1'],
        ['milestone.created', 'm1'],
        ['milestone.updated', 'm1'],
        ['milestone.created', 'm1'],
      ]);
      expect(events).toContainEqual({ type: 'milestone.changed', projectId });
    });

    it('set_sprint, list_sprints, complete_sprint and the task sprint fields', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'sp1',
        project: 'sp-a',
      });
      const created = await call<{ name: string; state: string; created: boolean }>('set_sprint', {
        projectId,
        agentId,
        name: 'S1',
        goal: 'Ship it',
        start: true,
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });
      expect(created).toMatchObject({ name: 'S1', state: 'active', goal: 'Ship it', created: true });
      expect(await call('set_sprint', { projectId, agentId, name: 's2' })).toMatchObject({
        name: 's2',
        state: 'planned',
        capacityHours: null,
        created: true,
      });
      // capacityHours: set, kept when omitted, cleared with null; invalid values are isError.
      expect(await call('set_sprint', { projectId, agentId, name: 's2', capacityHours: 40 })).toMatchObject({
        capacityHours: 40,
        created: false,
      });
      expect(await call('set_sprint', { projectId, agentId, name: 's2', goal: 'g' })).toMatchObject({
        capacityHours: 40,
      });
      expect(await call('set_sprint', { projectId, agentId, name: 's2', capacityHours: null })).toMatchObject({
        capacityHours: null,
      });
      expect(
        (
          (await client.callTool({
            name: 'set_sprint',
            arguments: { projectId, agentId, name: 's2', capacityHours: 0 },
          })) as CallToolResult
        ).isError,
      ).toBe(true);
      const a = await call<TaskDetail & { sprint?: unknown }>('create_task', {
        projectId,
        agentId,
        title: 'A',
        sprint: 'active',
      });
      const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'B', sprint: 'S1', status: 'done' });
      const c = await call<TaskDetail>('create_task', { projectId, agentId, title: 'C' });
      expect(a.sprintId).toBe(b.sprintId);
      expect(a.sprintId).toBeTruthy();
      expect('sprintId' in c).toBe(false);
      const titles = async (args: Record<string, unknown>) =>
        (
          await call<{ tasks: Array<{ title: string }> }>('list_tasks', {
            compact: false,
            projectId,
            ...args,
            includeDone: true,
          })
        ).tasks.map((t) => t.title);
      expect(await titles({ sprint: 'active' })).toEqual(['A', 'B']);
      expect(await titles({ sprint: 's1' })).toEqual(['A', 'B']);
      expect(await titles({ sprint: 'none' })).toEqual(['C']);
      const listed = await call<{
        sprints: Array<{ name: string; state: string; daysLeft?: number; stats: { total: number; done: number } }>;
        velocity: { completedSprints: number; averageDoneMinutes: number | null };
      }>('list_sprints', { projectId, agentId });
      expect(listed.sprints.map((s) => [s.name, s.state, s.stats.total, s.stats.done])).toEqual([
        ['S1', 'active', 2, 1],
        ['s2', 'planned', 0, 0],
      ]);
      expect(typeof listed.sprints[0]!.daysLeft).toBe('number');
      expect(listed.sprints[1]!.daysLeft).toBeUndefined();
      expect(listed.velocity.completedSprints).toBe(0);
      const done = await call<{
        name: string;
        stats: { total: number; done: number };
        moved: number;
        toSprint: string | null;
      }>('complete_sprint', { projectId, agentId, openTasks: 'backlog' });
      expect(done).toMatchObject({ name: 'S1', moved: 1, toSprint: null, stats: { total: 2, done: 1 } });
      expect(await titles({ sprint: 'none' })).toEqual(['A', 'C']);
      expect(
        (await call<{ velocity: { completedSprints: number } }>('list_sprints', { projectId })).velocity
          .completedSprints,
      ).toBe(1);
      // update_task: plan into a planned sprint by name, back to the backlog with null.
      expect((await updateTask<TaskDetail>({ taskId: a.id, agentId, sprint: 's2' })).sprintId).toBeTruthy();
      expect('sprintId' in (await updateTask<TaskDetail>({ taskId: a.id, agentId, sprint: null }))).toBe(false);
      // Errors come back as isError results.
      expect(
        (
          (await client.callTool({
            name: 'complete_sprint',
            arguments: { projectId, agentId, openTasks: 'move' },
          })) as CallToolResult
        ).isError,
      ).toBe(true);
    });

    it('register_agent returns milestones', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 'm2', project: 'ms-b' });
      expect(first.milestones).toEqual([]);
      await call('set_milestone', { projectId: first.projectId, name: 'zeta' });
      await call('set_milestone', { projectId: first.projectId, name: 'Alpha' });
      const again = await call<RegisterAgentResult>('register_agent', { name: 'm2', project: 'ms-b' });
      expect(RegisterAgentResultSchema.parse(again).milestones).toEqual(['Alpha', 'zeta']);
    });

    it('unknown milestone names return isError listing the available ones', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'm3', project: 'ms-c' });
      expect(await errorText('create_task', { projectId, agentId, title: 'X', milestone: 'nope' })).toBe(
        'Milestone not found: nope (none defined)',
      );
      await call('set_milestone', { projectId, agentId, name: 'v1.0' });
      expect(await errorText('list_tasks', { compact: false, projectId, milestone: 'nope' })).toBe(
        'Milestone not found: nope (available: v1.0)',
      );
      expect(await errorText('delete_milestone', { projectId, agentId, name: 'nope' })).toBe(
        'Milestone not found: nope (available: v1.0)',
      );
      expect(await errorText('set_milestone', { projectId, agentId, name: 'x', dueDate: 'soon' })).toMatch(
        /Invalid input|validation/,
      );
      expect(await errorText('list_milestones', { projectId: 'nope' })).toBe('Project not found: nope');
    });
  });

  describe('schedules', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type ScheduleResult = {
      name: string;
      cron: string;
      timezone: string;
      title: string;
      template: string | null;
      milestone: string | null;
      enabled: boolean;
      nextRunAt: string | null;
      created?: boolean;
    };

    it('set_schedule creates and updates by name, list_schedules lists, delete_schedule deletes', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 's1',
        project: 'sch-a',
      });
      await call('set_template', { projectId, agentId, name: 'chore', subtasks: ['Update', 'Test'] });
      await call('set_milestone', { projectId, agentId, name: 'Q4' });
      const created = await call<ScheduleResult>('set_schedule', {
        projectId,
        agentId,
        name: 'Deps',
        cron: '0 9 * * 1',
        timezone: 'Europe/Warsaw',
        title: 'Dependency update',
        template: 'CHORE',
        milestone: 'q4',
      });
      expect(created).toMatchObject({
        name: 'Deps',
        cron: '0 9 * * 1',
        timezone: 'Europe/Warsaw',
        title: 'Dependency update',
        template: 'chore',
        milestone: 'Q4',
        enabled: true,
        created: true,
      });
      expect(created.nextRunAt).not.toBeNull();
      const paused = await call<ScheduleResult>('set_schedule', {
        projectId,
        agentId,
        name: 'deps',
        enabled: false,
        template: null,
      });
      expect(paused).toMatchObject({
        name: 'Deps',
        enabled: false,
        template: null,
        milestone: 'Q4',
        nextRunAt: null,
        created: false,
      });
      const listed = await call<{ schedules: ScheduleResult[] }>('list_schedules', { projectId, agentId });
      expect(listed.schedules.map((s) => [s.name, s.enabled])).toEqual([['Deps', false]]);
      expect(await call('delete_schedule', { projectId, agentId, name: 'DEPS' })).toEqual({ deleted: 'Deps' });
      expect((await call<{ schedules: unknown[] }>('list_schedules', { projectId })).schedules).toEqual([]);
      const acts = services.activity.listForProject(projectId, 30).filter((x) => x.type.startsWith('schedule.'));
      expect(acts.map((x) => [x.type, x.agentName])).toEqual([
        ['schedule.deleted', 's1'],
        ['schedule.updated', 's1'],
        ['schedule.created', 's1'],
      ]);
      expect(events).toContainEqual({ type: 'schedule.changed', projectId });
    });

    it('set_schedule sets labels and canonicalises the zone; run_schedule runs by name', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 's3',
        project: 'sch-c',
      });
      await call('set_label', { projectId, agentId, name: 'chore' });
      const made = await call<
        ScheduleResult & { labels: string[]; consecutiveFailures: number; lastError: string | null }
      >('set_schedule', {
        projectId,
        agentId,
        name: 'Deps',
        cron: '0 9 * * 1',
        timezone: 'europe/warsaw',
        title: 'Dependency update',
        labels: ['CHORE'],
        enabled: false,
      });
      expect(made).toMatchObject({
        timezone: 'Europe/Warsaw',
        labels: ['chore'],
        consecutiveFailures: 0,
        lastError: null,
      });
      const ran = await call<{
        name: string;
        taskId: string;
        title: string;
        lastRunAt: string;
        nextRunAt: string | null;
      }>('run_schedule', {
        projectId,
        agentId,
        name: 'deps',
      });
      expect(ran).toMatchObject({
        name: 'Deps',
        title: expect.stringMatching(/^Dependency update \d{4}-\d{2}-\d{2}$/),
        nextRunAt: null,
      });
      const task = services.tasks.mustGet(ran.taskId);
      expect(task.labels.map((l) => l.name)).toEqual(['chore']);
      expect(task.activity.find((a) => a.type === 'task.created')).toMatchObject({
        agentName: 's3',
        payload: { scheduleRun: 'manual' },
      });
      expect(await errorText('run_schedule', { projectId, agentId, name: 'nope' })).toBe(
        'Schedule not found: nope (available: Deps)',
      );
      expect(await errorText('set_schedule', { projectId, agentId, name: 'Deps', labels: ['nope'] })).toBe(
        'Label not found: nope (available: chore)',
      );
    });

    it('rejects a new schedule without cron / title, a bad cron or time zone, and unknown names', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 's2',
        project: 'sch-b',
      });
      expect(await errorText('set_schedule', { projectId, agentId, name: 'x', title: 'X' })).toBe(
        'Schedule not found: x; creating it needs cron and title',
      );
      expect(
        await errorText('set_schedule', { projectId, agentId, name: 'x', title: 'X', cron: '0 25 * * *' }),
      ).toMatch(/hour/);
      expect(
        await errorText('set_schedule', { projectId, agentId, name: 'x', title: 'X', cron: '0 0 30 2 *' }),
      ).toMatch(/never fires/);
      expect(
        await errorText('set_schedule', {
          projectId,
          agentId,
          name: 'x',
          title: 'X',
          cron: '@daily',
          timezone: 'Mars/Base',
        }),
      ).toMatch(/Unknown time zone/);
      expect(
        await errorText('set_schedule', {
          projectId,
          agentId,
          name: 'x',
          title: 'X',
          cron: '@daily',
          template: 'nope',
        }),
      ).toBe('Template not found: nope (none defined)');
      expect(await errorText('delete_schedule', { projectId, agentId, name: 'nope' })).toBe(
        'Schedule not found: nope (none defined)',
      );
      expect(await errorText('list_schedules', { projectId: 'nope' })).toBe('Project not found: nope');
    });
  });

  describe('decisions', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Listed = { decisions: Array<Record<string, unknown>> };

    it('propose_decision numbers proposals; list_decisions filters; register_agent shows only accepted ones', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'd1',
        project: 'dec-a',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Storage' });
      expect(
        await call('propose_decision', {
          projectId,
          agentId,
          title: 'Use SQLite',
          context: 'One process, local data',
          decision: 'SQLite in WAL mode',
          consequences: 'No server DB',
          taskId: t.id,
        }),
      ).toMatchObject({ number: 1, status: 'proposed' });
      const second = await call<{ decisionId: string; number: number }>('propose_decision', {
        projectId,
        agentId,
        title: 'Use Hono',
        decision: 'Hono',
      });
      expect(second.number).toBe(2);
      expect(
        (await call<RegisterAgentResult>('register_agent', { name: 'd1', project: 'dec-a' })).decisions,
      ).toBeNull();

      const first = services.decisions.list(projectId)[0]!;
      services.decisions.update(first.id, { status: 'accepted' });
      const replacement = await call<{ number: number }>('propose_decision', {
        projectId,
        agentId,
        title: 'Use Postgres',
        decision: 'Postgres',
        supersedes: 1,
      });
      services.decisions.update(services.decisions.list(projectId)[2]!.id, { status: 'accepted' });

      const all = await call<Listed>('list_decisions', { projectId, agentId });
      expect(all.decisions.map((d) => [d.number, d.status, d.supersedes, d.supersededBy])).toEqual([
        [1, 'superseded', null, replacement.number],
        [2, 'proposed', null, null],
        [3, 'accepted', 1, null],
      ]);
      expect(all.decisions[0]).toMatchObject({
        context: 'One process, local data',
        consequences: 'No server DB',
        taskId: t.id,
        agentName: 'd1',
        userName: null,
      });
      expect(
        (await call<Listed>('list_decisions', { projectId, status: 'proposed' })).decisions.map((d) => d.title),
      ).toEqual(['Use Hono']);

      const reg = RegisterAgentResultSchema.parse(await call('register_agent', { name: 'd1', project: 'dec-a' }));
      expect(reg.decisions).toEqual({ text: 'ADR-3 Use Postgres: Postgres', truncated: false, count: 1 });
      const acts = services.activity.listForProject(projectId, 30).filter((x) => x.type.startsWith('decision.'));
      expect(acts.map((x) => x.type)).toEqual([
        'decision.superseded',
        'decision.accepted',
        'decision.proposed',
        'decision.accepted',
        'decision.proposed',
        'decision.proposed',
      ]);
      expect(events).toContainEqual({ type: 'decision.changed', projectId });
    });

    it('vote_decision votes, changes and withdraws; list_decisions shows votes', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'v1',
        project: 'dec-v',
      });
      await call('propose_decision', { projectId, agentId, title: 'x', decision: 'y' });
      expect(await call('vote_decision', { projectId, agentId, number: 1, vote: 'for' })).toMatchObject({
        number: 1,
        status: 'proposed',
        votes: { for: 1, against: 0, mine: 'for' },
      });
      expect(await call('vote_decision', { projectId, agentId, number: 1, vote: 'against' })).toMatchObject({
        votes: { for: 0, against: 1, mine: 'against' },
      });
      expect((await call<Listed>('list_decisions', { projectId, agentId })).decisions[0]!.votes).toEqual({
        for: 0,
        against: 1,
        mine: 'against',
      });
      expect((await call<Listed>('list_decisions', { projectId })).decisions[0]!.votes).toEqual({
        for: 0,
        against: 1,
        mine: null,
      });
      expect(await call('vote_decision', { projectId, agentId, number: 1, vote: 'none' })).toMatchObject({
        votes: { for: 0, against: 0, mine: null },
      });
      expect(await errorText('vote_decision', { projectId, agentId, number: 9, vote: 'for' })).toBe(
        'Decision not found: ADR-9',
      );
      services.decisions.update(services.decisions.list(projectId)[0]!.id, { status: 'accepted' });
      expect(await errorText('vote_decision', { projectId, agentId, number: 1, vote: 'for' })).toContain(
        'only a proposed decision',
      );
    });

    it('invalid proposals return isError', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'd2',
        project: 'dec-b',
      });
      expect(
        await errorText('propose_decision', { projectId, agentId, title: 'x', decision: 'y', supersedes: 4 }),
      ).toBe('Decision not found: ADR-4');
      await call('propose_decision', { projectId, agentId, title: 'x', decision: 'y' });
      expect(
        await errorText('propose_decision', { projectId, agentId, title: 'z', decision: 'y', supersedes: 1 }),
      ).toBe('ADR-1 is proposed; only an accepted decision can be superseded');
      expect(
        await errorText('propose_decision', { projectId, agentId, title: 'x', decision: 'y', taskId: 'nope' }),
      ).toBe('Task not found: nope');
      expect(await errorText('propose_decision', { projectId, agentId, title: '', decision: 'y' })).toMatch(
        /Invalid input|validation/,
      );
      expect(await errorText('list_decisions', { projectId: 'nope' })).toBe('Project not found: nope');
    });
  });

  describe('recall', () => {
    type Hit = {
      kind: string;
      taskKey: string | null;
      taskId: string | null;
      title: string;
      snippet: string;
      context?: Record<string, string | number>;
    };
    type Recalled = { mode: string; hits: Hit[] };

    it('finds tasks and handoffs by keyword (fts), with handoff context, no control marks, kinds and limit', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'rc1',
        project: 'recall-a',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Quokkaflux pipeline' });
      await call('claim_task', { taskId: t.id, agentId });
      await call('update_task', {
        taskId: t.id,
        agentId,
        status: 'done',
        summary: { changed: 'Rebuilt the quokkaflux importer', remaining: 'monitor quokkaflux lag' },
      });
      await call('propose_decision', {
        projectId,
        agentId,
        title: 'Quokkaflux queue choice',
        decision: 'Use a table as the quokkaflux queue',
      });
      for (let i = 0; i < 3; i++) await call('create_task', { projectId, agentId, title: `Quokkaflux extra ${i}` });

      const all = await call<Recalled>('recall', { query: 'quokkaflux', projectId, agentId, limit: 20 });
      expect(all.mode).toBe('fts');
      expect(all.hits.map((h) => h.kind)).toEqual(expect.arrayContaining(['task', 'handoff', 'decision']));
      const blob = JSON.stringify(all.hits);
      expect(blob).not.toMatch(/[\u0002\u0003]/);
      expect(blob).toContain('**');
      const handoff = all.hits.find((h) => h.kind === 'handoff')!;
      expect(handoff).toMatchObject({
        taskId: t.id,
        context: { changed: 'Rebuilt the quokkaflux importer', remaining: 'monitor quokkaflux lag' },
      });
      expect(handoff.taskKey).toMatch(/-\d+$/);
      expect(all.hits.find((h) => h.kind === 'decision')?.context).toMatchObject({
        number: 1,
        status: 'proposed',
        decision: 'Use a table as the quokkaflux queue',
      });

      const onlyHandoffs = await call<Recalled>('recall', { query: 'quokkaflux', kinds: ['handoff'] });
      expect(onlyHandoffs.hits.length).toBeGreaterThan(0);
      expect(onlyHandoffs.hits.every((h) => h.kind === 'handoff')).toBe(true);
      expect((await call<Recalled>('recall', { query: 'quokkaflux', projectId, limit: 2 })).hits).toHaveLength(2);
      expect((await call<Recalled>('recall', { query: 'zzznomatchzzz' })).hits).toEqual([]);
    });

    it('asks for a query vector (hybrid, falls back to fts) and rejects bad input', async () => {
      const spy = vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
      await call('recall', { query: 'anything' });
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      const res = (await client.callTool({ name: 'recall', arguments: { query: 'x', limit: 99 } })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect((await call<Recalled>('recall', { query: 'x', projectId: 'nope' })).hits).toEqual([]);
    });
  });

  describe('custom fields', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Named = TaskDetail & { fields?: Record<string, unknown> };

    it('define_field / list_fields / fields on create_task, update_task, set_field; named results, lists omit fields', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 'f1', project: 'fld-a' });
      expect(first.fields).toBeUndefined();
      const { projectId, agentId } = first;
      expect(
        await call('define_field', {
          projectId,
          agentId,
          name: 'Area',
          type: 'choice',
          options: ['web', 'api'],
          onCard: true,
        }),
      ).toEqual({
        name: 'Area',
        type: 'choice',
        options: ['web', 'api'],
        created: true,
      });
      expect(await call('define_field', { projectId, agentId, name: 'area', options: ['cli'] })).toEqual({
        name: 'Area',
        type: 'choice',
        options: ['web', 'api', 'cli'],
        created: false,
      });
      await call('define_field', { projectId, agentId, name: 'Points', type: 'number' });
      expect(await errorText('define_field', { projectId, agentId, name: 'Points', type: 'text' })).toMatch(/number/);
      expect(await errorText('define_field', { projectId, agentId, name: 'New' })).toMatch(/type is required/);
      const listed = await call<{ fields: Array<Record<string, unknown>> }>('list_fields', { projectId, agentId });
      expect(listed.fields).toEqual([
        {
          name: 'Area',
          type: 'choice',
          required: false,
          onCard: true,
          inList: false,
          filterable: false,
          options: ['web', 'api', 'cli'],
        },
        { name: 'Points', type: 'number', required: false, onCard: false, inList: false, filterable: false },
      ]);
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'f1', project: 'fld-a' });
      expect(reg.fields).toEqual([
        { name: 'Area', type: 'choice', required: false, options: ['web', 'api', 'cli'] },
        { name: 'Points', type: 'number', required: false },
      ]);

      const a = await call<Named>('create_task', {
        projectId,
        agentId,
        title: 'A',
        fields: { area: 'API', Points: 3 },
      });
      expect(a.fields).toEqual({ Area: 'api', Points: 3 });
      const bare = await call<Named>('create_task', { projectId, agentId, title: 'B' });
      expect(bare.fields).toBeUndefined();
      expect((await call<Named>('get_task', { taskId: a.id })).fields).toEqual({ Area: 'api', Points: 3 });
      const set = await call<Named>('set_field', { taskId: bare.id, agentId, name: 'AREA', value: 'cli' });
      expect(set.fields).toEqual({ Area: 'cli' });
      expect((await updateTask<Named>({ taskId: bare.id, agentId, fields: { Points: 5 } })).fields).toEqual({
        Area: 'cli',
        Points: 5,
      });
      expect((await call<Named>('set_field', { taskId: bare.id, agentId, name: 'Area', value: null })).fields).toEqual({
        Points: 5,
      });
      expect(await errorText('set_field', { taskId: bare.id, agentId, name: 'Nope', value: 1 })).toMatch(
        /available: Area, Points/,
      );
      expect(await errorText('set_field', { taskId: bare.id, agentId, name: 'Points', value: 'x' })).toMatch(/Points/);

      const bulk = await call<{ tasks: Array<{ id: string }> }>('create_tasks', {
        projectId,
        agentId,
        tasks: [{ title: 'C', fields: { Area: 'web' } }],
      });
      expect((await call<Named>('get_task', { taskId: bulk.tasks[0]!.id })).fields).toEqual({ Area: 'web' });

      const items = (await call<{ tasks: Array<Record<string, unknown>> }>('list_tasks', { compact: false, projectId }))
        .tasks;
      expect(items.length).toBe(3);
      for (const t of items) expect(t).not.toHaveProperty('fields');
    });

    it('list_tasks fields filters by field and option names (ANDed), errors name the problem', async () => {
      const { projectId, agentId } = await call<RegisterAgentResult>('register_agent', {
        name: 'f3',
        project: 'fld-c',
      });
      await call('define_field', { projectId, agentId, name: 'Area', type: 'choice', options: ['web', 'api', 'cli'] });
      await call('define_field', { projectId, agentId, name: 'Points', type: 'number' });
      await call('define_field', { projectId, agentId, name: 'Note', type: 'text' });
      const mk = (title: string, fields?: Record<string, unknown>) =>
        call<Named>('create_task', { projectId, agentId, title, fields });
      await mk('A', { Area: 'web', Points: 3 });
      await mk('B', { Area: 'api', Points: 8 });
      await mk('C');
      const titles = async (fields: Record<string, unknown>) =>
        (await call<{ tasks: Array<{ title: string }> }>('list_tasks', { compact: false, projectId, fields })).tasks
          .map((t) => t.title)
          .sort();
      expect(await titles({ area: ['WEB', 'cli'] })).toEqual(['A']);
      expect(await titles({ Area: 'any' })).toEqual(['A', 'B']);
      expect(await titles({ Area: 'none' })).toEqual(['C']);
      expect(await titles({ Points: '5..' })).toEqual(['B']);
      expect(await titles({ Points: 3 })).toEqual(['A']);
      expect(await titles({ Area: 'api', Points: '..5' })).toEqual([]);
      expect(await errorText('list_tasks', { compact: false, projectId, fields: { Nope: 'any' } })).toMatch(
        /Field not found: Nope/,
      );
      expect(await errorText('list_tasks', { compact: false, projectId, fields: { Area: 'zzz' } })).toMatch(
        /Field Area: unknown option "zzz" \(options: web, api, cli\)/,
      );
      expect(await errorText('list_tasks', { compact: false, projectId, fields: { Note: 'x' } })).toMatch(
        /Note \(text\)/,
      );
    });

    it('a required field missing on create_task is an error listing it', async () => {
      const { projectId, agentId } = await call<RegisterAgentResult>('register_agent', {
        name: 'f2',
        project: 'fld-b',
      });
      await call('define_field', {
        projectId,
        agentId,
        name: 'Team',
        type: 'choice',
        options: ['x', 'y'],
        required: true,
      });
      expect(await errorText('create_task', { projectId, agentId, title: 'T' })).toMatch(
        /Required fields missing: Team \(choice: x, y\)/,
      );
      const t = await call<Named>('create_task', { projectId, agentId, title: 'T', fields: { Team: 'y' } });
      expect(t.fields).toEqual({ Team: 'y' });
    });
  });

  describe('app types', () => {
    type Typed = TaskDetail & { appType?: { name: string; color: string; inheritedFrom: string | null } };

    it('set / list / delete app types; tasks and milestones take names; list_tasks filters the effective type', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 'at1', project: 'apptype-a' });
      expect(first).not.toHaveProperty('appTypes');
      const { agentId, projectId } = first;
      expect(await call('set_app_type', { projectId, agentId, name: 'UI' })).toEqual({
        name: 'UI',
        color: 'gray',
        created: true,
      });
      expect(await call('set_app_type', { projectId, agentId, name: 'ui', color: 'blue' })).toEqual({
        name: 'UI',
        color: 'blue',
        created: false,
      });
      await call('set_app_type', { projectId, agentId, name: 'Server' });
      const again = await call<RegisterAgentResult>('register_agent', { name: 'at1', project: 'apptype-a' });
      expect(RegisterAgentResultSchema.parse(again).appTypes).toEqual(['Server', 'UI']);
      expect(await call('set_milestone', { projectId, agentId, name: 'M1', appType: 'server' })).toMatchObject({
        name: 'M1',
        appType: 'Server',
        created: true,
      });
      const own = await call<Typed>('create_task', { projectId, agentId, title: 'Own', appType: 'UI' });
      expect(own.appType).toMatchObject({ name: 'UI', color: 'blue', inheritedFrom: null });
      const inMs = await call<Typed>('create_task', { projectId, agentId, title: 'InMs', milestone: 'M1' });
      expect(inMs.appType).toMatchObject({ name: 'Server', inheritedFrom: 'milestone' });
      const plain = await call<Typed>('create_task', { projectId, agentId, title: 'Plain' });
      expect(plain).not.toHaveProperty('appType');
      const titles = async (appType: string) =>
        (await call<{ tasks: Array<{ title: string; appType?: string }> }>('list_tasks', { projectId, appType })).tasks;
      expect(await titles('server')).toEqual([expect.objectContaining({ title: 'InMs', appType: 'Server' })]);
      expect((await titles('none')).map((t) => t.title)).toEqual(['Plain']);
      expect((await updateTask<Typed>({ taskId: own.id, agentId, appType: null })).appType).toBeUndefined();
      expect((await call<{ appTypes: unknown[] }>('list_app_types', { projectId, agentId })).appTypes).toEqual([
        { name: 'Server', color: 'gray', taskCount: 0, milestoneCount: 1 },
        { name: 'UI', color: 'blue', taskCount: 0, milestoneCount: 0 },
      ]);
      expect(await call('delete_app_type', { projectId, agentId, name: 'SERVER' })).toEqual({ deleted: 'Server' });
      expect(await call<Typed>('get_task', { taskId: inMs.id })).not.toHaveProperty('appType');
      expect(events).toContainEqual({ type: 'app_type.changed', projectId });
    });
  });

  describe('labels', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Listed = { labels: Array<{ name: string; color: string; taskCount: number }> };
    type WithLabels = TaskDetail & { labels: Array<{ id: string; name: string; color: string }> };

    it('set_label upserts, create_task / update_task take names, list_tasks filters, delete_label detaches', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l1',
        project: 'lbl-a',
      });
      expect(await call('set_label', { projectId, agentId, name: 'bug' })).toEqual({
        name: 'bug',
        color: 'gray',
        created: true,
      });
      expect(await call('set_label', { projectId, agentId, name: 'BUG', color: 'red' })).toEqual({
        name: 'bug',
        color: 'red',
        created: false,
      });
      expect(await call('set_label', { projectId, agentId, name: 'Frontend' })).toEqual({
        name: 'Frontend',
        color: 'gray',
        created: true,
      });
      const a = await call<WithLabels>('create_task', { projectId, agentId, title: 'A', labels: ['frontend', 'Bug'] });
      expect(a.labels.map((l) => [l.name, l.color])).toEqual([
        ['bug', 'red'],
        ['Frontend', 'gray'],
      ]);
      expect(a.activity.find((x) => x.type === 'task.created')?.payload).toMatchObject({ labels: ['Frontend', 'bug'] });
      const b = await call<WithLabels>('create_task', { projectId, agentId, title: 'B' });
      const updated = await updateTask<WithLabels>({ taskId: b.id, agentId, labels: ['bug'] });
      expect(updated.labels.map((l) => l.name)).toEqual(['bug']);
      const bFull = await call<WithLabels>('get_task', { view: 'full', taskId: b.id });
      expect(bFull.activity.find((x) => x.type === 'task.updated')?.payload).toEqual({
        changed: ['labels'],
        labels: { added: ['bug'], removed: [] },
      });
      const titles = async (args: Record<string, unknown>) =>
        (
          await call<{ tasks: Array<{ title: string }> }>('list_tasks', { compact: false, projectId, ...args })
        ).tasks.map((t) => t.title);
      expect(await titles({ label: 'BUG' })).toEqual(['A', 'B']);
      expect(await titles({ label: 'frontend' })).toEqual(['A']);
      await call('create_task', { projectId, agentId, title: 'C' });
      expect(await titles({ label: 'None' })).toEqual(['C']);
      expect((await call<Listed>('list_labels', { projectId, agentId })).labels).toEqual([
        { name: 'bug', color: 'red', taskCount: 2 },
        { name: 'Frontend', color: 'gray', taskCount: 1 },
      ]);
      expect((await updateTask<WithLabels>({ taskId: a.id, agentId, labels: [] })).labels).toEqual([]);
      expect(await call('delete_label', { projectId, agentId, name: 'BUG' })).toEqual({ deleted: 'bug' });
      expect((await call<WithLabels>('get_task', { taskId: b.id })).labels).toEqual([]);
      const acts = services.activity.listForProject(projectId, 30).filter((x) => x.type.startsWith('label.'));
      expect(acts.map((x) => [x.type, x.agentName])).toEqual([
        ['label.deleted', 'l1'],
        ['label.created', 'l1'],
        ['label.updated', 'l1'],
        ['label.created', 'l1'],
      ]);
      expect(events).toContainEqual({ type: 'label.changed', projectId });
    });

    it('register_agent returns label names; set_template takes labels and create_task applies them', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 'l2', project: 'lbl-b' });
      expect(first.labels).toEqual([]);
      const { projectId, agentId } = first;
      await call('set_label', { projectId, name: 'zeta', color: 'teal' });
      await call('set_label', { projectId, name: 'Alpha' });
      const again = await call<RegisterAgentResult>('register_agent', { name: 'l2', project: 'lbl-b' });
      expect(RegisterAgentResultSchema.parse(again).labels).toEqual(['Alpha', 'zeta']);
      expect(
        await call('set_template', { projectId, agentId, name: 'bugfix', subtasks: ['Fix'], labels: ['ZETA'] }),
      ).toEqual({
        name: 'bugfix',
        subtasks: ['Fix'],
        steps: [{ title: 'Fix', estimate: null, model: null }],
        labels: ['zeta'],
        taskDescription: null,
        criteria: [],
        priority: null,
        estimate: null,
        params: [],
        verification: [],
        created: true,
      });
      const t = await call<WithLabels>('create_task', {
        projectId,
        agentId,
        title: 'T',
        template: 'bugfix',
        labels: ['alpha'],
      });
      expect(t.labels.map((l) => l.name)).toEqual(['Alpha', 'zeta']);
    });

    it('set_template stores task fields (keep on omit, clear with null); list_templates omits unset ones; create_task fills from them', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'tf1',
        project: 'tpl-fields',
      });
      const full = {
        taskDescription: 'Std body',
        criteria: ['Tests pass', 'Docs updated'],
        priority: 'p1',
        estimate: 'M',
      };
      expect(await call('set_template', { projectId, agentId, name: 'rich', subtasks: ['Do'], ...full })).toMatchObject(
        { ...full, created: true },
      );
      // omitted keeps
      expect(await call('set_template', { projectId, agentId, name: 'rich', subtasks: ['Do', 'More'] })).toMatchObject({
        ...full,
        created: false,
      });
      await call('set_template', { projectId, agentId, name: 'plain', subtasks: ['x'] });
      type L = { templates: Array<Record<string, unknown>> };
      const listed = await call<L>('list_templates', { projectId });
      expect(listed.templates.find((t) => t.name === 'plain')).toEqual({
        name: 'plain',
        description: null,
        subtasks: ['x'],
        labels: [],
      });
      expect(listed.templates.find((t) => t.name === 'rich')).toEqual({
        name: 'rich',
        description: null,
        subtasks: ['Do', 'More'],
        labels: [],
        ...full,
      });
      const task = await call<TaskDetail & { priority: string; estimate: unknown; description: string | null }>(
        'create_task',
        {
          projectId,
          agentId,
          title: 'From rich',
          template: 'rich',
        },
      );
      expect(task.description).toBe('Std body');
      expect(task.priority).toBe('p1');
      expect(task.estimate).toBe('M');
      const withCriteria = await call<{ criteria: Array<{ text: string }> }>('get_task', { taskId: task.id, agentId });
      expect(withCriteria.criteria.map((c) => c.text)).toEqual(['Tests pass', 'Docs updated']);
      // clear with null / []
      expect(
        await call('set_template', {
          projectId,
          agentId,
          name: 'rich',
          subtasks: ['Do'],
          taskDescription: null,
          criteria: [],
          priority: null,
          estimate: null,
        }),
      ).toMatchObject({ taskDescription: null, criteria: [], priority: null, estimate: null });
      expect((await call<L>('list_templates', { projectId })).templates.find((t) => t.name === 'rich')).toEqual({
        name: 'rich',
        description: null,
        subtasks: ['Do'],
        labels: [],
      });
    });

    it('unknown label names return isError listing the available ones', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'l3',
        project: 'lbl-c',
      });
      expect(await errorText('create_task', { projectId, agentId, title: 'X', labels: ['nope'] })).toBe(
        'Label not found: nope (none defined)',
      );
      await call('set_label', { projectId, agentId, name: 'bug' });
      expect(await errorText('list_tasks', { compact: false, projectId, label: 'nope' })).toBe(
        'Label not found: nope (available: bug)',
      );
      expect(await errorText('delete_label', { projectId, agentId, name: 'nope' })).toBe(
        'Label not found: nope (available: bug)',
      );
      expect(
        await errorText('set_template', { projectId, agentId, name: 't', subtasks: ['a'], labels: ['nope'] }),
      ).toBe('Label not found: nope (available: bug)');
      expect(await errorText('set_label', { projectId, agentId, name: 'x', color: 'mauve' })).toMatch(
        /Invalid input|validation/,
      );
      expect(await errorText('list_labels', { projectId: 'nope' })).toBe('Project not found: nope');
      expect((await call<{ tasks: unknown[] }>('list_tasks', { compact: false, projectId })).tasks).toEqual([]);
    });
  });

  describe('project notes', () => {
    type SetResult = { projectId: string; version: number; length: number; truncatedInRegister: boolean };
    const isErrorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
      return (res.content[0] as { text: string }).text;
    };

    it('project notes round-trip: set replace, append, get, register_agent shows short form', async () => {
      const first = await call<RegisterAgentResult>('register_agent', { name: 'n1', project: 'notes-a' });
      expect(first.projectNotes).toBeNull();
      const { agentId, projectId } = first;
      expect(await call<SetResult>('set_project_notes', { projectId, agentId, text: 'Use pnpm.' })).toEqual({
        projectId,
        version: 1,
        length: 9,
        truncatedInRegister: false,
      });
      const appended = await call<SetResult>('set_project_notes', {
        projectId,
        agentId,
        text: 'No default exports.',
        mode: 'append',
      });
      expect(appended).toMatchObject({ version: 2, length: 'Use pnpm.\n\nNo default exports.'.length });
      expect(await call('get_project_notes', { projectId, agentId })).toMatchObject({
        projectId,
        notes: 'Use pnpm.\n\nNo default exports.',
        version: 2,
        updatedByName: 'n1',
      });
      const again = await call<RegisterAgentResult>('register_agent', { name: 'n2', project: 'notes-a' });
      expect(RegisterAgentResultSchema.parse(again).projectNotes).toEqual({
        text: 'Use pnpm.\n\nNo default exports.',
        truncated: false,
        version: 2,
      });
      const long = await call<SetResult>('set_project_notes', {
        projectId,
        agentId,
        text: 'x'.repeat(2000),
        baseVersion: 2,
      });
      expect(long).toMatchObject({ version: 3, length: 2000, truncatedInRegister: true });
      const third = await call<RegisterAgentResult>('register_agent', { name: 'n3', project: 'notes-a' });
      expect(third.projectNotes).toEqual({ text: 'x'.repeat(1500), truncated: true, version: 3 });
      const activity = services.activity.listForProject(projectId, 5);
      expect(activity.find((a) => a.type === 'project.notes_updated')).toMatchObject({ agentName: 'n1', taskId: null });
    });

    it('set_project_notes: truncatedInRegister follows the budget shared with the accepted decisions', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'n4',
        project: 'notes-shared-budget',
      });
      const notes = 'y'.repeat(1495); // fits PROJECT_NOTES_SHORT_MAX alone
      expect(await call<SetResult>('set_project_notes', { projectId, agentId, text: notes })).toMatchObject({
        version: 1,
        truncatedInRegister: false,
      });
      services.decisions.create(projectId, {
        title: 'Use pnpm',
        decision: 'Always pnpm, never npm.',
        status: 'accepted',
      });
      const r = await call<SetResult>('set_project_notes', { projectId, agentId, text: notes, baseVersion: 1 });
      expect(r).toMatchObject({ version: 1, truncatedInRegister: true }); // identical replace is a no-op, still reports the register cut
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'n5', project: 'notes-shared-budget' });
      expect(reg.projectNotes!.truncated).toBe(true);
      expect(reg.projectNotes!.text.length + reg.decisions!.text.length).toBeLessThanOrEqual(1500);
    });

    it('set_project_notes returns isError for unknown project, stale baseVersion and over-cap append', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'n4',
        project: 'notes-b',
      });
      expect(await isErrorText('set_project_notes', { projectId: 'nope', agentId, text: 'x' })).toBe(
        'Project not found: nope',
      );
      expect(await isErrorText('get_project_notes', { projectId: 'nope' })).toBe('Project not found: nope');
      await call('set_project_notes', { projectId, agentId, text: 'a'.repeat(9990) });
      expect(await isErrorText('set_project_notes', { projectId, agentId, text: 'b', baseVersion: 0 })).toMatch(
        /changed \(now v1.*get_project_notes/,
      );
      expect(
        await isErrorText('set_project_notes', { projectId, agentId, text: 'b'.repeat(20), mode: 'append' }),
      ).toMatch(/max 10000.*replace/);
      expect(await isErrorText('set_project_notes', { projectId, agentId, text: 'c'.repeat(10001) })).toMatch(
        /Invalid input|validation/,
      );
      expect(await isErrorText('set_project_notes', { projectId, agentId, text: 'c', mode: 'merge' })).toMatch(
        /Invalid input|validation/,
      );
      expect((await call<{ version: number }>('get_project_notes', { projectId })).version).toBe(1);
    });

    it('get_board_review: report of the agent project (or projectId), kinds filter, allowProposals; read-only', async () => {
      type Review = { report: ReviewReport; settings: { allowProposals: boolean } };
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'r1',
        project: 'review-a',
      });
      services.tasks.create({ projectId, title: 'Thin todo' });
      const before = services.activity.listForProject(projectId, 100).length;
      const r = await call<Review>('get_board_review', { agentId });
      expect(ReviewReportSchema.parse(r.report)).toMatchObject({
        project: { id: projectId },
        total: 1,
        counts: { thin_todo: 1 },
      });
      expect(r.settings).toEqual({ allowProposals: false });
      const none = await call<Review>('get_board_review', { projectId, agentId, kinds: ['duplicate_title'] });
      expect(none.report.findings).toEqual({ total: 0, items: [] });
      expect(none.report.total).toBe(1);
      services.review.setSettings(projectId, SetReviewSettingsInput.parse({ enabled: false, allowProposals: true }));
      expect((await call<Review>('get_board_review', { projectId })).settings.allowProposals).toBe(true);
      expect(services.activity.listForProject(projectId, 100).length).toBe(before + 1); // only the settings write
      expect(await isErrorText('get_board_review', { projectId: 'nope' })).toBe('Project not found: nope');
      expect(await isErrorText('get_board_review', {})).toBe('Pass projectId or agentId');
    });
  });

  describe('acceptance criteria', () => {
    type WithCriteria = TaskDetail & { criteriaWarning?: string };
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };

    it('add / update / remove criterion, create_task criteria, lean get_task and list_tasks', async () => {
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'c1', project: 'crit-a' });
      const { projectId, agentId } = reg;
      const created = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'A',
        criteria: ['one', 'two'],
      });
      expect(created.criteria.map((c) => [c.text, c.done])).toEqual([
        ['one', false],
        ['two', false],
      ]);
      expect(Object.keys(created.criteria[0]!).sort()).toEqual(['done', 'id', 'text']);
      const plain = await call<TaskDetail>('create_task', { projectId, agentId, title: 'B' });
      const list = await call<{ tasks: Array<{ id: string; criteriaCounts?: unknown }> }>('list_tasks', {
        compact: false,
        projectId,
        agentId,
      });
      expect(list.tasks.find((t) => t.id === created.id)?.criteriaCounts).toEqual({ total: 2, done: 0 });
      expect(list.tasks.find((t) => t.id === plain.id)).not.toHaveProperty('criteriaCounts');

      const added = await call<{ criteria: Array<{ id: string; text: string; done: boolean }> }>('add_criteria', {
        taskId: created.id,
        agentId,
        texts: ['three'],
      });
      expect(added.criteria).toHaveLength(1);
      const ticked = await call<{ ok: true; taskId: string; criterion: Record<string, unknown>; criteriaOpen: number }>(
        'update_criterion',
        {
          criterionId: added.criteria[0]!.id,
          agentId,
          done: true,
        },
      );
      expect(ticked).toEqual({
        ok: true,
        taskId: created.id,
        criterion: { id: added.criteria[0]!.id, text: 'three', done: true },
        criteriaOpen: 2,
      });
      const got = await call<TaskDetail>('get_task', { taskId: created.id, agentId });
      expect(got.criteria.map((c) => c.done)).toEqual([false, false, true]);
      expect(await call('remove_criterion', { criterionId: added.criteria[0]!.id, agentId })).toEqual({
        removed: added.criteria[0]!.id,
      });
      expect(await errorText('update_criterion', { criterionId: 'nope', agentId, done: true })).toContain('nope');
      // position alone / with done: 1-based target index among the task's criteria, past the end = last
      const first = got.criteria[0]!.id;
      const moved = await call<{ criterion: { id: string }; criteriaOpen: number }>('update_criterion', {
        criterionId: first,
        agentId,
        position: 3,
      });
      expect(moved.criterion.id).toBe(first);
      expect(moved.criteriaOpen).toBe(2);
      expect(
        (await call<TaskDetail>('get_task', { taskId: created.id, agentId })).criteria.map((c) => c.id).at(-1),
      ).toBe(first);
      const both = await call<{ criterion: { done: boolean }; criteriaOpen: number }>('update_criterion', {
        criterionId: first,
        agentId,
        position: 1,
        done: true,
      });
      expect(both.criterion.done).toBe(true);
      expect(both.criteriaOpen).toBe(1);
      expect((await call<TaskDetail>('get_task', { taskId: created.id, agentId })).criteria.map((c) => c.id)[0]).toBe(
        first,
      );
      await call('update_criterion', { criterionId: first, agentId, position: 99 });
      expect(
        (await call<TaskDetail>('get_task', { taskId: created.id, agentId })).criteria.map((c) => c.id).at(-1),
      ).toBe(first);
      expect(await errorText('update_criterion', { criterionId: first, agentId })).toBeTruthy();
    });

    it('update_task done adds criteriaWarning while criteria are unticked and none when all are ticked', async () => {
      const { projectId, agentId } = await call<RegisterAgentResult>('register_agent', {
        name: 'c2',
        project: 'crit-b',
      });
      const task = await call<TaskDetail>('create_task', { projectId, agentId, title: 'A', criteria: ['one', 'two'] });
      const warned = await updateTask<WithCriteria>({ taskId: task.id, agentId, status: 'done' });
      expect(warned.criteriaWarning).toBe(
        '2/2 acceptance criteria not ticked: one; two. Verify them and tick them with update_criterion, or explain in add_note.',
      );
      for (const c of task.criteria) await call('update_criterion', { criterionId: c.id, agentId, done: true });
      const clean = await updateTask<WithCriteria>({ taskId: task.id, agentId, status: 'done' });
      expect(clean.criteriaWarning).toBeUndefined();
    });
  });

  describe('definition of done', () => {
    type WithDod = TaskDetail & {
      definitionOfDone: Array<{ id: string; text: string }>;
      dodWarning?: string;
      hint?: string;
    };
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    const setup = async (project: string) => {
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'd1', project });
      expect(reg.definitionOfDone.map((i) => i.text)).toEqual([
        'Merged to the default branch via PR',
        'Typecheck and tests green on the merged main',
        'No commits left on an unpushed branch',
      ]);
      const p = services.projects.update(reg.projectId, { definitionOfDone: ['Tests pass', 'Docs updated'] });
      const task = await call<TaskDetail>('create_task', {
        projectId: reg.projectId,
        agentId: reg.agentId,
        title: 'X',
      });
      return { ...reg, items: p.definitionOfDone, taskId: task.id };
    };

    it('register_agent and get_task return definitionOfDone', async () => {
      const { projectId, agentId, items, taskId } = await setup('dod-a');
      const again = await call<RegisterAgentResult>('register_agent', { name: 'd1', project: 'dod-a' });
      expect(RegisterAgentResultSchema.parse(again).definitionOfDone).toEqual(items);
      expect(Object.keys(again).slice(-4)).toEqual(['templates', 'milestones', 'labels', 'definitionOfDone']);
      const got = await call<WithDod>('get_task', { taskId, agentId });
      expect(got.definitionOfDone).toEqual(items);
      expect(got.dodCheck).toBeNull();
      expect(projectId).toBeTruthy();
    });

    it('update_task done returns dodWarning when items are unconfirmed and none when all are confirmed', async () => {
      const { agentId, items, taskId } = await setup('dod-b');
      const partial = await updateTask<WithDod>({
        taskId,
        agentId,
        status: 'done',
        dodConfirmed: [items[0]!.id],
      });
      expect(partial.dodCheck?.items.map((i) => i.confirmed)).toEqual([true, false]);
      expect(partial.dodWarning).toBe(
        '1/2 DoD items unconfirmed: Docs updated. Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note.',
      );
      expect(partial.hint).toBeDefined();
      const all = await updateTask<WithDod>({ taskId, agentId, dodConfirmed: items.map((i) => i.id) });
      expect(all.dodWarning).toBeUndefined();
      expect(all.dodCheck?.items.every((i) => i.confirmed)).toBe(true);
      const notes = await updateTask<WithDod>({ taskId, agentId, notes: 'later' });
      expect(notes.dodWarning).toBeUndefined();
    });

    it('update_task with unknown dodConfirmed (or on a non-done task) returns isError', async () => {
      const { agentId, items, taskId } = await setup('dod-c');
      expect(await errorText('update_task', { taskId, agentId, status: 'done', dodConfirmed: ['nope'] })).toBe(
        `Unknown DoD item ids: nope. Current items: ${items.map((i) => `${i.id}=${i.text}`).join('; ')}`,
      );
      expect(await errorText('update_task', { taskId, agentId, dodConfirmed: [items[0]!.id] })).toBe(
        'dodConfirmed only applies when the task is or becomes done',
      );
      expect((await call<TaskDetail>('get_task', { taskId })).status).toBe('todo');
    });

    it('update_task done returns branchWarning naming the commit and branch when a linked commit is off the default branch', async () => {
      const { projectId, agentId, taskId } = await setup('dod-branch');
      services.projects.update(projectId, { githubRepo: 'octo/demo' });
      const onBranch = 'aaaaaaa1111111111111111111111111111111aa';
      const offBranch = '8e43a55bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const original = services.branchCheck;
      const client = {
        getDefaultBranch: async () => 'main',
        isCommitOnBranch: async (_repo: string, _branch: string, sha: string) => sha === onBranch,
      } as unknown as GitHubClient;
      (services as { branchCheck: typeof original }).branchCheck = createBranchCheckService(
        { projects: services.projects },
        client,
        createRateLimitPause(),
      );
      try {
        // not finishing: no check
        const linked = await updateTask<TaskDetail & { branchWarning?: string }>({
          taskId,
          agentId,
          commits: [onBranch, offBranch],
        });
        expect(linked.branchWarning).toBeUndefined();
        const done = await updateTask<TaskDetail & { branchWarning?: string }>({ taskId, agentId, status: 'done' });
        expect(done.branchWarning).toBe(
          '1 linked commit(s) not on the default branch main: 8e43a55 (unpushed or unmerged). Push and merge them, or explain in add_note.',
        );
      } finally {
        (services as { branchCheck: typeof original }).branchCheck = original;
      }
    });
  });

  describe('review gate', () => {
    const errorText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError, name).toBe(true);
      return (res.content[0] as { text: string }).text;
    };

    it('register_agent returns reviewRequired; with the gate agents finish with in_review, done is isError', async () => {
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'rg1', project: 'review-a' });
      expect(reg.reviewRequired).toBe(false);
      const task = await call<TaskDetail>('create_task', {
        projectId: reg.projectId,
        agentId: reg.agentId,
        title: 'X',
      });
      expect(await errorText('update_task', { taskId: task.id, agentId: reg.agentId, status: 'in_review' })).toMatch(
        /no review gate.*set status "done" instead/,
      );

      services.projects.update(reg.projectId, { reviewRequired: true });
      expect(
        (await call<RegisterAgentResult>('register_agent', { name: 'rg1', project: 'review-a' })).reviewRequired,
      ).toBe(true);
      expect(await errorText('update_task', { taskId: task.id, agentId: reg.agentId, status: 'done' })).toMatch(
        /requires review: finish with status "in_review"/,
      );
      // An MCP call without agentId is still an agent.
      expect(await errorText('update_task', { taskId: task.id, status: 'done' })).toMatch(/requires review/);
      const r = await updateTask<TaskDetail>({
        taskId: task.id,
        agentId: reg.agentId,
        status: 'in_review',
        summary: { changed: 'done it', files: [], remaining: '' },
      });
      expect(r.status).toBe('in_review');
      expect(await errorText('claim_task', { taskId: task.id, agentId: reg.agentId })).toMatch(/in review/);
      const again = await call<RegisterAgentResult>('register_agent', { name: 'rg2', project: 'review-a' });
      expect(again.claimableTasks.map((t) => t.id)).not.toContain(task.id);
    });

    it('update_task in_review gets the missing-handoff hint and the dodWarning, like done', async () => {
      type Finished = TaskDetail & { dodWarning?: string; hint?: string };
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'rg3', project: 'review-b' });
      const p = services.projects.update(reg.projectId, {
        reviewRequired: true,
        definitionOfDone: ['Tests pass', 'Docs updated'],
      });
      const items = p.definitionOfDone;
      const task = await call<TaskDetail>('create_task', {
        projectId: reg.projectId,
        agentId: reg.agentId,
        title: 'X',
      });
      const bare = await updateTask<Finished>({
        taskId: task.id,
        agentId: reg.agentId,
        status: 'in_review',
        dodConfirmed: [items[0]!.id],
      });
      expect(bare.status).toBe('in_review');
      expect(bare.hint).toBe(REVIEW_HANDOFF_HINT);
      expect(bare.dodWarning).toBe(
        '1/2 DoD items unconfirmed: Docs updated. Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note.',
      );
      // Confirming the rest on the task in review clears the warning; a handoff clears the hint.
      const all = await updateTask<Finished>({
        taskId: task.id,
        agentId: reg.agentId,
        dodConfirmed: items.map((i) => i.id),
        summary: { changed: 'Built X.', files: [], remaining: '' },
      });
      expect(all.dodWarning).toBeUndefined();
      expect(all.hint).toBeUndefined();
      // Nothing confirmed at all: the warning lists every item.
      const other = await call<TaskDetail>('create_task', {
        projectId: reg.projectId,
        agentId: reg.agentId,
        title: 'Y',
      });
      const none = await updateTask<Finished>({
        taskId: other.id,
        agentId: reg.agentId,
        status: 'in_review',
        summary: { changed: 'Built Y.', files: [], remaining: '' },
      });
      expect(none.hint).toBeUndefined();
      expect(none.dodWarning).toMatch(/^2\/2 DoD items unconfirmed: Tests pass; Docs updated\./);
    });
  });

  describe('slim acks', () => {
    const textOf = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      return (res.content[0] as { text: string }).text;
    };

    it('add_note / add_links / update_criterion answer < 1 KB with the ack shape on a task with 20+ activity entries', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'acks',
        project: 'acks-p',
      });
      const t = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'Busy',
        subtasks: ['s'],
        criteria: ['one', 'two'],
      });
      for (let i = 0; i < 25; i++) services.tasks.addNote(t.id, { text: `padding note ${i} `.repeat(10) });
      expect(
        (await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId })).activity.length,
      ).toBeGreaterThanOrEqual(20);

      const note = await textOf('add_note', { taskId: t.id, agentId, text: 'hello' });
      expect(note.length).toBeLessThan(1024);
      expect(JSON.parse(note)).toEqual({ ok: true, taskId: t.id, noteEntryId: expect.any(String) });
      const subNote = JSON.parse(
        await textOf('add_note', { taskId: t.id, subtaskId: t.subtasks[0]!.id, agentId, text: 'sub' }),
      );
      expect(subNote).toEqual({
        ok: true,
        taskId: t.id,
        noteEntryId: expect.any(String),
        subtaskId: t.subtasks[0]!.id,
      });

      const links = await textOf('add_links', { taskId: t.id, agentId, files: ['a.ts'], commits: ['abc1234'] });
      expect(links.length).toBeLessThan(1024);
      expect(JSON.parse(links)).toEqual({
        ok: true,
        taskId: t.id,
        added: { files: 1, commits: 1 },
        total: { files: 1, commits: 1, prs: 0 },
      });

      const crit = await textOf('update_criterion', { criterionId: t.criteria[0]!.id, agentId, done: true });
      expect(crit.length).toBeLessThan(1024);
      expect(JSON.parse(crit)).toEqual({
        ok: true,
        taskId: t.id,
        criterion: { id: t.criteria[0]!.id, text: 'one', done: true },
        criteriaOpen: 1,
      });
    });

    it('update_task answers {ok, task} (brief) with the summary after a handoff and the warnings top-level', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'upd',
        project: 'upd-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Finish', criteria: ['open one'] });
      services.tasks.addLinks(t.id, { files: ['a.ts'], commits: ['abc1234'] });
      const bare = await call<Record<string, unknown>>('update_task', { taskId: t.id, agentId, status: 'done' });
      // new projects start with the default Definition of Done, so a bare done also warns about it
      expect(Object.keys(bare).sort()).toEqual(['criteriaWarning', 'dodWarning', 'hint', 'ok', 'task'].sort());
      expect(bare.ok).toBe(true);
      expect(bare.hint).toEqual(expect.any(String));
      const handed = await call<{ ok: true; task: Record<string, unknown> }>('update_task', {
        taskId: t.id,
        agentId,
        summary: { changed: 'Did it', remaining: 'nothing' },
      });
      expect(handed.ok).toBe(true);
      expect(handed.task).toMatchObject({ id: t.id, status: 'done', summary: { changed: 'Did it' } });
      for (const k of ['activity', 'notes', 'files', 'commits']) expect(handed.task).not.toHaveProperty(k);
    });
  });

  describe('note entries', () => {
    it('add_note adds one entry per call; task results embed the newest entries with the total', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'entries',
        project: 'entries-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Entries' });
      const noted = await call('add_note', { taskId: t.id, agentId, text: 'first' });
      expect(noted).toEqual({ ok: true, taskId: t.id, noteEntryId: expect.any(String) });
      const first = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId });
      expect(first.noteEntries).toEqual([
        expect.objectContaining({ body: 'first', agentName: 'entries', subtaskId: null }),
      ]);
      expect(first.notes).toBeNull();
      for (let i = 0; i < 24; i++) services.tasks.addNote(t.id, { text: `n${i}` });
      const detail = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId });
      expect(detail.noteEntries).toHaveLength(MCP_TASK_NOTE_ENTRIES_LIMIT);
      expect(detail.noteEntries.at(-1)!.body).toBe('n23');
      expect(detail.noteEntriesTotal).toBe(25);
      expect(services.tasks.get(t.id)!.noteEntries).toHaveLength(25);
    });
  });

  describe('documents', () => {
    const failText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      return (res.content[0] as { text: string }).text;
    };

    it('attach_document / list_documents / get_document round trip; get_task lists metas only', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'docs',
        project: 'docs-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Docs', subtasks: ['a'] });
      const meta = await call<AttachDocumentResult>('attach_document', {
        taskId: t.id,
        agentId,
        name: 'spec.md',
        content: '# Spec',
      });
      expect(meta).toMatchObject({ name: 'spec.md', version: 1, agentName: 'docs', unchanged: false });
      const again = await call<AttachDocumentResult>('attach_document', {
        taskId: t.id,
        agentId,
        name: 'spec.md',
        content: '# Spec',
      });
      expect(again).toMatchObject({ id: meta.id, version: 1, unchanged: true });
      await call('attach_document', { taskId: t.id, agentId, name: 'spec.md', content: '# Spec v2' });
      await call('attach_document', {
        taskId: t.id,
        agentId,
        name: 'step.md',
        content: 'sub',
        subtaskId: t.subtasks[0]!.id,
      });

      const listed = await call<{ documents: DocumentMeta[] }>('list_documents', { taskId: t.id, agentId });
      expect(listed.documents.map((d) => [d.name, d.version])).toEqual([
        ['spec.md', 2],
        ['step.md', 1],
      ]);
      const subOnly = await call<{ documents: DocumentMeta[] }>('list_documents', {
        taskId: t.id,
        subtaskId: t.subtasks[0]!.id,
      });
      expect(subOnly.documents.map((d) => d.name)).toEqual(['step.md']);
      expect(await call<TaskDocument>('get_document', { documentId: meta.id, agentId })).toMatchObject({
        version: 2,
        content: '# Spec v2',
      });
      expect(await call<TaskDocument>('get_document', { documentId: meta.id, version: 1 })).toMatchObject({
        version: 1,
        content: '# Spec',
      });

      const detail = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId });
      expect(detail.documents.map((d) => d.name)).toEqual(['spec.md', 'step.md']);
      expect(detail.documents[0]).not.toHaveProperty('content');
    });

    describe('get_document chunks', () => {
      type Chunk = TaskDocument & { offset: number; totalChars: number; truncated: boolean; nextOffset: number | null };
      const setup = async (content: string) => {
        const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
          name: 'docs-chunk',
          project: 'docs-chunk-p',
        });
        const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Chunks' });
        const meta = services.documents.attach(t.id, { name: 'big.md', content });
        return { agentId, id: meta.id, taskId: t.id };
      };

      it('a small document is one chunk with totalChars and no nextOffset', async () => {
        const { id } = await setup('# Small');
        expect(await call<Chunk>('get_document', { documentId: id })).toMatchObject({
          content: '# Small',
          offset: 0,
          totalChars: 7,
          truncated: false,
          nextOffset: null,
          version: 1,
        });
      });

      it('a document over 60000 chars comes in chunks that concatenate to the original', async () => {
        const content = 'abcdefghij'.repeat(7000);
        const { id } = await setup(content);
        const first = await call<Chunk>('get_document', { documentId: id });
        expect(first.content).toHaveLength(DOCUMENT_GET_MAX_CHARS);
        expect(first).toMatchObject({
          offset: 0,
          totalChars: 70000,
          truncated: true,
          nextOffset: DOCUMENT_GET_MAX_CHARS,
        });
        const second = await call<Chunk>('get_document', { documentId: id, offset: first.nextOffset! });
        expect(second).toMatchObject({ truncated: false, nextOffset: null, offset: DOCUMENT_GET_MAX_CHARS });
        expect(first.content + second.content).toBe(content);
      });

      it('honours maxChars and version with offset; rejects offsets past the end', async () => {
        const { id, taskId } = await setup('0123456789');
        services.documents.attach(taskId, { name: 'big.md', content: 'ABCDEFGHIJKL' });
        expect(await call<Chunk>('get_document', { documentId: id, maxChars: 4, offset: 2, version: 1 })).toMatchObject(
          {
            content: '2345',
            nextOffset: 6,
            truncated: true,
            totalChars: 10,
            version: 1,
          },
        );
        expect(await call<Chunk>('get_document', { documentId: id, maxChars: 5 })).toMatchObject({
          content: 'ABCDE',
          nextOffset: 5,
          version: 2,
        });
        expect(await failText('get_document', { documentId: id, offset: 12 })).toBe(
          'offset 12 is past the end (12 chars)',
        );
        expect(await failText('get_document', { documentId: id, maxChars: DOCUMENT_GET_MAX_CHARS + 1 })).toMatch(
          /Input validation|Invalid input|too big/i,
        );
      });

      it('never splits a surrogate pair at the chunk boundary', async () => {
        const { id } = await setup('ab\u{1F600}cd');
        const first = await call<Chunk>('get_document', { documentId: id, maxChars: 3 });
        expect(first).toMatchObject({ content: 'ab', nextOffset: 2, truncated: true });
        const second = await call<Chunk>('get_document', { documentId: id, maxChars: 1, offset: 2 });
        expect(second).toMatchObject({ content: '\u{1F600}', nextOffset: 4 });
      });
    });

    it('errors: inline content over the cap points to awm-doc.mjs; bad name; unknown task / document', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'docs-err',
        project: 'docs-err-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Docs' });
      const big = { taskId: t.id, agentId, name: 'big.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS + 1) };
      expect(await failText('attach_document', big)).toMatch(/awm-doc\.mjs/);
      expect(await failText('attach_document', { taskId: t.id, agentId, name: '../x.md', content: 'x' })).toMatch(
        /Input validation|Invalid input/,
      );
      expect(await failText('attach_document', { taskId: 'nope', agentId, name: 'a.md', content: 'x' })).toBe(
        'Task not found: nope',
      );
      expect(await failText('get_document', { documentId: 'nope', agentId })).toBe('Document not found: nope');
      expect(await failText('list_documents', { taskId: 'nope', agentId })).toBe('Task not found: nope');
    });
  });

  describe('notes history', () => {
    it('update_task / update_subtask replace notes with unchanged result shapes; the old text is kept server-side', async () => {
      const { tools } = await client.listTools();
      const tool = (name: string) => tools.find((t) => t.name === name);
      expect(tool('update_task')?.description).toContain('notes, files, commits, prs, labels and blockedBy REPLACE');
      expect(tool('update_subtask')?.description).toContain('notes, files, commits REPLACE');
      expect(MCP_GUIDE).toContain('previous text stays in the UI history');
      expect(Object.keys(tool('update_task')?.inputSchema.properties ?? {})).not.toContain('noteVersions');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'hist',
        project: 'hist-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, title: 'History', subtasks: ['a'], agentId });
      await call('update_task', { taskId: t.id, agentId, notes: 'Draft.' });
      await call('add_note', { taskId: t.id, agentId, text: 'progress' });
      const updated = await updateTask<TaskDetail>({ taskId: t.id, agentId, notes: 'Final summary.' });
      expect((await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId })).notes).toBe(
        'Final summary.',
      );
      expect(updated.hasNotes).toBe(true);
      expect(Object.keys(updated)).not.toContain('noteVersions');
      const sub = await call<Record<string, unknown>>('update_subtask', {
        subtaskId: t.subtasks[0]!.id,
        agentId,
        notes: 'x',
      });
      expect(Object.keys(sub)).not.toContain('noteVersions');
      await call('update_subtask', { subtaskId: t.subtasks[0]!.id, agentId, notes: 'y' });

      const [v] = services.noteVersions.list(t.id);
      expect(v).toMatchObject({ agentName: 'hist', subtaskId: null });
      expect(v!.body).toBe('Draft.');
      expect(services.noteVersions.list(t.id, t.subtasks[0]!.id).map((x) => x.body)).toEqual(['x']);
    });
  });

  describe('estimates', () => {
    it('create_task / update_subtask take estimate; results omit estimate and actual time while null', async () => {
      const { tools } = await client.listTools();
      type Schema = { description?: string; properties?: Record<string, Schema> };
      const create = tools.find((t) => t.name === 'create_task')?.inputSchema as Schema;
      expect(create.properties?.estimate?.description).toContain('S | M | L | XL');
      expect(create.properties?.subtasks?.description).toContain('{title, estimate, model}');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'est',
        project: 'est-p',
      });
      const t = await call<TaskDetail>('create_task', {
        projectId,
        title: 'Estimated',
        estimate: 'L',
        subtasks: ['a', { title: 'b', estimate: 20 }],
        agentId,
      });
      expect(t.estimate).toBe('L');
      expect(Object.keys(t)).not.toContain('actualMinutes');
      expect(Object.keys(t.subtasks[0]!)).not.toContain('estimate');
      expect(t.subtasks[1]!.estimate).toBe(20);
      const sub = await call<Subtask>('update_subtask', { subtaskId: t.subtasks[0]!.id, agentId, estimate: 'S' });
      expect(sub.estimate).toBe('S');
      const plain = await call<TaskDetail>('create_task', { projectId, title: 'Plain', agentId });
      expect(Object.keys(plain)).not.toContain('estimate');
    });
  });

  describe('due dates', () => {
    it('create_task / create_tasks / update_task take dueDate (null clears), list_tasks filters by due; null dueDate omitted', async () => {
      const { tools } = await client.listTools();
      type Schema = { description?: string; properties?: Record<string, Schema> };
      const update = tools.find((t) => t.name === 'update_task')?.inputSchema as Schema;
      expect(JSON.stringify(update.properties?.dueDate)).toContain('"format":"date"');
      const list = tools.find((t) => t.name === 'list_tasks')?.inputSchema as Schema;
      expect(JSON.stringify(list.properties?.due)).toContain('overdue');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'due',
        project: 'due-p',
      });
      const late = await call<TaskDetail>('create_task', { projectId, title: 'Late', dueDate: '2020-01-01', agentId });
      expect(late.dueDate).toBe('2020-01-01');
      const plain = await call<TaskDetail>('create_task', { projectId, title: 'Plain', agentId });
      expect(Object.keys(plain)).not.toContain('dueDate');
      await call('create_tasks', { projectId, agentId, tasks: [{ title: 'Far', dueDate: '2099-01-01' }] });

      const overdue = await call<{ tasks: Array<{ title: string; dueDate?: string }> }>('list_tasks', {
        compact: false,
        projectId,
        agentId,
        due: 'overdue',
      });
      expect(overdue.tasks.map((t) => [t.title, t.dueDate])).toEqual([['Late', '2020-01-01']]);
      const none = await call<{ tasks: Array<{ title: string }> }>('list_tasks', {
        compact: false,
        projectId,
        agentId,
        due: 'none',
      });
      expect(none.tasks.map((t) => t.title)).toEqual(['Plain']);

      const moved = await updateTask<TaskDetail>({ taskId: late.id, agentId, dueDate: '2099-02-01' });
      expect(moved.dueDate).toBe('2099-02-01');
      const cleared = await updateTask<TaskDetail>({ taskId: late.id, agentId, dueDate: null });
      expect(Object.keys(cleared)).not.toContain('dueDate');
      const bad = (await client.callTool({
        name: 'update_task',
        arguments: { taskId: late.id, agentId, dueDate: '2026-02-30' },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
    });
  });

  describe('subtask model', () => {
    it('create / add / sync warn about steps without a model, update_subtask sets and clears it', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'mdl',
        project: 'mdl-p',
      });
      const t = await call<TaskDetail & { modelWarning?: string }>('create_task', {
        projectId,
        title: 'Models',
        subtasks: ['plain', { title: 'typed', model: 'haiku' }, { title: 'sized', estimate: 'S' }],
        agentId,
      });
      expect(t.modelWarning).toContain('2 subtask(s) have no model (opus|sonnet|haiku): plain; sized.');
      expect(Object.keys(t.subtasks[0]!)).not.toContain('model');
      expect(t.subtasks[1]!.model).toBe('haiku');

      const all = await call<TaskDetail & { modelWarning?: string }>('create_task', {
        projectId,
        title: 'All set',
        subtasks: [{ title: 'a', model: 'opus' }],
        agentId,
      });
      expect(Object.keys(all)).not.toContain('modelWarning');

      const bulk = await call<{ modelWarning?: string }>('create_tasks', {
        projectId,
        agentId,
        tasks: [{ title: 'B1', subtasks: ['x', { title: 'y', model: 'sonnet' }] }],
      });
      expect(bulk.modelWarning).toContain('1 subtask(s) have no model');
      expect(bulk.modelWarning).toContain(': x.');

      const added = await call<{ subtasks: Subtask[]; modelWarning?: string }>('add_subtasks', {
        taskId: t.id,
        agentId,
        titles: ['n1', { title: 'n2', model: 'sonnet' }],
      });
      expect(added.subtasks[1]!.model).toBe('sonnet');
      expect(added.modelWarning).toContain(': n1.');
      const addedOk = await call<{ modelWarning?: string }>('add_subtasks', {
        taskId: t.id,
        agentId,
        titles: [{ title: 'n3', model: 'opus' }],
      });
      expect(Object.keys(addedOk)).not.toContain('modelWarning');

      const synced = await call<TaskDetail & { modelWarning?: string }>('sync_subtasks', {
        taskId: t.id,
        agentId,
        items: [
          { title: 'plain', status: 'todo', model: 'opus' },
          { title: 's1', status: 'todo' },
          { title: 's2', status: 'todo', model: 'haiku' },
        ],
      });
      expect(synced.modelWarning).toContain('1 subtask(s) have no model');
      expect(synced.modelWarning).toContain(': s1.');
      expect(synced.subtasks.find((x) => x.title === 'plain')!.model).toBe('opus');
      expect(synced.subtasks.find((x) => x.title === 's2')!.model).toBe('haiku');

      const sub = await call<Subtask>('update_subtask', { subtaskId: t.subtasks[0]!.id, agentId, model: 'sonnet' });
      expect(sub.model).toBe('sonnet');
      const cleared = await call<Subtask>('update_subtask', { subtaskId: t.subtasks[0]!.id, agentId, model: null });
      expect(Object.keys(cleared)).not.toContain('model');
      const { tools } = await client.listTools();
      expect(JSON.stringify(tools.find((x) => x.name === 'update_subtask')?.inputSchema)).toContain('haiku');
    });
  });

  describe('subtask effort', () => {
    it('update_subtask effort stores it stamped with the agent; results omit effort while null', async () => {
      const { tools } = await client.listTools();
      type Schema = { description?: string; properties?: Record<string, Schema> };
      const schema = tools.find((t) => t.name === 'update_subtask')?.inputSchema as Schema;
      expect(schema.properties?.effort?.description).toContain('sent by the AWM plugin');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'eff',
        project: 'eff-p',
      });
      const t = await call<TaskDetail>('create_task', { projectId, title: 'Effort', subtasks: ['a', 'b'], agentId });
      expect(Object.keys(t)).not.toContain('effort');
      expect(Object.keys(t.subtasks[0]!)).not.toContain('effort');

      const sub = await call<Subtask>('update_subtask', {
        subtaskId: t.subtasks[0]!.id,
        agentId,
        effort: {
          seconds: 120,
          inputTokens: 2000,
          outputTokens: 100,
          cacheReadTokens: 50000,
          model: 'claude-haiku-4-5',
        },
      });
      expect(sub.effort).toEqual({
        seconds: 120,
        inputTokens: 2000,
        outputTokens: 100,
        cacheReadTokens: 50000,
        model: 'claude-haiku-4-5',
        measuredAt: expect.any(String),
        agentId,
      });
      expect(sub.status).toBe('todo');
      const detail = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id, agentId });
      expect(detail.status).toBe('todo');
      expect(detail.effort).toEqual({
        seconds: 120,
        inputTokens: 2000,
        outputTokens: 100,
        cacheReadTokens: 50000,
        measured: 1,
        withTokens: 1,
        costUsd: 0.0075,
      });
      expect(Object.keys(detail.subtasks[1]!)).not.toContain('effort');
      expect(detail.activity[0]).toMatchObject({ type: 'subtask.updated', payload: { changed: ['effort'] } });

      const bad = (await client.callTool({
        name: 'update_subtask',
        arguments: { subtaskId: t.subtasks[0]!.id, agentId, effort: { seconds: -1 } },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);
    });
  });

  describe('archiving', () => {
    it('update_task archived / list_tasks includeArchived / list_projects archivedCount', async () => {
      const { tools } = await client.listTools();
      const props = (name: string) => Object.keys(tools.find((t) => t.name === name)?.inputSchema.properties ?? {});
      expect(props('update_task')).toContain('archived');
      expect(props('list_tasks')).toContain('includeArchived');
      expect(MCP_GUIDE).toContain('pass includeArchived: true to list_tasks');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'arch',
        project: 'arch-p',
      });
      const open = await call<TaskDetail>('create_task', { projectId, title: 'Open', agentId });
      const done = await call<TaskDetail>('create_task', { projectId, title: 'Done', agentId, status: 'done' });
      expect(done.archivedAt).toBeNull();

      const res = (await client.callTool({
        name: 'update_task',
        arguments: { taskId: open.id, agentId, archived: true },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toBe('Only done tasks can be archived (status: todo)');

      const archived = await updateTask<TaskDetail>({ taskId: done.id, agentId, archived: true });
      expect(archived.archivedAt).not.toBeNull();
      const titles = async (args: Record<string, unknown>) =>
        (await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId, ...args })).tasks.map(
          (t) => t.title,
        );
      expect(await titles({})).toEqual(['Open']);
      expect(await titles({ status: 'done' })).toEqual([]);
      expect(await titles({ includeArchived: true })).toEqual(['Open', 'Done']);
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'arch', project: 'arch-p' });
      expect(reg.claimableTasks.map((t) => t.title)).toEqual(['Open']);
      const { projects } = await call<{
        projects: { name: string; archivedCount: number; taskCounts: { total: number } }[];
      }>('list_projects');
      expect(projects.find((p) => p.name === 'arch-p')).toMatchObject({ archivedCount: 1, taskCounts: { total: 1 } });
      expect((await call<TaskDetail>('get_task', { taskId: done.id })).archivedAt).not.toBeNull();
    });
  });

  describe('priority and WIP', () => {
    it('create_task / create_tasks / update_task priority, list_tasks priority filter, register_agent claimable order', async () => {
      const { tools } = await client.listTools();
      const props = (name: string) => Object.keys(tools.find((t) => t.name === name)?.inputSchema.properties ?? {});
      for (const name of ['create_task', 'update_task', 'list_tasks']) expect(props(name)).toContain('priority');

      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'prio',
        project: 'prio-p',
      });
      const normal = await call<TaskDetail>('create_task', { projectId, title: 'Normal' });
      const urgent = await call<TaskDetail>('create_task', { projectId, title: 'Urgent', priority: 'p0' });
      expect([normal.priority, urgent.priority]).toEqual(['p2', 'p0']);
      await call('create_tasks', {
        projectId,
        tasks: [
          { title: 'Low', priority: 'p3' },
          { title: 'High', priority: 'p1' },
        ],
      });
      expect((await updateTask<TaskDetail>({ taskId: normal.id, agentId, priority: 'p1' })).priority).toBe('p1');
      const bad = (await client.callTool({
        name: 'create_task',
        arguments: { projectId, title: 'X', priority: 'p9' },
      })) as CallToolResult;
      expect(bad.isError).toBe(true);

      const titles = async (args: Record<string, unknown>) =>
        (await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId, ...args })).tasks.map(
          (t) => t.title,
        );
      expect(await titles({ priority: 'p1' })).toEqual(['Normal', 'High']);
      expect(await titles({ priority: 'p1', status: 'done' })).toEqual([]);

      await call('create_task', { projectId, title: 'Mine', agentId, priority: 'p3' });
      const reg = await call<RegisterAgentResult>('register_agent', { name: 'prio', project: 'prio-p' });
      expect(reg.claimableTasks.map((t) => t.title)).toEqual(['Mine', 'Urgent', 'Normal', 'High', 'Low']);
    });

    it('get_task is brief by default (no activity, files, commits, comments, notes text); view full adds them', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'vw', project: 'vw-p' });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'View' });
      await call('update_task', { taskId: t.id, agentId, notes: 'scratch' });
      await call('add_links', { taskId: t.id, agentId, files: ['a.ts'], commits: ['abc1234'] });
      await call('add_note', { taskId: t.id, agentId, text: 'one note' });
      const brief = await call<Record<string, unknown>>('get_task', { taskId: t.id, agentId });
      expect(brief).toMatchObject({ id: t.id, title: 'View', status: 'todo', projectId });
      for (const k of ['activity', 'files', 'commits', 'comments', 'notes', 'related'])
        expect(brief).not.toHaveProperty(k);
      expect((brief as { noteEntries: unknown[] }).noteEntries).toHaveLength(1);
      const full = await call<TaskDetail>('get_task', { taskId: t.id, agentId, view: 'full' });
      expect(full.activity.length).toBeGreaterThan(0);
      expect(full.files).toEqual(['a.ts']);
      expect(full.commits).toEqual(['abc1234']);
      expect(full.notes).toBe('scratch');
      // get_task never carries related hits, in either view
      expect(full).not.toHaveProperty('related');
    });

    it('claim_task returns wipWarning only above the project wipLimit', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'wip',
        project: 'wip-p',
      });
      services.projects.update(projectId, { wipLimit: 1 });
      const one = await call<TaskDetail>('create_task', { projectId, title: 'One' });
      const two = await call<TaskDetail>('create_task', { projectId, title: 'Two' });
      type Claimed = TaskDetail & { wipWarning?: string };
      const first = await call<Claimed>('claim_task', { taskId: one.id, agentId });
      expect(first.status).toBe('in_progress');
      expect(first).not.toHaveProperty('wipWarning');
      const second = await call<Claimed>('claim_task', { taskId: two.id, agentId });
      expect(second).toMatchObject({ status: 'in_progress', assignedAgentId: agentId });
      expect(second.wipWarning).toBe(
        `WIP limit exceeded: you now have 2 tasks in progress (limit 1): #${one.id} 'One', #${two.id} 'Two'. ` +
          'Finish or release_task one before taking more.',
      );
    });
  });

  describe('task relations', () => {
    type LinkResult = {
      taskId: string;
      relations: { id: string; relation: string }[];
      added: number;
      removed: number;
      closed: boolean;
    };
    const failText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    const setup = async (project: string) => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: `rel-${project}`,
        project,
      });
      const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'A' });
      const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'B' });
      return { agentId, projectId, a, b };
    };

    it('link_tasks relates: both get_task results show it with their side; unlink_tasks removes it', async () => {
      const { agentId, a, b } = await setup('rel-relates');
      const res = await call<LinkResult>('link_tasks', { taskId: a.id, kind: 'relates', targets: [b.id], agentId });
      expect(res).toMatchObject({ taskId: a.id, added: 1, removed: 0, closed: false });
      expect(res.relations.map((r) => [r.id, r.relation])).toEqual([[b.id, 'relates']]);
      const other = await call<TaskDetail>('get_task', { taskId: b.id, agentId });
      expect(other.relations.map((r) => [r.id, r.relation])).toEqual([[a.id, 'relates']]);
      const gone = await call<LinkResult>('unlink_tasks', { taskId: b.id, targets: [a.id], agentId });
      expect(gone).toMatchObject({ removed: 1, relations: [] });
      expect((await call<TaskDetail>('get_task', { taskId: a.id, agentId })).relations).toEqual([]);
    });

    it('link_tasks duplicates with close: true marks the duplicate done', async () => {
      const { agentId, a, b } = await setup('rel-dup');
      const res = await call<LinkResult>('link_tasks', {
        taskId: a.id,
        kind: 'duplicates',
        targets: [b.id],
        close: true,
        agentId,
      });
      expect(res).toMatchObject({ added: 1, closed: true });
      expect(res.relations.map((r) => [r.id, r.relation])).toEqual([[b.id, 'duplicates']]);
      const dup = await call<TaskDetail>('get_task', { taskId: a.id, agentId });
      expect(dup.status).toBe('done');
      const original = await call<TaskDetail>('get_task', { taskId: b.id, agentId });
      expect(original.relations.map((r) => [r.id, r.relation])).toEqual([[a.id, 'duplicatedBy']]);
    });

    it('conflicts and invalid input come back as isError', async () => {
      const { agentId, a, b } = await setup('rel-err');
      expect(await failText('link_tasks', { taskId: a.id, kind: 'relates', targets: [a.id], agentId })).toBe(
        `Task #${a.id} cannot be related to itself`,
      );
      await call<LinkResult>('link_tasks', { taskId: a.id, kind: 'relates', targets: [b.id], agentId });
      expect(await failText('link_tasks', { taskId: a.id, kind: 'duplicates', targets: [b.id], agentId })).toMatch(
        /already related .*unlink_tasks first/,
      );
      expect(
        await failText('link_tasks', { taskId: a.id, kind: 'relates', targets: [b.id], close: true, agentId }),
      ).toMatch(/Invalid input/);
      expect(await failText('unlink_tasks', { taskId: 'nope', targets: [b.id], agentId })).toBe('Task not found: nope');
    });
  });

  describe('parent tasks (epics)', () => {
    const failText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    type Item = { id: string; title: string; parentId?: string; childCounts?: { total: number; done: number } };

    it('create_task parentId shows in get_task ancestors / children; update_task parentId null detaches', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'ep', project: 'ep-p' });
      const epic = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Epic' });
      expect(epic).not.toHaveProperty('parentId');
      expect(epic).not.toHaveProperty('children');
      expect(epic).not.toHaveProperty('ancestors');
      const child = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Child', parentId: epic.id });
      expect(child.parentId).toBe(epic.id);
      expect(child.ancestors.map((a) => a.id)).toEqual([epic.id]);
      const got = await call<TaskDetail>('get_task', { taskId: epic.id });
      expect(got.children.map((c) => c.id)).toEqual([child.id]);
      expect(got.childCounts).toEqual({ total: 1, done: 0 });
      const moved = await updateTask<TaskDetail>({ taskId: child.id, agentId, parentId: null });
      expect(moved).not.toHaveProperty('parentId');
      expect(moved).not.toHaveProperty('ancestors');
      expect(await call<TaskDetail>('get_task', { taskId: epic.id })).not.toHaveProperty('children');
    });

    it('create_tasks resolves a batch key as parentId', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'ep2',
        project: 'ep2-p',
      });
      await call('create_tasks', {
        projectId,
        agentId,
        tasks: [
          { key: 'k1', title: 'Kid', parentId: 'epic' },
          { key: 'epic', title: 'Epic' },
        ],
      });
      const list = await call<{ tasks: Item[] }>('list_tasks', { compact: false, projectId });
      const epic = list.tasks.find((t) => t.title === 'Epic')!;
      expect(list.tasks.find((t) => t.title === 'Kid')!.parentId).toBe(epic.id);
      expect(epic.childCounts).toEqual({ total: 1, done: 0 });
    });

    it('update_task parentId cycle is an isError result', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'ep3',
        project: 'ep3-p',
      });
      const a = await call<TaskDetail>('create_task', { projectId, agentId, title: 'A' });
      const b = await call<TaskDetail>('create_task', { projectId, agentId, title: 'B', parentId: a.id });
      const text = await failText('update_task', { taskId: a.id, agentId, parentId: b.id });
      expect(text.length).toBeGreaterThan(0);
    });

    it('list_tasks parentId filters children and top-level; childCounts omitted without children', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'ep4',
        project: 'ep4-p',
      });
      const epic = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Epic' });
      await call('create_task', { projectId, agentId, title: 'Kid', parentId: epic.id });
      await call('create_task', { projectId, agentId, title: 'Solo' });
      const kids = await call<{ tasks: Item[] }>('list_tasks', { compact: false, projectId, parentId: epic.id });
      expect(kids.tasks.map((t) => t.title)).toEqual(['Kid']);
      expect(kids.tasks[0]).not.toHaveProperty('childCounts');
      const top = await call<{ tasks: Item[] }>('list_tasks', { compact: false, projectId, parentId: 'none' });
      expect(top.tasks.map((t) => t.title).sort()).toEqual(['Epic', 'Solo']);
      expect(top.tasks.find((t) => t.title === 'Solo')).not.toHaveProperty('parentId');
      const unknown = await call<{ tasks: Item[] }>('list_tasks', { compact: false, projectId, parentId: 'nope' });
      expect(unknown.tasks).toEqual([]);
    });

    it('update_task returns childrenWarning when an epic is finished with open children', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: 'ep5',
        project: 'ep5-p',
      });
      const epic = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Epic' });
      const open = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Open kid', parentId: epic.id });
      const summary = { changed: 'x', files: [], remaining: '' };
      type Upd = TaskDetail & { childrenWarning?: string };
      const early = await updateTask<Upd>({ taskId: epic.id, agentId, status: 'in_progress' });
      expect(early).not.toHaveProperty('childrenWarning');
      const done = await updateTask<Upd>({ taskId: epic.id, agentId, status: 'done', summary });
      expect(done.childrenWarning).toBe(
        `1 child task(s) still open: #${open.id} 'Open kid' (todo); the epic is done anyway.`,
      );
      await call('update_task', { taskId: open.id, agentId, status: 'done', summary });
      const again = await updateTask<Upd>({ taskId: epic.id, agentId, status: 'done', summary });
      expect(again).not.toHaveProperty('childrenWarning');
    });
  });

  describe('soft delete', () => {
    const failText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      return (res.content[0] as { text: string }).text;
    };
    const setup = async (project: string) => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
        name: `sd-${project}`,
        project,
      });
      const task = await call<TaskDetail>('create_task', {
        projectId,
        agentId,
        title: 'Trashed',
        subtasks: ['a', 'b'],
      });
      return { agentId, projectId, task };
    };

    it('restore_task restores a deleted task and, with subtaskId, a deleted subtask', async () => {
      const { agentId, task } = await setup('sd-restore');
      expect(MCP_GUIDE).toContain('restore_task brings one back');
      expect(MCP_GUIDE).toContain('report "not found (deleted)"');
      expect(client.getInstructions()).toContain('deleted tasks');
      services.tasks.delete(task.id);
      const restored = await call<TaskDetail & { definitionOfDone: unknown[] }>('restore_task', {
        taskId: task.id,
        agentId,
      });
      expect(restored).toMatchObject({ id: task.id, title: 'Trashed', definitionOfDone: expect.any(Array) });
      expect(restored).not.toHaveProperty('deletedAt');
      expect(restored.activity[0]).toMatchObject({ type: 'task.restored', agentId });

      const sub = task.subtasks[0]!;
      services.subtasks.delete(sub.id);
      const again = await call<TaskDetail>('restore_task', { taskId: task.id, subtaskId: sub.id, agentId });
      expect(again.subtasks.map((s) => s.title)).toEqual(['a', 'b']);
      expect(again.subtasks[0]).not.toHaveProperty('deletedAt');
      expect(again.activity[0]).toMatchObject({ type: 'subtask.restored', subtaskId: sub.id });
    });

    it('clone_task copies a task as a new todo task with its subtasks', async () => {
      const { agentId, task } = await setup('sd-clone');
      const copy = await call<TaskDetail>('clone_task', { taskId: task.id, agentId });
      expect(copy).toMatchObject({ title: 'Copy: Trashed', status: 'todo', assignedAgentId: null });
      expect(copy.subtasks.map((s) => s.title)).toEqual(['a', 'b']);
      expect(copy.activity.find((a) => a.type === 'task.created')?.payload).toMatchObject({ clonedFrom: task.id });
      const named = await call<TaskDetail>('clone_task', { taskId: task.id, agentId, title: 'Again' });
      expect(named.title).toBe('Again');
    });

    it('list_tasks deleted: true lists only trashed tasks; live results omit deletedAt', async () => {
      const { projectId, task } = await setup('sd-list');
      await call<TaskDetail>('create_task', { projectId, title: 'Live' });
      const { tools } = await client.listTools();
      expect(Object.keys(tools.find((t) => t.name === 'list_tasks')?.inputSchema.properties ?? {})).toContain(
        'deleted',
      );
      services.tasks.delete(task.id);
      const live = await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId });
      expect(live.tasks.map((t) => t.title)).toEqual(['Live']);
      expect(live.tasks[0]).not.toHaveProperty('deletedAt');
      const trash = await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId, deleted: true });
      expect(trash.tasks.map((t) => [t.title, typeof t.deletedAt])).toEqual([['Trashed', 'string']]);
    });

    it('get_task (and other tools) on a deleted task return isError mentioning restore_task', async () => {
      const { agentId, task } = await setup('sd-get');
      services.tasks.delete(task.id);
      const expected = `Task not found: ${task.id} (deleted; restore_task to undo)`;
      expect(await failText('get_task', { taskId: task.id, agentId })).toBe(expected);
      expect(await failText('update_task', { taskId: task.id, agentId, status: 'done' })).toBe(expected);
      expect(await failText('add_note', { taskId: task.id, agentId, text: 'x' })).toBe(expected);
      expect(await failText('sync_subtasks', { taskId: task.id, agentId, items: [] })).toBe(expected);
      expect(await failText('update_subtask', { subtaskId: task.subtasks[0]!.id, agentId, status: 'done' })).toBe(
        expected,
      );
    });

    it('restore_task returns isError for a live task and for a subtask of another task', async () => {
      const { agentId, projectId, task } = await setup('sd-errors');
      const other = await call<TaskDetail>('create_task', { projectId, title: 'Other', subtasks: ['x'] });
      expect(await failText('restore_task', { taskId: task.id, agentId })).toBe('Task is not deleted');
      services.subtasks.delete(other.subtasks[0]!.id);
      expect(await failText('restore_task', { taskId: task.id, subtaskId: other.subtasks[0]!.id, agentId })).toBe(
        `Subtask not found: ${other.subtasks[0]!.id}`,
      );
      expect(await failText('restore_task', { taskId: 'nope', agentId })).toBe('Task not found: nope');
      services.subtasks.delete(task.subtasks[0]!.id);
      services.tasks.delete(task.id);
      expect(await failText('restore_task', { taskId: task.id, subtaskId: task.subtasks[0]!.id, agentId })).toBe(
        'Parent task is deleted; restore the task first',
      );
    });
  });

  it('answers GET with 405 (no standalone SSE stream in stateless mode)', async () => {
    const res = await fetch(url, { headers: { accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});

describe('MCP and outgoing webhooks', () => {
  it('has no webhook tools; update_task over MCP enqueues a delivery attributed to the agent', async () => {
    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name.includes('webhook'))).toBe(false);
    const reg = await call<RegisterAgentResult>('register_agent', {
      name: 'hooked-agent',
      project: 'webhook-mcp',
      protocolVersion: AWM_PROTOCOL_VERSION,
    });
    const hook = services.webhooks.create(reg.projectId, {
      name: 'ntfy',
      url: 'https://ntfy.example.com/topic-abcdef',
      format: 'ntfy',
      events: ['task.status_changed'],
      toStatuses: ['done'],
    });
    const task = await call<TaskDetail>('create_task', {
      projectId: reg.projectId,
      title: 'Ship it',
      agentId: reg.agentId,
    });
    await updateTask<TaskDetail>({ taskId: task.id, status: 'in_progress', agentId: reg.agentId });
    expect(services.webhooks.listDeliveries(hook.id, { limit: 10 })).toHaveLength(0);
    await updateTask<TaskDetail>({ taskId: task.id, status: 'done', agentId: reg.agentId });
    const [delivery] = services.webhooks.listDeliveries(hook.id, { limit: 10 });
    expect(delivery).toMatchObject({ event: 'task.status_changed', status: 'pending' });
    expect(services.webhooks.getDelivery(delivery!.id).envelope).toMatchObject({
      agent: { id: reg.agentId, name: 'hooked-agent' },
      task: { id: task.id, title: 'Ship it', status: 'done' },
      data: { from: 'in_progress', to: 'done' },
    });
  });
});

describe('MCP and GitHub issues', () => {
  it('task results carry externalRef, update_task ignores it, list_projects carries githubRepo; no GitHub tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name.includes('github'))).toBe(false);
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'gh-agent',
      project: 'gh-mcp',
    });
    services.projects.update(projectId, { githubRepo: 'octo/demo' });
    const linked = services.tasks.create({ projectId, title: 'Imported' }, undefined, {
      externalRef: 'github:octo/demo#7',
    });
    const plain = await call<TaskDetail>('create_task', { projectId, title: 'Plain', agentId });
    expect(plain.externalRef).toBeNull();
    expect((await call<TaskDetail>('get_task', { taskId: linked.id })).externalRef).toBe('github:octo/demo#7');
    const { tasks } = await call<{ tasks: TaskDetail[] }>('list_tasks', { compact: false, projectId });
    // MCP list items omit externalRef while null.
    expect(tasks.map((t) => [t.title, t.externalRef])).toEqual([
      ['Imported', 'github:octo/demo#7'],
      ['Plain', undefined],
    ]);
    const updated = await updateTask<TaskDetail>({
      taskId: plain.id,
      agentId,
      externalRef: 'github:octo/demo#8',
      notes: 'x',
    });
    expect(updated.externalRef).toBeUndefined();
    expect(services.tasks.get(plain.id)!.externalRef).toBeNull();
    const { projects } = await call<{ projects: { name: string; githubRepo: string | null }[] }>('list_projects');
    expect(projects.find((p) => p.name === 'gh-mcp')?.githubRepo).toBe('octo/demo');
  });
});

describe('MCP resources', () => {
  type Listed = { uri: string; name: string; mimeType?: string; description?: string };
  const readJson = async (uri: string) => {
    const res = await client.readResource({ uri });
    expect(res.contents).toHaveLength(1);
    const [c] = res.contents as { uri: string; mimeType?: string; text: string }[];
    expect(c).toMatchObject({ uri, mimeType: 'application/json' });
    return JSON.parse(c!.text) as unknown;
  };
  const errorCode = async (uri: string) => {
    try {
      await client.readResource({ uri });
    } catch (err) {
      return (err as { code?: number }).code;
    }
    throw new Error(`read of ${uri} did not fail`);
  };

  let projectId: string;
  let agentId: string;
  let open: TaskDetail;
  let done: TaskDetail;
  beforeAll(async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'res-agent', project: 'resources-mcp' });
    ({ projectId, agentId } = reg);
    done = await call<TaskDetail>('create_task', { projectId, title: 'Finished', agentId });
    await updateTask<TaskDetail>({ taskId: done.id, status: 'done', agentId });
    open = await call<TaskDetail>('create_task', { projectId, title: 'Readable', subtasks: ['one', 'two'], agentId });
    await call('add_note', { taskId: open.id, text: 'a note', agentId });
  });

  it('advertises resources without subscribe; instructions mention them', () => {
    const caps = client.getServerCapabilities();
    expect(caps?.resources).toBeDefined();
    expect(caps?.resources?.subscribe).toBeFalsy();
    expect(MCP_GUIDE).toContain('awm://task/{taskId}');
    expect(MCP_GUIDE).toContain('awm://project/{projectId}/tasks');
    expect(client.getInstructions()).toContain('read-only resources');
    expect(client.getInstructions()).toContain('awm://guide');
  });

  it('lists and reads the awm://guide resource (the long form of the protocol)', async () => {
    const { resources } = await client.listResources();
    expect(resources.find((r) => r.uri === GUIDE_URI)).toMatchObject({ name: 'guide', mimeType: 'text/markdown' });
    const read = await client.readResource({ uri: GUIDE_URI });
    expect(read.contents[0]).toMatchObject({ uri: GUIDE_URI, mimeType: 'text/markdown', text: MCP_GUIDE });
    expect(MCP_GUIDE.startsWith(`AWM agent protocol v${AWM_PROTOCOL_VERSION}`)).toBe(true);
    expect(MCP_GUIDE).toContain('AWM_INBOX_BACKLOG_MINUTES');
  });

  it('lists the two resource templates', async () => {
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual([
      'awm://project/{projectId}/tasks',
      'awm://task/{taskId}',
    ]);
    expect(resourceTemplates.every((t) => t.mimeType === 'application/json')).toBe(true);
  });

  it('lists projects and open tasks as resources (done tasks excluded)', async () => {
    const { resources } = (await client.listResources()) as { resources: Listed[] };
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain(`awm://project/${projectId}/tasks`);
    expect(uris).toContain(`awm://task/${open.id}`);
    expect(uris).not.toContain(`awm://task/${done.id}`);
    expect(resources.filter((r) => r.uri !== GUIDE_URI).every((r) => r.mimeType === 'application/json')).toBe(true);
    expect(resources.find((r) => r.uri === `awm://task/${open.id}`)).toMatchObject({
      name: 'Readable',
      description: `[todo] resources-mcp #${open.id}`,
    });
    expect(resources.find((r) => r.uri === `awm://project/${projectId}/tasks`)).toMatchObject({
      name: 'resources-mcp tasks',
      description: '2 tasks, 0 in progress, 0 blocked',
    });
  });

  it('reads awm://task/{id} with the same JSON as get_task (done tasks too)', async () => {
    expect(await readJson(`awm://task/${open.id}`)).toEqual(await call('get_task', { view: 'full', taskId: open.id }));
    expect(await readJson(`awm://task/${done.id}`)).toEqual(await call('get_task', { view: 'full', taskId: done.id }));
    const detail = (await readJson(`awm://task/${open.id}`)) as TaskDetail;
    expect(detail.subtasks.map((s) => s.title)).toEqual(['one', 'two']);
    expect(detail).toHaveProperty('externalRef', null);
  });

  it('trims activity to the last 20 entries like get_task', async () => {
    for (let i = 0; i < 25; i++) services.tasks.addNote(open.id, { text: `n${i}` });
    const detail = (await readJson(`awm://task/${open.id}`)) as TaskDetail;
    expect(detail.activity).toHaveLength(20);
  });

  it('reads awm://project/{id}/tasks with the same JSON as list_tasks', async () => {
    const listed = (await readJson(`awm://project/${projectId}/tasks`)) as { tasks: TaskDetail[] };
    const full = await call<{ tasks: unknown[] }>('list_tasks', { compact: false, projectId, includeDone: true });
    expect(listed).toEqual({ tasks: full.tasks });
    expect(listed.tasks.map((t) => t.title).sort()).toEqual(['Finished', 'Readable']);
  });

  it('unknown task / project id -> JSON-RPC error -32002; unknown URI -> -32602', async () => {
    expect(await errorCode('awm://task/nope')).toBe(-32002);
    expect(await errorCode('awm://project/nope/tasks')).toBe(-32002);
    expect(await errorCode('awm://other/x')).toBe(-32602);
  });

  it('resource reads record no activity, emit no events and do not touch agents', async () => {
    const seen = services.agents.get(agentId)?.lastSeenAt;
    const activity = services.activity.listForProject(projectId, 500).length;
    events.length = 0;
    await new Promise((r) => setTimeout(r, 5));
    await client.listResources();
    await client.listResourceTemplates();
    await readJson(`awm://task/${open.id}`);
    await readJson(`awm://project/${projectId}/tasks`);
    expect(events).toEqual([]);
    expect(services.activity.listForProject(projectId, 500)).toHaveLength(activity);
    expect(services.agents.get(agentId)?.lastSeenAt).toBe(seen);
  });

  it('resources/subscribe is rejected', async () => {
    await expect(client.subscribeResource({ uri: `awm://task/${open.id}` })).rejects.toThrow();
  });
});

describe('agent cleanup over MCP', () => {
  it('an agent finishing its only task with update_task stays removed through reads, posts and heartbeats until it takes work', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'cleaner',
      project: 'cleanup',
    });
    services.projects.update(projectId, { agentCleanup: { enabled: true } });
    const task = services.tasks.create({ projectId, title: 'Only task' });
    await call<TaskDetail>('claim_task', { taskId: task.id, agentId });

    const done = await updateTask<TaskDetail>({
      taskId: task.id,
      agentId,
      status: 'done',
      summary: { changed: 'did it', files: [], remaining: '' },
    });
    expect(done.status).toBe('done');
    expect(services.agents.get(agentId)?.removedAt).toEqual(expect.any(String));
    expect(services.agents.list(projectId)).toEqual([]);

    // What the Stop hook and the protocol make it do next; none of it gives it work.
    const removedAt = services.agents.get(agentId)!.removedAt;
    await call('list_tasks', { compact: false, projectId, agentId });
    await call('post_message', { projectId, agentId, text: 'finished Only task' });
    await call('read_messages', { agentId });
    await call('get_task', { taskId: task.id, agentId });
    // The plugin's turn-end heartbeat (POST /api/agents/:id/heartbeat -> agents.heartbeat).
    expect(services.agents.heartbeat(agentId).removedAt).toBe(removedAt);
    expect(services.agents.get(agentId)?.removedAt).toBe(removedAt);
    expect(services.agents.list(projectId)).toEqual([]);

    // Taking work restores it, in the same call.
    const next = services.tasks.create({ projectId, title: 'Next task' });
    await call<TaskDetail>('claim_task', { taskId: next.id, agentId });
    expect(services.agents.get(agentId)?.removedAt).toBeNull();
    const acts = services.activity.listForProject(projectId, 10);
    expect(acts.find((a) => a.type === 'agent.restored')?.payload).toEqual({
      name: 'cleaner',
      removedSince: removedAt,
    });
    const types = acts.map((a) => a.type);
    expect(types.indexOf('agent.restored')).toBeLessThan(types.indexOf('agent.removed'));
  });

  it('create_task with agentId restores a removed agent (the task is assigned to it)', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'creator',
      project: 'cleanup',
    });
    services.projects.update(projectId, { agentCleanup: { enabled: true, onTaskDone: true } });
    const own = services.tasks.create({ projectId, title: 'Mine', agentId });
    await updateTask<TaskDetail>({ taskId: own.id, agentId, status: 'done' });
    expect(services.agents.get(agentId)?.removedAt).toEqual(expect.any(String));
    await call<TaskDetail>('create_task', { projectId, agentId, title: 'Follow-up' });
    expect(services.agents.get(agentId)?.removedAt).toBeNull();
  });
});

describe('MCP and project access', () => {
  let s: Services;
  let db: ReturnType<typeof openDb>;
  let h: McpHandler;
  let srv: ServerType;
  let endpoint: URL;
  let secretId: string;
  let secretTaskId: string;
  let secretAgentId: string;
  let openId: string;

  beforeAll(async () => {
    db = openDb(':memory:');
    s = createServices(db.db, new EventBus());
    const owner = s.users.create({ name: 'Olga', role: 'member' }).user;
    const member = s.users.create({ name: 'Marek', role: 'member' }).user;
    const outsider = s.users.create({ name: 'Zofia', role: 'member' }).user;
    const admin = s.users.create({ name: 'Ada', role: 'admin' }).user;
    const users: Record<string, { id: string; name: string; role: 'admin' | 'member' }> = {
      member: { id: member.id, name: member.name, role: 'member' },
      outsider: { id: outsider.id, name: outsider.name, role: 'member' },
      admin: { id: admin.id, name: admin.name, role: 'admin' },
    };
    const secret = runAsUser({ id: owner.id, name: owner.name, role: 'member' }, () =>
      s.projects.create({ name: 'secret' }),
    );
    secretId = secret.id;
    s.access.addMember(secretId, member.id, 'member');
    s.access.setVisibility(secretId, 'restricted');
    openId = s.projects.create({ name: 'public' }).id;
    secretTaskId = s.tasks.create({ projectId: secretId, title: 'Hidden task' }).id;
    secretAgentId = s.agents.register({
      name: 'sec-agent',
      project: 'secret',
      protocolVersion: AWM_PROTOCOL_VERSION,
    } as never).agent.id;
    s.tasks.create({ projectId: openId, title: 'Open task' });

    h = createMcpHandler(s);
    const app = new Hono();
    app.all('/mcp', (c) => {
      const key = c.req.header('x-user');
      return runAsUser(key ? users[key]! : null, () => h.handle(c.req.raw));
    });
    const port = await new Promise<number>((resolve) => {
      srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => resolve(info.port));
    });
    endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
  });

  afterAll(async () => {
    await h?.close();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    db?.sqlite.close();
  });

  async function as(who: string | null) {
    const c = new Client({ name: 'awm-access', version: '0.0.0' });
    await c.connect(
      new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: who ? { 'x-user': who } : {} } }),
    );
    return c;
  }
  const tool = async (who: string | null, name: string, args: Record<string, unknown> = {}) => {
    const c = await as(who);
    try {
      return (await c.callTool({ name, arguments: args })) as CallToolResult;
    } finally {
      await c.close();
    }
  };
  const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;

  it('list_projects hides a restricted project from a non-member, shows it to a member, an admin and anonymous', async () => {
    const names = async (who: string | null) =>
      ((await tool(who, 'list_projects')).structuredContent as { projects: { name: string }[] }).projects
        .map((p) => p.name)
        .sort();
    expect(await names('outsider')).toEqual(['public']);
    expect(await names('member')).toEqual(['public', 'secret']);
    expect(await names('admin')).toEqual(['public', 'secret']);
    expect(await names(null)).toEqual(['public', 'secret']);
  });

  it('ids of a hidden project answer the same isError as an unknown id', async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['get_task', { taskId: secretTaskId }, 'Task not found'],
      ['update_task', { taskId: secretTaskId, status: 'in_progress' }, 'Task not found'],
      ['add_note', { taskId: secretTaskId, text: 'x' }, 'Task not found'],
      ['read_messages', { agentId: secretAgentId }, 'Agent not found'],
      ['list_tasks', { compact: false, projectId: secretId }, 'Project not found'],
    ];
    for (const [name, args, msg] of cases) {
      const r = await tool('outsider', name, args);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toContain(msg);
    }
    expect((await tool('member', 'get_task', { taskId: secretTaskId })).isError).toBeFalsy();
    expect((await tool('admin', 'get_task', { taskId: secretTaskId })).isError).toBeFalsy();
    expect((await tool(null, 'get_task', { taskId: secretTaskId })).isError).toBeFalsy();
    expect(text(await tool('outsider', 'get_task', { taskId: 'nope' }))).toContain('Task not found');
  });

  it('register_agent on a hidden project answers the Forbidden text as isError', async () => {
    const args = { name: 'x', project: 'secret', rootPath: '/x', protocolVersion: AWM_PROTOCOL_VERSION };
    const r = await tool('outsider', 'register_agent', args);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/access/i);
    expect((await tool('member', 'register_agent', args)).isError).toBeFalsy();
  });

  it('resources are filtered on list and read', async () => {
    const c = await as('outsider');
    try {
      const uris = (await c.listResources()).resources.map((r) => r.uri);
      expect(uris).toContain(`awm://project/${openId}/tasks`);
      expect(uris).not.toContain(`awm://project/${secretId}/tasks`);
      expect(uris).not.toContain(`awm://task/${secretTaskId}`);
      await expect(c.readResource({ uri: `awm://task/${secretTaskId}` })).rejects.toThrow(/not found/i);
      await expect(c.readResource({ uri: `awm://project/${secretId}/tasks` })).rejects.toThrow(/not found/i);
    } finally {
      await c.close();
    }
    const m = await as('member');
    try {
      expect((await m.listResources()).resources.map((r) => r.uri)).toContain(`awm://task/${secretTaskId}`);
      await expect(m.readResource({ uri: `awm://task/${secretTaskId}` })).resolves.toBeTruthy();
    } finally {
      await m.close();
    }
  });

  it('a tool runs as the request user even without the surrounding async context', async () => {
    // createMcpServer with an explicit user, no runAsUser around the transport: the wrapper supplies it.
    const { createMcpServer } = await import('./index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const server = createMcpServer(s, { user: { id: 'x', name: 'Zofia', role: 'member' } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 't', version: '0' });
    await c.connect(ct);
    try {
      const r = (await c.callTool({ name: 'list_projects', arguments: {} })) as CallToolResult;
      expect((r.structuredContent as { projects: { name: string }[] }).projects.map((p) => p.name)).toEqual(['public']);
    } finally {
      await c.close();
      await server.close();
    }
  });
});

describe('agent pause and stop over MCP', () => {
  const raw = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const firstText = (res: CallToolResult) => (res.content[0] as { text: string }).text;

  it('results carry agentControl while paused; claim and create with agentId fail; release and notes work', async () => {
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'pausable', project: 'pause-mcp' });
    expect(reg).toMatchObject({ paused: false, pauseReason: null, stopRequested: false, stopReason: null });
    const { agentId, projectId } = reg;
    const task = services.tasks.create({ projectId, title: 'Held' });
    const held = await call<TaskDetail & { agentControl?: unknown }>('claim_task', { taskId: task.id, agentId });
    expect(held.agentControl).toBeUndefined();

    services.agents.setPaused(agentId, true, 'wrong branch', undefined);
    const reread = await raw('get_task', { taskId: task.id, agentId });
    expect(reread.isError).toBeFalsy();
    expect((reread.structuredContent as { agentControl: unknown }).agentControl).toEqual({
      paused: true,
      pauseReason: 'wrong branch',
      pausedBy: null,
    });
    expect(firstText(reread)).toMatch(/^AWM: you are PAUSED \(wrong branch\)/);
    // The JSON mirror of structuredContent follows the notice.
    expect(JSON.parse((reread.content[1] as { text: string }).text)).toEqual(reread.structuredContent);

    const again = await call<RegisterAgentResult>('register_agent', { name: 'pausable', project: 'pause-mcp' });
    expect(again).toMatchObject({ paused: true, pauseReason: 'wrong branch', stopRequested: false });

    const other = services.tasks.create({ projectId, title: 'Other' });
    const claim = await raw('claim_task', { taskId: other.id, agentId });
    expect(claim.isError).toBe(true);
    expect(JSON.stringify(claim.content)).toContain('is paused: wrong branch');
    expect(firstText(claim)).toContain('AWM: you are PAUSED');
    expect((await raw('create_task', { projectId, title: 'Mine', agentId })).isError).toBe(true);

    expect((await raw('add_note', { taskId: task.id, agentId, text: 'pausing here' })).isError).toBeFalsy();
    const released = await raw('release_task', { taskId: task.id, agentId, note: 'paused by the human' });
    expect(released.isError).toBeFalsy();
    expect(released.structuredContent).toMatchObject({ status: 'todo', agentControl: { paused: true } });

    services.agents.setPaused(agentId, false, null, undefined);
    const resumed = await raw('get_task', { taskId: task.id, agentId });
    expect((resumed.structuredContent as { agentControl?: unknown }).agentControl).toBeUndefined();
    expect(resumed.content).toHaveLength(1);
  });

  it('a stop request wins over a pause; register_agent reports it', async () => {
    const { agentId } = await call<RegisterAgentResult>('register_agent', { name: 'stoppable', project: 'pause-mcp' });
    services.agents.setPaused(agentId, true, null, undefined);
    services.agents.requestStop(agentId, 'done for today', undefined);
    const res = await raw('read_messages', { agentId });
    expect((res.structuredContent as { agentControl: unknown }).agentControl).toEqual({
      stopRequested: true,
      stopReason: 'done for today',
    });
    expect(firstText(res)).toContain('asked you to finish and hand back (done for today)');
    const reg = await call<RegisterAgentResult>('register_agent', { name: 'stoppable', project: 'pause-mcp' });
    expect(reg).toMatchObject({ paused: true, stopRequested: true, stopReason: 'done for today' });
  });
});

describe('comment tools', () => {
  const fails = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    expect(res.isError, name).toBe(true);
    return (res.content[0] as { text: string }).text;
  };

  it('add / list / edit / delete round trip; get_task keeps comments and commentsTotal', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'cm-a', project: 'cm-proj' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Discuss' });
    const added = await call<{ id: string; body: string; agentId: string; unresolvedMentions: string[] }>(
      'add_comment',
      {
        taskId: t.id,
        body: 'First **comment**',
        agentId: a.agentId,
      },
    );
    expect(added).toMatchObject({ body: 'First **comment**', agentId: a.agentId, unresolvedMentions: [] });
    await call('add_comment', { taskId: t.id, body: 'Second', agentId: a.agentId });

    const listed = await call<{ comments: { id: string; body: string; deletedAt: string | null }[]; total: number }>(
      'list_comments',
      {
        taskId: t.id,
        agentId: a.agentId,
      },
    );
    expect(listed.total).toBe(2);
    expect(listed.comments.map((c) => c.body)).toEqual(['Second', 'First **comment**']);
    const older = await call<{ comments: { body: string }[] }>('list_comments', {
      taskId: t.id,
      beforeId: listed.comments[0]!.id,
      limit: 5,
    });
    expect(older.comments.map((c) => c.body)).toEqual(['First **comment**']);

    const edited = await call<{ body: string; editedAt: string | null }>('edit_comment', {
      commentId: added.id,
      body: 'First, edited',
      agentId: a.agentId,
    });
    expect(edited.body).toBe('First, edited');
    expect(edited.editedAt).not.toBeNull();

    const detail = await call<TaskDetail>('get_task', { view: 'full', taskId: t.id });
    expect(detail.commentsTotal).toBe(2);
    expect(detail.comments.map((c) => c.body)).toEqual(['First, edited', 'Second']);

    expect(await call('delete_comment', { commentId: added.id, agentId: a.agentId })).toEqual({
      commentId: added.id,
      deleted: true,
    });
    const after = await call<{ comments: { id: string; body: string; deletedAt: string | null }[]; total: number }>(
      'list_comments',
      { taskId: t.id },
    );
    expect(after.total).toBe(1);
    expect(after.comments.find((c) => c.id === added.id)).toMatchObject({ body: '', deletedAt: expect.any(String) });
  });

  it("editing or deleting another agent's comment is an isError", async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'cm-own', project: 'cm-own-proj' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'cm-other', project: 'cm-own-proj' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Mine' });
    const c = await call<{ id: string }>('add_comment', { taskId: t.id, body: 'mine', agentId: a.agentId });
    expect(await fails('edit_comment', { commentId: c.id, body: 'hijack', agentId: b.agentId })).toContain(
      'Only the author',
    );
    expect(await fails('delete_comment', { commentId: c.id, agentId: b.agentId })).toContain('Only the author');
  });

  it('reports unresolvedMentions and DMs a mentioned agent (readable via read_messages)', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'cm-writer', project: 'cm-mention' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'cm-reader', project: 'cm-mention' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Ping' });
    const c = await call<{ mentions: { kind: string; id: string }[]; unresolvedMentions: string[] }>('add_comment', {
      taskId: t.id,
      body: 'Hi @cm-reader and @nobody-here, please look',
      agentId: a.agentId,
    });
    expect(c.mentions).toEqual([expect.objectContaining({ kind: 'agent', id: b.agentId })]);
    expect(c.unresolvedMentions).toEqual(['@nobody-here']);
    const read = await call<{ messages: { text: string; fromName: string | null }[] }>('read_messages', {
      agentId: b.agentId,
    });
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0]).toMatchObject({ fromName: 'cm-writer' });
    expect(read.messages[0]!.text).toContain(`task #${t.id}`);
    expect(read.messages[0]!.text).toContain('please look');
  });

  it('add_comment replyTo makes a one-level reply; react toggles a reaction on a comment and a message', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'cm-rx-a', project: 'cm-rx' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'cm-rx-b', project: 'cm-rx' });
    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, title: 'Thread' });
    const root = await call<{ id: string }>('add_comment', { taskId: t.id, body: 'Root', agentId: a.agentId });
    const reply = await call<{ parentCommentId: string | null }>('add_comment', {
      taskId: t.id,
      body: 'Reply',
      replyTo: root.id,
      agentId: b.agentId,
    });
    expect(reply.parentCommentId).toBe(root.id);
    expect(await fails('add_comment', { taskId: t.id, body: 'x', replyTo: 'missing', agentId: b.agentId })).toContain(
      'Comment not found',
    );

    const r = await call<{ added: boolean; reactions: { emoji: string; count: number; mine: boolean }[] }>('react', {
      targetKind: 'comment',
      targetId: root.id,
      emoji: '👍',
      agentId: b.agentId,
    });
    expect(r).toMatchObject({ added: true, reactions: [{ emoji: '👍', count: 1, mine: true }] });
    const listed = await call<{ comments: { id: string; reactions: { mine: boolean }[] }[] }>('list_comments', {
      taskId: t.id,
      agentId: b.agentId,
    });
    expect(listed.comments.find((c) => c.id === root.id)?.reactions[0]?.mine).toBe(true);

    const posted = await call<{ id: string }>('post_message', { text: 'Merged', agentId: a.agentId });
    const m = await call<{ added: boolean }>('react', {
      targetKind: 'message',
      targetId: posted.id,
      emoji: '✅',
      agentId: b.agentId,
    });
    expect(m.added).toBe(true);
    expect(
      await fails('react', { targetKind: 'comment', targetId: root.id, emoji: '🎉', agentId: b.agentId }),
    ).toBeTruthy();
  });
});

describe('MCP lease tools', () => {
  type LeaseRes = {
    acquired: boolean;
    position: number | null;
    state: { holder: { agent: { id: string } | null } | null; queue: unknown[] };
  };

  it('acquire_lease / queue / release_lease round trip; renew by a non-holder is an isError result', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'lease-a', project: 'lease-proj' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'lease-b', project: 'lease-proj' });
    const got = await call<LeaseRes>('acquire_lease', { name: 'merge-deploy', agentId: a.agentId });
    expect(got).toMatchObject({ acquired: true, position: null });
    expect(got.state.holder?.agent?.id).toBe(a.agentId);

    const queued = await call<LeaseRes>('acquire_lease', { name: 'merge-deploy', agentId: b.agentId, wait: true });
    expect(queued).toMatchObject({ acquired: false, position: 1 });
    expect(queued.state.queue).toHaveLength(1);

    const bad = (await client.callTool({
      name: 'renew_lease',
      arguments: { name: 'merge-deploy', agentId: b.agentId },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
    expect(await call('renew_lease', { name: 'merge-deploy', agentId: a.agentId, ttlSeconds: 60 })).toMatchObject({
      state: { holder: { agent: { id: a.agentId } } },
    });

    expect(await call('release_lease', { name: 'merge-deploy', agentId: a.agentId })).toMatchObject({
      released: true,
      left: false,
    });
    const next = await call<LeaseRes>('acquire_lease', { name: 'merge-deploy', agentId: b.agentId, wait: true });
    expect(next.acquired).toBe(true);
    expect(await call('release_lease', { name: 'merge-deploy', agentId: b.agentId })).toMatchObject({ released: true });
    expect(await call('release_lease', { name: 'merge-deploy', agentId: b.agentId })).toMatchObject({
      released: false,
      left: false,
    });

    // timeoutSec 120 is accepted over MCP and clamped to 50 s before the lease is requested
    const acquireSpy = vi.spyOn(services.leases, 'acquire');
    const longPoll = (await client.callTool({
      name: 'acquire_lease',
      arguments: { name: 'merge-deploy', agentId: a.agentId, wait: true, timeoutSec: 120 },
    })) as CallToolResult;
    expect(longPoll.isError).not.toBe(true);
    expect(acquireSpy).toHaveBeenCalledWith(a.agentId, expect.objectContaining({ timeoutSec: 50 }), expect.anything());
    acquireSpy.mockRestore();
    await call('release_lease', { name: 'merge-deploy', agentId: a.agentId });

    const badName = (await client.callTool({
      name: 'acquire_lease',
      arguments: { name: 'Bad Name', agentId: a.agentId },
    })) as CallToolResult;
    expect(badName.isError).toBe(true);
  });
});

describe('MCP reservation tools', () => {
  type Res = {
    reservation: { id: string; value: string; status: string; releaseReason: string | null };
    reused: boolean;
    superseded: { value: string; releaseReason: string | null } | null;
  };
  type Listed = { counters: { name: string; floor: string | null; reservations: { value: string }[] }[] };
  const fails = async (name: string, args: Record<string, unknown>) =>
    ((await client.callTool({ name, arguments: args })) as CallToolResult).isError === true;

  it('reserve_number / reuse / renumber / list_reservations / release_reservation round trip and isError cases', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'res-a', project: 'res-proj' });
    const other = await call<RegisterAgentResult>('register_agent', { name: 'res-x', project: 'res-other' });
    const t1 = await call<{ id: string }>('create_task', { title: 'one', projectId: a.projectId, agentId: a.agentId });
    const t2 = await call<{ id: string }>('create_task', { title: 'two', projectId: a.projectId, agentId: a.agentId });

    // no floor on a new counter: starts from zero; count reserves a consecutive range
    const zero = await call<Res & { values: string[] }>('reserve_number', {
      counter: 'scratch',
      taskId: t1.id,
      count: 3,
      agentId: a.agentId,
    });
    expect(zero).toMatchObject({ values: ['1', '2', '3'], reservation: { value: '1' } });
    expect(await fails('reserve_number', { counter: 'scratch', taskId: t1.id, count: 21, agentId: a.agentId })).toBe(
      true,
    );
    const r1 = await call<Res>('reserve_number', {
      counter: 'migration',
      taskId: t1.id,
      floor: '0072',
      agentId: a.agentId,
    });
    expect(r1).toMatchObject({ reused: false, superseded: null, reservation: { value: '0073', status: 'active' } });
    const again = await call<Res>('reserve_number', { counter: 'migration', taskId: t1.id, agentId: a.agentId });
    expect(again).toMatchObject({ reused: true, reservation: { id: r1.reservation.id, value: '0073' } });
    const r2 = await call<Res>('reserve_number', { counter: 'migration', taskId: t2.id, agentId: a.agentId });
    expect(r2.reservation.value).toBe('0074');

    // main passed t1's value: renumbered; t2's 0074 is on main too: retired as merged
    const renum = await call<Res>('reserve_number', {
      counter: 'migration',
      taskId: t1.id,
      floor: '0074',
      agentId: a.agentId,
    });
    expect(renum).toMatchObject({
      reused: false,
      superseded: { value: '0073', releaseReason: 'superseded' },
      reservation: { value: '0075' },
    });

    const listed = await call<Listed>('list_reservations', { agentId: a.agentId, counter: 'migration' });
    expect(listed.counters).toHaveLength(1);
    expect(listed.counters[0]!.reservations.map((r) => r.value)).toEqual(['0075']);

    expect(await call('release_reservation', { reservationId: r2.reservation.id, agentId: a.agentId })).toMatchObject({
      reservation: { status: 'released', releaseReason: 'merged' },
    });
    expect(
      await call('release_reservation', { reservationId: renum.reservation.id, agentId: a.agentId }),
    ).toMatchObject({ reservation: { status: 'released', releaseReason: 'released' } });
    expect(
      await call('release_reservation', { reservationId: renum.reservation.id, agentId: a.agentId }),
    ).toMatchObject({ reservation: { status: 'released' } });
    const after = await call<Listed>('list_reservations', { agentId: a.agentId });
    expect(after.counters[0]!.reservations).toEqual([]);

    // semver counter
    const v = await call<Res>('reserve_number', {
      counter: 'plugin-version',
      taskId: t1.id,
      floor: '0.66.0',
      bump: 'minor',
      agentId: a.agentId,
    });
    expect(v.reservation.value).toBe('0.67.0');

    // errors: bad floor, unknown task, other project's agent, foreign reservation, unknown agent
    expect(
      await fails('reserve_number', { counter: 'protocol', taskId: t1.id, floor: 'abc', agentId: a.agentId }),
    ).toBe(true);
    expect(await fails('reserve_number', { counter: 'migration', taskId: 'nope', agentId: a.agentId })).toBe(true);
    expect(await fails('reserve_number', { counter: 'migration', taskId: t1.id, agentId: other.agentId })).toBe(true);
    expect(await fails('release_reservation', { reservationId: renum.reservation.id, agentId: other.agentId })).toBe(
      true,
    );
    expect(await fails('list_reservations', { agentId: 'nope' })).toBe(true);
  });
});

describe('MCP argument conveniences', () => {
  const failMsg = async (name: string, args: Record<string, unknown>) => {
    let text: string;
    try {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      text = (res.content[0] as { text: string }).text;
    } catch (err) {
      text = (err as Error).message;
    }
    return text;
  };

  it('update_task unassigns with assignedAgentId "null", "" or unassign: true', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'conv-unassign',
      project: 'conv-p',
    });
    for (const patch of [{ assignedAgentId: 'null' }, { assignedAgentId: '' }, { unassign: true }]) {
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'U' });
      const claimed = await call<TaskDetail>('claim_task', { taskId: t.id, agentId });
      expect(claimed.assignedAgentId).toBe(agentId);
      const after = await updateTask<TaskDetail>({ taskId: t.id, agentId, ...patch });
      expect(after.assignedAgentId).toBeNull();
    }
  });

  it('list_tasks and add_note work without projectId when agentId is given', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'conv-default',
      project: 'conv-d',
    });
    const t = await call<TaskDetail>('create_task', { agentId, title: 'Defaulted' });
    expect(t.projectId).toBe(projectId);
    const list = await call<{ tasks: { id: string }[] }>('list_tasks', { agentId });
    expect(list.tasks.map((x) => x.id)).toContain(t.id);
    await call('add_note', { taskId: t.id, text: 'hello', agentId });
    await call('get_project_notes', { agentId });
    expect(await failMsg('list_tasks', {})).toMatch(/Pass projectId or agentId/);
  });

  it('accepts note for text and subtasks for titles', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'conv-alias',
      project: 'conv-a',
    });
    const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Alias' });
    await call('add_note', { taskId: t.id, note: 'via alias', agentId });
    const withNote = await call<TaskDetail>('get_task', { taskId: t.id, agentId });
    expect(JSON.stringify(withNote.noteEntries)).toContain('via alias');
    const added = await call<{ subtasks: { title: string }[] }>('add_subtasks', {
      taskId: t.id,
      subtasks: ['Step A'],
      agentId,
    });
    expect(added.subtasks.map((s) => s.title)).toEqual(['Step A']);
  });

  it('a missing required argument names the field and gives an example', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'conv-missing',
      project: 'conv-m',
    });
    const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Missing' });
    const msg = await failMsg('add_note', { taskId: t.id, agentId });
    expect(msg).toContain('add_note: missing required argument "text". Example: {"taskId":"AWM-12","text":');
    expect(await failMsg('claim_task', { agentId })).toContain('missing required argument "taskId"');
  });

  it('maps content / message to text and JSON-string arrays to arrays, stored in their canonical form', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'norm-a', project: 'norm-p' });
    const b = await call<RegisterAgentResult>('register_agent', { name: 'norm-b', project: 'norm-p' });
    await call('post_message', { content: 'via content', agentId: a.agentId });
    await call('post_message', { message: 'via message', agentId: a.agentId });
    const read = await call<{ messages: { text: string }[] }>('read_messages', { agentId: b.agentId });
    expect(read.messages.map((m) => m.text)).toEqual(['via content', 'via message']);

    const t = await call<TaskDetail>('create_task', { projectId: a.projectId, agentId: a.agentId, title: 'Norm' });
    await call('add_note', { taskId: t.id, content: 'note via content', agentId: a.agentId });
    await call('add_links', {
      taskId: t.id,
      commits: '["abc1234"]',
      files: ' ["src/a.ts", "src/b.ts"]',
      agentId: a.agentId,
    });
    const got = await call<TaskDetail>('get_task', { taskId: t.id, agentId: a.agentId, view: 'full' });
    expect(got.noteEntries?.map((n) => n.body)).toContain('note via content');
    expect(got.commits).toEqual(['abc1234']);
    expect(got.files).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('reserve_paths warns about an overlap with another open task (no error), release_paths clears', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'paths-a', project: 'paths-proj' });
    const t1 = await call<TaskDetail>('create_task', { title: 'one', projectId: a.projectId, agentId: a.agentId });
    const t2 = await call<TaskDetail>('create_task', { title: 'two', projectId: a.projectId, agentId: a.agentId });
    const first = await call<{ reservations: { pattern: string }[]; warnings: unknown[] }>('reserve_paths', {
      taskId: t1.id,
      paths: ['./src/a/', 'docs/x.md'],
      agentId: a.agentId,
    });
    expect(first.reservations.map((r) => r.pattern).sort()).toEqual(['docs/x.md', 'src/a']);
    expect(first.warnings).toEqual([]);
    const second = await call<{ warnings: { otherTaskId: string; otherPattern: string }[] }>('reserve_paths', {
      taskId: t2.id,
      paths: ['src/a/b.ts'],
      agentId: a.agentId,
    });
    expect(second.warnings).toHaveLength(1);
    expect(second.warnings[0]).toMatchObject({ otherTaskId: t1.id, otherPattern: 'src/a' });
    expect(await call('release_paths', { taskId: t2.id, agentId: a.agentId })).toMatchObject({ released: 1 });
  });

  it('add_links without files / commits / prs names the three fields and gives an example', async () => {
    const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', {
      name: 'norm-empty',
      project: 'norm-e',
    });
    const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Empty links' });
    for (const args of [{}, { files: [], commits: [] }, { links: '[{"type":"commit","sha":"abc1234"}]' }]) {
      const msg = await failMsg('add_links', { taskId: t.id, agentId, ...args });
      expect(msg).toContain('add_links: provide files, commits or prs');
      expect(msg).toContain('Example: {"taskId":"AWM-12","commits":["abc1234"]');
    }
  });
});

describe('report_check', () => {
  it('records a check by task key, feeds the flaky registry and shows the checks in get_task view full', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'chk-a', project: 'chk-proj' });
    const t = await call<{ id: string; key: string }>('create_task', {
      title: 'checked',
      projectId: a.projectId,
      agentId: a.agentId,
    });
    const res = await call<{
      ok: true;
      check: { id: string; agentId: string; failures: unknown[]; retriedPass: unknown[] };
      flaky: { name: string; count: number }[];
    }>('report_check', {
      taskId: t.key,
      agentId: a.agentId,
      kind: 'test',
      status: 'failed',
      command: 'vitest related --run src/x.ts',
      failures: [{ file: 'x.test.ts', name: 'x > fails' }],
      retriedPass: [{ file: 'y.test.ts', name: 'y > flaky' }],
    });
    expect(res.ok).toBe(true);
    expect(res.check.agentId).toBe(a.agentId);
    expect(res.check.failures).toHaveLength(1);
    expect(res.flaky).toEqual([expect.objectContaining({ name: 'y > flaky', count: 1 })]);
    const full = await call<{ checks?: { id: string }[] }>('get_task', {
      taskId: t.id,
      agentId: a.agentId,
      view: 'full',
    });
    expect(full.checks?.map((c) => c.id)).toEqual([res.check.id]);
    const brief = await call<{ checks?: unknown }>('get_task', { taskId: t.id, agentId: a.agentId });
    expect(brief.checks).toBeUndefined();
    const bad = (await client.callTool({
      name: 'report_check',
      arguments: { taskId: t.id, agentId: a.agentId, kind: 'test', status: 'passed', command: 'x', subtaskId: 'nope' },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
  });
});
