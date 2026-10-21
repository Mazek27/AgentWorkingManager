import type { AddressInfo } from 'node:net';
import type { RegisterAgentResult, TaskDetail } from '@awm/shared';
import { type ServerType, serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from '../services/index.js';
import { createMcpHandler, type McpHandler } from './index.js';
import { RELATED_CONTEXT_CHARS, RELATED_LIMIT, relatedFor } from './related.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];
let handler: McpHandler;
let services: Services;
let httpServer: ServerType;
let client: Client;
let url: URL;

beforeAll(async () => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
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
  return res.structuredContent as T;
}

type Hit = { kind: string; taskId: string | null; context?: Record<string, string | number> };
type WithRelated = TaskDetail & { related?: Hit[] };

async function doneTask(agentId: string, projectId: string, title: string, changed: string, decision?: string) {
  const t = await call<TaskDetail>('create_task', { projectId, agentId, title });
  await call('claim_task', { taskId: t.id, agentId });
  await call('update_task', { taskId: t.id, agentId, status: 'done', summary: { changed, remaining: 'nothing' } });
  if (decision) await call('propose_decision', { projectId, agentId, title: `${title} decision`, decision });
  return t;
}

// Note: the related fts fallback matches any query word (OR); most titles below still reuse the words of earlier work.
describe('related hits on claim_task / create_task / create_tasks', () => {
  it('fts fallback: handoff and decision of earlier work, never the task itself, scoped to the project', async () => {
    vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl1', project: 'related-a' });
    const other = await call<RegisterAgentResult>('register_agent', { name: 'rl2', project: 'related-b' });
    const done = await doneTask(
      a.agentId,
      a.projectId,
      'Zorbulant importer',
      'Rebuilt the zorbulant importer',
      'Use a table as the zorbulant queue',
    );
    await doneTask(other.agentId, other.projectId, 'Zorbulant elsewhere', 'Zorbulant work in another project');

    const created = await call<WithRelated>('create_task', {
      projectId: a.projectId,
      agentId: a.agentId,
      title: 'Zorbulant importer',
    });
    expect(created.related).toBeDefined();
    const kinds = created.related!.map((h) => h.kind);
    expect(kinds).toEqual(expect.arrayContaining(['handoff', 'decision', 'task']));
    expect(created.related!.length).toBeLessThanOrEqual(RELATED_LIMIT);
    expect(created.related!.find((h) => h.kind === 'handoff')).toMatchObject({
      taskId: done.id,
      context: { changed: 'Rebuilt the zorbulant importer' },
    });
    expect(created.related!.find((h) => h.kind === 'decision')?.context).toMatchObject({
      decision: 'Use a table as the zorbulant queue',
    });
    expect(created.related!.some((h) => h.taskId === created.id)).toBe(false);
    expect(JSON.stringify(created.related)).not.toContain('Zorbulant elsewhere');

    const claimed = await call<WithRelated>('claim_task', { view: 'full', taskId: created.id, agentId: a.agentId });
    expect(claimed.related!.map((h) => h.kind)).toEqual(expect.arrayContaining(['handoff', 'decision']));
    expect(claimed.related!.some((h) => h.taskId === created.id)).toBe(false);
  });

  it('fts fallback matches any word: a long title + description that only partly overlaps still finds earlier work', async () => {
    vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl8', project: 'related-h' });
    const done = await doneTask(a.agentId, a.projectId, 'Wibbleflux scheduler', 'Reworked the wibbleflux scheduler');
    const created = await call<WithRelated>('create_task', {
      projectId: a.projectId,
      agentId: a.agentId,
      title: 'Extend the wibbleflux scheduler with retries',
      description:
        'Failed runs should be retried with a backoff and the result shown in the overview page of the board.',
    });
    expect(created.related?.some((h) => h.kind === 'handoff' && h.taskId === done.id)).toBe(true);
    expect(created.related!.some((h) => h.taskId === created.id)).toBe(false);
  });

  it('create_tasks puts related on items and never lists a task of the same batch', async () => {
    vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl3', project: 'related-c' });
    const done = await doneTask(a.agentId, a.projectId, 'Gloomfax cache', 'Tuned the gloomfax cache');
    const res = await call<{ tasks: WithRelated[] }>('create_tasks', {
      projectId: a.projectId,
      agentId: a.agentId,
      tasks: [{ title: 'Gloomfax cache' }, { title: 'Gloomfax cache' }],
    });
    const batch = new Set(res.tasks.map((t) => t.id));
    for (const t of res.tasks) {
      expect(t.related?.some((h) => h.taskId === done.id)).toBe(true);
      expect(t.related!.some((h) => h.taskId && batch.has(h.taskId))).toBe(false);
    }
  });

  it('claim_task: brief by default (no related, but dependencyHandoffs and wipWarning); view full adds related', async () => {
    vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl9', project: 'related-i' });
    services.projects.update(a.projectId, { wipLimit: 1 });
    const dep = await doneTask(a.agentId, a.projectId, 'Quibblewomp base', 'Built the quibblewomp base');
    const mk = (title: string) =>
      call<TaskDetail>('create_task', { projectId: a.projectId, agentId: a.agentId, title, blockedBy: [dep.id] });
    const first = await mk('Quibblewomp base follow-up');
    const second = await mk('Quibblewomp base second');
    type Claimed = WithRelated & { dependencyHandoffs?: Array<{ taskId: string }>; wipWarning?: string };

    const brief = await call<Claimed>('claim_task', { taskId: first.id, agentId: a.agentId });
    expect(brief).toMatchObject({ id: first.id, status: 'in_progress' });
    expect(brief).not.toHaveProperty('related');
    expect(brief).not.toHaveProperty('activity');
    expect(brief.dependencyHandoffs?.map((h) => h.taskId)).toEqual([dep.id]);

    const full = await call<Claimed>('claim_task', { taskId: second.id, agentId: a.agentId, view: 'full' });
    expect(full.related?.some((h) => h.kind === 'handoff' && h.taskId === dep.id)).toBe(true);
    expect(full).toHaveProperty('activity');
    expect(full.dependencyHandoffs?.map((h) => h.taskId)).toEqual([dep.id]);
    expect(full.wipWarning).toContain('WIP limit exceeded');

    const third = await mk('Quibblewomp base third');
    const briefWip = await call<Claimed>('claim_task', { taskId: third.id, agentId: a.agentId });
    expect(briefWip).not.toHaveProperty('related');
    expect(briefWip.wipWarning).toContain('WIP limit exceeded');
  });

  it('has no related key when nothing matches', async () => {
    vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl4', project: 'related-d' });
    const t = await call<WithRelated>('create_task', {
      projectId: a.projectId,
      agentId: a.agentId,
      title: 'Plinkwhistle unique',
    });
    expect(t).not.toHaveProperty('related');
    expect(await call<WithRelated>('claim_task', { taskId: t.id, agentId: a.agentId })).not.toHaveProperty('related');
  });

  it('hybrid: searches with mode hybrid, kinds, project and a query of title + description cut to 200 chars', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl5', project: 'related-e' });
    const spy = vi.spyOn(services.search, 'searchHybrid').mockResolvedValue({ mode: 'hybrid', results: [] } as never);
    const description = 'd'.repeat(500);
    await call('create_task', { projectId: a.projectId, agentId: a.agentId, title: 'Hybridtitle', description });
    expect(spy).toHaveBeenCalledTimes(1);
    const q = spy.mock.calls[0]![0];
    expect(q).toMatchObject({
      mode: 'hybrid',
      projectId: a.projectId,
      kinds: ['handoff', 'decision', 'task', 'project_notes'],
    });
    expect(q.q).toBe(`Hybridtitle ${description}`.slice(0, 200));
    spy.mockRestore();
  });

  it('keeps at most 5 hits and cuts context to 300 chars', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl6', project: 'related-f' });
    const long = 'x'.repeat(1000);
    const t = await doneTask(a.agentId, a.projectId, 'Snarfle long', long);
    const hit = (i: number) => ({
      id: `h${i}`,
      kind: 'handoff',
      taskId: t.id,
      taskKey: null,
      taskTitle: 't',
      taskStatus: 'done',
      projectName: 'p',
      title: 'T',
      snippet: 's',
      date: null,
    });
    const spy = vi
      .spyOn(services.search, 'searchHybrid')
      .mockResolvedValue({ mode: 'hybrid', results: Array.from({ length: 9 }, (_, i) => hit(i)) } as never);
    const created = await call<WithRelated>('create_task', {
      projectId: a.projectId,
      agentId: a.agentId,
      title: 'Snarfle again',
    });
    spy.mockRestore();
    expect(created.related).toHaveLength(RELATED_LIMIT);
    expect(String(created.related![0]!.context!.changed).length).toBeLessThanOrEqual(RELATED_CONTEXT_CHARS);
  });

  it('a rejecting search does not fail the call', async () => {
    const a = await call<RegisterAgentResult>('register_agent', { name: 'rl7', project: 'related-g' });
    const spy = vi.spyOn(services.search, 'searchHybrid').mockRejectedValue(new Error('boom'));
    const t = await call<WithRelated>('create_task', {
      projectId: a.projectId,
      agentId: a.agentId,
      title: 'Rejected search',
    });
    expect(t.title).toBe('Rejected search');
    expect(t).not.toHaveProperty('related');
    spy.mockRestore();
  });

  it('a search that never resolves yields [] after the timeout (and claim_task would not hang on it)', async () => {
    const never = { searchHybrid: () => new Promise(() => {}) } as unknown as Services['search'];
    const started = Date.now();
    const out = await relatedFor(
      { search: never, tasks: services.tasks, decisions: services.decisions },
      { projectId: 'p', title: 'anything', excludeTaskIds: [], visible: 'all' as never, timeoutMs: 50 },
    );
    expect(out).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
