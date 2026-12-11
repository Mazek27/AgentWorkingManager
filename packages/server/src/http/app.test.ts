import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AWM_PROTOCOL_VERSION,
  CreateTasksResultSchema,
  type Decision,
  HealthSchema,
  MAX_BULK_TASKS,
  MetaSchema,
  type Milestone,
  type MilestoneForecast,
  MilestoneForecastSchema,
  type MilestoneWithCounts,
  OverviewSchema,
  OverviewSummarySchema,
  ProjectChangelogSchema,
  ProjectDigestSchema,
  ProjectDigestSettingsSchema,
  ProjectMetricsSchema,
  ReviewReportSchema,
  ReviewSettingsSchema,
  RunReviewResultSchema,
  ScheduleRunResultSchema,
  ScheduleSchema,
  SESSION_GAP_MS,
  SearchResultSchema,
  TimelineSchema,
} from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { allowedHostsFromEnv } from '../server.js';
import { createServices, registerAgentResult, type Services } from '../services/index.js';
import { healthRoutes, metaRoutes } from './routes/meta.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

let app: Hono;
let bus: EventBus;
let services: Services;
let close: () => void;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  bus = new EventBus();
  services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
  // Hono's app.request() sets no Host header; default to the allowed one unless a test overrides it.
  const rawRequest = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return rawRequest(input, { ...init, headers });
  }) as typeof app.request;
  close = () => sqlite.close();
});

afterEach(() => close());

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function createProject(name = 'demo') {
  const res = await app.request('/api/projects', json('POST', { name }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; name: string };
}

describe('REST', () => {
  it('creates and lists projects with taskCounts', async () => {
    const p = await createProject();
    const res = await app.request('/api/projects');
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; taskCounts: Record<string, number> }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(p.id);
    expect(list[0]!.taskCounts).toEqual({ total: 0, todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 });

    const one = await app.request(`/api/projects/${p.id}`);
    expect(one.status).toBe(200);
    const patched = await app.request(`/api/projects/${p.id}`, json('PATCH', { description: 'hi' }));
    expect(((await patched.json()) as { description: string }).description).toBe('hi');
  });

  it('dueDate: create and PATCH round-trip it, a bad date is 400, null clears', async () => {
    const p = await createProject();
    const created = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'D', dueDate: '2026-10-20' }),
    );
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string; dueDate: string | null };
    expect(task.dueDate).toBe('2026-10-20');
    for (const bad of ['2026-02-30', 'abc', '2026-10-20T00:00:00Z']) {
      expect((await app.request(`/api/tasks/${task.id}`, json('PATCH', { dueDate: bad }))).status).toBe(400);
    }
    const patched = await app.request(`/api/tasks/${task.id}`, json('PATCH', { dueDate: '2026-11-01' }));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { dueDate: string | null }).dueDate).toBe('2026-11-01');
    const cleared = await app.request(`/api/tasks/${task.id}`, json('PATCH', { dueDate: null }));
    expect(((await cleared.json()) as { dueDate: string | null }).dueDate).toBeNull();
    expect(
      (await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'E', dueDate: 'soon' }))).status,
    ).toBe(400);
  });

  it('task lifecycle: create with subtasks, promote parent, note, activity, delete', async () => {
    const p = await createProject();
    const created = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'T1', subtasks: ['a', 'b'] }),
    );
    expect(created.status).toBe(201);
    const task = (await created.json()) as {
      id: string;
      status: string;
      subtasks: Array<{ id: string }>;
      subtaskCounts: { total: number };
    };
    expect(task.status).toBe('todo');
    expect(task.subtasks).toHaveLength(2);
    expect(task.subtaskCounts.total).toBe(2);

    const sub = await app.request(`/api/subtasks/${task.subtasks[0]!.id}`, json('PATCH', { status: 'in_progress' }));
    expect(sub.status).toBe(200);
    expect(((await sub.json()) as { status: string }).status).toBe('in_progress');

    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as { status: string };
    expect(detail.status).toBe('in_progress');

    const note = await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: 'hello' }));
    expect(note.status).toBe(200);
    expect(((await note.json()) as { noteEntries: Array<{ body: string }> }).noteEntries.map((e) => e.body)).toEqual([
      'hello',
    ]);

    const added = await app.request(`/api/tasks/${task.id}/subtasks`, json('POST', { titles: ['c'] }));
    expect(added.status).toBe(201);
    expect((await added.json()) as unknown[]).toHaveLength(1);

    const tasks = await app.request(`/api/projects/${p.id}/tasks?status=in_progress`);
    expect(((await tasks.json()) as unknown[]).length).toBe(1);

    const activity = await app.request(`/api/projects/${p.id}/activity?limit=5`);
    const acts = (await activity.json()) as Array<{ type: string; agentId: string | null }>;
    expect(acts.length).toBeGreaterThan(0);
    expect(acts.length).toBeLessThanOrEqual(5);
    expect(acts.every((a) => a.agentId === null)).toBe(true);
    expect(acts.map((a) => a.type)).toContain('note.added');

    const agents = await app.request(`/api/projects/${p.id}/agents`);
    expect(await agents.json()).toEqual([]);
    expect(await (await app.request('/api/agents')).json()).toEqual([]);

    const del = await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe('');
    const gone = await app.request(`/api/tasks/${task.id}`);
    expect(gone.status).toBe(404);
  });

  it('deletes subtasks with an empty 204', async () => {
    const p = await createProject();
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T', subtasks: ['x'] }))
    ).json()) as { subtasks: Array<{ id: string }> };
    const res = await app.request(`/api/subtasks/${task.subtasks[0]!.id}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('returns JSON 404 for unknown resources', async () => {
    const res = await app.request('/api/tasks/nope');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { error: string }).error).toMatch(/not found/i);

    expect((await app.request('/api/projects/nope')).status).toBe(404);
    expect((await app.request('/api/projects/nope/tasks')).status).toBe(404);
    expect((await app.request('/api/subtasks/nope', json('PATCH', { status: 'done' }))).status).toBe(404);
    const unknownRoute = await app.request('/api/does-not-exist');
    expect(unknownRoute.status).toBe(404);
    expect(((await unknownRoute.json()) as { error: string }).error).toBeTruthy();
  });

  describe('soft delete', () => {
    const setup = async () => {
      const p = await createProject();
      const res = await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T', subtasks: ['a', 'b'] }));
      const task = (await res.json()) as { id: string; subtasks: Array<{ id: string }> };
      return { p, task };
    };

    it('DELETE is soft: GET 404, GET ?includeDeleted=true returns deletedAt, POST /restore returns the task', async () => {
      const { p, task } = await setup();
      expect((await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' })).status).toBe(204);
      const gone = await app.request(`/api/tasks/${task.id}`);
      expect(gone.status).toBe(404);
      expect(await gone.json()).toEqual({ error: `Task not found: ${task.id} (deleted; restore_task to undo)` });
      expect((await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' })).status).toBe(404);
      const trashed = await app.request(`/api/tasks/${task.id}?includeDeleted=true`);
      expect(trashed.status).toBe(200);
      expect(((await trashed.json()) as { deletedAt: string | null }).deletedAt).toEqual(expect.any(String));
      expect(await (await app.request(`/api/projects/${p.id}/tasks`)).json()).toEqual([]);
      const deleted = (await (await app.request(`/api/projects/${p.id}/tasks?deleted=true`)).json()) as Array<{
        id: string;
      }>;
      expect(deleted.map((t) => t.id)).toEqual([task.id]);
      const projects = (await (await app.request('/api/projects')).json()) as Array<{ taskCounts: { total: number } }>;
      expect(projects[0]!.taskCounts.total).toBe(0);

      const restored = await app.request(`/api/tasks/${task.id}/restore`, { method: 'POST' });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({ id: task.id, deletedAt: null, subtasks: [{}, {}] });
      expect((await app.request(`/api/tasks/${task.id}`)).status).toBe(200);
    });

    it('restore returns 409 for live rows and 404 for unknown ids; works without a body', async () => {
      const { task } = await setup();
      const live = await app.request(`/api/tasks/${task.id}/restore`, { method: 'POST' });
      expect(live.status).toBe(409);
      expect(await live.json()).toEqual({ error: 'Task is not deleted' });
      expect((await app.request('/api/tasks/nope/restore', { method: 'POST' })).status).toBe(404);
      expect((await app.request('/api/subtasks/nope/restore', { method: 'POST' })).status).toBe(404);
      const sub = task.subtasks[0]!.id;
      expect((await app.request(`/api/subtasks/${sub}/restore`, { method: 'POST' })).status).toBe(409);
      expect((await app.request(`/api/subtasks/${sub}`, { method: 'DELETE' })).status).toBe(204);
      expect((await app.request(`/api/subtasks/${sub}`, json('PATCH', { status: 'done' }))).status).toBe(404);
      const ok = await app.request(`/api/subtasks/${sub}/restore`, { method: 'POST' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ id: sub, deletedAt: null });
      await app.request(`/api/subtasks/${sub}`, { method: 'DELETE' });
      await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' });
      const parentGone = await app.request(`/api/subtasks/${sub}/restore`, { method: 'POST' });
      expect(parentGone.status).toBe(409);
      expect(await parentGone.json()).toEqual({ error: 'Parent task is deleted; restore the task first' });
    });

    it('GET /api/projects/:id/trash lists deleted tasks and subtasks', async () => {
      const { p, task } = await setup();
      const other = (await (
        await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'Other', subtasks: ['x'] }))
      ).json()) as { id: string; subtasks: Array<{ id: string }> };
      expect(await (await app.request(`/api/projects/${p.id}/trash`)).json()).toEqual({ tasks: [], subtasks: [] });
      await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' });
      await app.request(`/api/subtasks/${other.subtasks[0]!.id}`, { method: 'DELETE' });
      const trash = (await (await app.request(`/api/projects/${p.id}/trash`)).json()) as {
        tasks: Array<{ id: string }>;
        subtasks: Array<{ id: string; taskTitle: string }>;
      };
      expect(trash.tasks.map((t) => t.id)).toEqual([task.id]);
      expect(trash.tasks[0]).toHaveProperty('hasNotes', false);
      expect(trash.tasks[0]).not.toHaveProperty('notes');
      expect(trash.subtasks.map((s) => [s.id, s.taskTitle])).toEqual([[other.subtasks[0]!.id, 'Other']]);
      expect((await app.request('/api/projects/nope/trash')).status).toBe(404);
      expect((await app.request(`/api/tasks/${task.id}?includeDeleted=maybe`)).status).toBe(400);
    });

    it('GET /api/projects/:id/counts matches trash, archivedCount and live tasks per status', async () => {
      const { p, task } = await setup();
      const other = (await (
        await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'Other', subtasks: ['x'] }))
      ).json()) as { id: string; subtasks: Array<{ id: string }> };
      const zero = { trash: { tasks: 0, subtasks: 0 }, archived: 0 };
      const counts = async () =>
        (await (await app.request(`/api/projects/${p.id}/counts`)).json()) as typeof zero & {
          byStatus: Record<string, number>;
        };
      expect(await counts()).toEqual({
        ...zero,
        byStatus: { todo: 2, in_progress: 0, in_review: 0, done: 0, blocked: 0 },
      });
      await app.request(`/api/tasks/${other.id}`, json('PATCH', { status: 'done' }));
      await app.request(`/api/projects/${p.id}/archive-done`, json('POST', { olderThanDays: 0 }));
      await app.request(`/api/subtasks/${other.subtasks[0]!.id}`, { method: 'DELETE' });
      await app.request(`/api/tasks/${task.id}`, { method: 'DELETE' });
      const c = await counts();
      expect(c).toEqual({
        trash: { tasks: 1, subtasks: 1 },
        archived: 1,
        byStatus: { todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 },
      });
      const trash = (await (await app.request(`/api/projects/${p.id}/trash`)).json()) as {
        tasks: unknown[];
        subtasks: unknown[];
      };
      expect([trash.tasks.length, trash.subtasks.length]).toEqual([c.trash.tasks, c.trash.subtasks]);
      const list = (await (await app.request('/api/projects')).json()) as Array<{ id: string; archivedCount: number }>;
      expect(list.find((x) => x.id === p.id)?.archivedCount).toBe(c.archived);
      expect((await app.request('/api/projects/nope/counts')).status).toBe(404);
    });
  });

  it('returns 400 with zod details for invalid bodies and queries', async () => {
    const res = await app.request('/api/projects', json('POST', { name: '' }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; details: unknown[] };
    expect(body.error).toBe('Validation failed');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThan(0);

    const malformed = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);

    const p = await createProject();
    const badQuery = await app.request(`/api/projects/${p.id}/tasks?status=bogus`);
    expect(badQuery.status).toBe(400);
  });

  it('returns 409 for duplicate project names', async () => {
    await createProject('dup');
    const res = await app.request('/api/projects', json('POST', { name: 'dup' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBeTruthy();
  });

  it('serves a placeholder page when the UI is not built, and keeps /api JSON', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('pnpm build');
  });

  it('mounts the MCP handler at /mcp', async () => {
    const res = await app.request('/mcp', { method: 'POST' });
    expect(res.status).toBeGreaterThan(0);
  });
});

type Act = { type: string; agentId: string | null; agentName: string | null; payload: Record<string, unknown> };
type Detail = {
  id: string;
  status: string;
  assignedAgentId: string | null;
  subtasks: Array<{ id: string; title: string; status: string }>;
  activity: Act[];
};

describe('x-awm-agent-id header', () => {
  const asAgent = (agentId: string, method: string, body?: unknown): RequestInit => {
    const init = json(method, body);
    return { ...init, headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': agentId } };
  };

  it('attributes REST mutations to a known agent and assigns tasks it creates', async () => {
    const { agent, project } = services.agents.register({ name: 'hook-agent', project: 'demo' });
    const created = await app.request(
      '/api/tasks',
      asAgent(agent.id, 'POST', { projectId: project.id, title: 'T', subtasks: ['a'], agentId: 'ignored-body-id' }),
    );
    expect(created.status).toBe(201);
    const task = (await created.json()) as Detail;
    expect(task.assignedAgentId).toBe(agent.id);
    expect(task.activity.every((a) => a.agentId === agent.id && a.agentName === 'hook-agent')).toBe(true);

    const sub = await app.request(
      `/api/subtasks/${task.subtasks[0]!.id}`,
      asAgent(agent.id, 'PATCH', { status: 'done' }),
    );
    expect(sub.status).toBe(200);
    const noted = (await (
      await app.request(`/api/tasks/${task.id}/notes`, asAgent(agent.id, 'POST', { text: 'hi' }))
    ).json()) as Detail;
    expect(noted.activity[0]).toMatchObject({ type: 'note.added', agentId: agent.id, agentName: 'hook-agent' });
    expect(noted.activity.find((a) => a.type === 'subtask.status_changed')?.agentName).toBe('hook-agent');

    const patched = await app.request(`/api/projects/${project.id}`, asAgent(agent.id, 'PATCH', { description: 'x' }));
    expect(patched.status).toBe(200);
    const acts = (await (await app.request(`/api/projects/${project.id}/activity?limit=1`)).json()) as Act[];
    expect(acts[0]).toMatchObject({ type: 'project.updated', agentName: 'hook-agent' });
  });

  it('POST /api/projects/:id/tasks/bulk creates the batch (201, key-based blockedBy); header assigns; errors roll back', async () => {
    const { agent, project } = services.agents.register({ name: 'bulk-agent', project: 'demo' });
    const bulk = (body: unknown, init = asAgent(agent.id, 'POST', body)) =>
      app.request(`/api/projects/${project.id}/tasks/bulk`, init);
    const created = await bulk({
      tasks: [
        { key: 'b', title: 'B', blockedBy: ['a'] },
        { key: 'a', title: 'A', subtasks: ['one'] },
      ],
      agentId: 'ignored-body-id',
    });
    expect(created.status).toBe(201);
    const result = CreateTasksResultSchema.parse(await created.json());
    const [b, a] = result.tasks;
    expect(result.tasks.map((t) => [t.key, t.title, t.position])).toEqual([
      ['b', 'B', 1],
      ['a', 'A', 2],
    ]);
    expect(b).toMatchObject({ blockedBy: [a!.id], isReady: false });
    expect(a!.subtaskIds).toHaveLength(1);
    const detail = (await (await app.request(`/api/tasks/${a!.id}`)).json()) as Detail;
    expect(detail.assignedAgentId).toBe(agent.id);
    expect(detail.activity.find((x) => x.type === 'task.created')?.agentName).toBe('bulk-agent');

    // UI (no header): unassigned.
    const ui = await bulk({ tasks: [{ title: 'UI' }] }, json('POST', { tasks: [{ title: 'UI' }] }));
    expect(ui.status).toBe(201);
    const uiTask = CreateTasksResultSchema.parse(await ui.json()).tasks[0]!;
    expect(((await (await app.request(`/api/tasks/${uiTask.id}`)).json()) as Detail).assignedAgentId).toBeNull();

    const listed = async () =>
      ((await (await app.request(`/api/projects/${project.id}/tasks`)).json()) as unknown[]).length;
    const before = await listed();
    expect((await bulk({ tasks: [] })).status).toBe(400);
    expect(
      (
        await bulk({
          tasks: [
            { key: 'x', title: 'X' },
            { key: 'x', title: 'Y' },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (await bulk({ tasks: Array.from({ length: MAX_BULK_TASKS + 1 }, (_, i) => ({ title: `T${i}` })) })).status,
    ).toBe(400);
    expect((await bulk({ tasks: [{ title: 'X' }, { title: 'Y', blockedBy: ['nope'] }] })).status).toBe(404);
    const cycle = await bulk({
      tasks: [
        { key: 'x', title: 'X', blockedBy: ['y'] },
        { key: 'y', title: 'Y', blockedBy: ['x'] },
      ],
    });
    expect(cycle.status).toBe(409);
    expect(((await cycle.json()) as { error: string }).error).toMatch(/^Dependency cycle: /);
    expect(await listed()).toBe(before);
    expect((await app.request('/api/projects/nope/tasks/bulk', json('POST', { tasks: [{ title: 'X' }] }))).status).toBe(
      404,
    );
  });

  it('PATCH assignedAgentId with x-awm-agent-id of a non-holder returns 409 while the holder is live', async () => {
    const { agent: holder, project } = services.agents.register({ name: 'holder', project: 'demo' });
    const { agent: other } = services.agents.register({ name: 'other', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'T' });
    services.tasks.claim(task.id, holder.id);

    const res = await app.request(`/api/tasks/${task.id}`, asAgent(other.id, 'PATCH', { assignedAgentId: other.id }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Task is held by holder; use claim_task' });

    // the UI (no header) may still reassign or unassign
    const ui = await app.request(`/api/tasks/${task.id}`, json('PATCH', { assignedAgentId: null }));
    expect(ui.status).toBe(200);
    expect(((await ui.json()) as Detail).assignedAgentId).toBeNull();
  });

  it('ignores unknown agent ids (actor = null) and keeps UI tasks unassigned', async () => {
    const p = await createProject();
    const res = await app.request('/api/tasks', asAgent('no-such-agent', 'POST', { projectId: p.id, title: 'T' }));
    expect(res.status).toBe(201);
    const task = (await res.json()) as Detail;
    expect(task.assignedAgentId).toBeNull();
    expect(task.activity[0]).toMatchObject({ type: 'task.created', agentId: null, agentName: null });

    const plain = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'U', agentId: 'x' }))
    ).json()) as Detail;
    expect(plain.assignedAgentId).toBeNull();
    expect(plain.activity[0]!.agentId).toBeNull();
  });
});

describe('claim/release REST', () => {
  const asAgent = (agentId: string, method: string, body?: unknown): RequestInit => {
    const init = body === undefined ? { method } : json(method, body);
    return { ...init, headers: { ...((init.headers as Record<string, string>) ?? {}), 'x-awm-agent-id': agentId } };
  };
  const setup = () => {
    const { agent, project } = services.agents.register({ name: 'cli-agent', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'T' });
    return { agent, project, task };
  };

  it('claim assigns the task to the header agent and returns TaskDetail', async () => {
    const { agent, task } = setup();
    const res = await app.request(`/api/tasks/${task.id}/claim`, asAgent(agent.id, 'POST'));
    expect(res.status).toBe(200);
    const detail = (await res.json()) as Detail;
    expect(detail).toMatchObject({ id: task.id, status: 'in_progress', assignedAgentId: agent.id });
    expect(detail.subtasks).toEqual([]);
    expect(detail.activity.map((a) => a.type)).toContain('task.claimed');
  });

  it('claim without header returns 400', async () => {
    const { task } = setup();
    const res = await app.request(`/api/tasks/${task.id}/claim`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Claiming requires a registered agent: send x-awm-agent-id' });
    expect(services.tasks.get(task.id)!.status).toBe('todo');
  });

  it('claim with unknown agent id returns 400', async () => {
    const { task } = setup();
    const res = await app.request(`/api/tasks/${task.id}/claim`, asAgent('no-such-agent', 'POST'));
    expect(res.status).toBe(400);
    const rel = await app.request(`/api/tasks/${task.id}/release`, asAgent('no-such-agent', 'POST', {}));
    expect(rel.status).toBe(400);
  });

  it('claim of an unknown task returns 404', async () => {
    const { agent } = setup();
    const res = await app.request('/api/tasks/nope/claim', asAgent(agent.id, 'POST'));
    expect(res.status).toBe(404);
  });

  it('claim of a task held by a live agent returns 409', async () => {
    const { agent, project, task } = setup();
    const { agent: other } = services.agents.register({ name: 'other', project: project.name });
    services.tasks.claim(task.id, other.id);
    const res = await app.request(`/api/tasks/${task.id}/claim`, asAgent(agent.id, 'POST'));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/^Task is held by other \(last seen /);
  });

  it('release unassigns and returns in_progress task to todo', async () => {
    const { agent, task } = setup();
    services.tasks.claim(task.id, agent.id);
    // no body at all is accepted
    const res = await app.request(`/api/tasks/${task.id}/release`, asAgent(agent.id, 'POST'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: task.id, status: 'todo', assignedAgentId: null });
    const again = await app.request(`/api/tasks/${task.id}/release`, asAgent(agent.id, 'POST', {}));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Task is not assigned to you' });
  });

  it('release with note appends note.added', async () => {
    const { agent, task } = setup();
    services.tasks.claim(task.id, agent.id);
    const res = await app.request(`/api/tasks/${task.id}/release`, asAgent(agent.id, 'POST', { note: 'over to you' }));
    expect(res.status).toBe(200);
    const detail = (await res.json()) as Detail & { notes: string | null; noteEntries: Array<{ body: string }> };
    expect(detail.notes).toBeNull();
    expect(detail.noteEntries.map((e) => e.body)).toEqual(['over to you']);
    expect(detail.activity.map((a) => a.type)).toEqual(expect.arrayContaining(['task.released', 'note.added']));
    const bad = await app.request(`/api/tasks/${task.id}/release`, asAgent(agent.id, 'POST', { note: '' }));
    expect(bad.status).toBe(400);
  });
});

describe('task dependencies over REST', () => {
  const asAgent = (agentId: string, method: string, body?: unknown): RequestInit => {
    const init = json(method, body);
    return { ...init, headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': agentId } };
  };
  type Row = { id: string; blockedBy: string[]; isReady: boolean };

  it('PATCH blockedBy: 404 unknown, 409 self/cycle; GET tasks returns blockedBy and isReady', async () => {
    const p = await createProject();
    const post = async (body: Record<string, unknown>) =>
      (await (await app.request('/api/tasks', json('POST', { projectId: p.id, ...body }))).json()) as Row;
    const a = await post({ title: 'A' });
    const b = await post({ title: 'B', blockedBy: [a.id] });
    expect(b).toMatchObject({ blockedBy: [a.id], isReady: false });

    const unknown = await app.request(`/api/tasks/${a.id}`, json('PATCH', { blockedBy: ['nope'] }));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Task not found: nope' });
    const self = await app.request(`/api/tasks/${a.id}`, json('PATCH', { blockedBy: [a.id] }));
    expect(self.status).toBe(409);
    const cycle = await app.request(`/api/tasks/${a.id}`, json('PATCH', { blockedBy: [b.id] }));
    expect(cycle.status).toBe(409);
    expect(await cycle.json()).toEqual({ error: `Dependency cycle: #${a.id} -> #${b.id} -> #${a.id}` });
    const tooMany = await app.request(
      `/api/tasks/${a.id}`,
      json('PATCH', { blockedBy: Array.from({ length: 21 }, (_, i) => `t${i}`) }),
    );
    expect(tooMany.status).toBe(400);

    const rows = (await (await app.request(`/api/projects/${p.id}/tasks`)).json()) as Row[];
    expect(rows.map((r) => [r.id, r.blockedBy, r.isReady])).toEqual([
      [a.id, [], true],
      [b.id, [a.id], false],
    ]);
    const detail = (await (await app.request(`/api/tasks/${a.id}`)).json()) as { blocks: Array<{ id: string }> };
    expect(detail.blocks.map((t) => t.id)).toEqual([b.id]);
  });

  it('x-awm-agent-id gates not-ready in_progress with 409; a UI request is allowed', async () => {
    const { agent, project } = services.agents.register({ name: 'gated', project: 'demo' });
    const a = services.tasks.create({ projectId: project.id, title: 'A' });
    const b = services.tasks.create({ projectId: project.id, title: 'B', subtasks: ['s'], blockedBy: [a.id] });

    const patch = await app.request(`/api/tasks/${b.id}`, asAgent(agent.id, 'PATCH', { status: 'in_progress' }));
    expect(patch.status).toBe(409);
    expect(((await patch.json()) as { error: string }).error).toMatch(/is waiting on: #/);
    const sub = await app.request(`/api/subtasks/${b.subtasks[0]!.id}`, asAgent(agent.id, 'PATCH', { status: 'done' }));
    expect(sub.status).toBe(409);
    const sync = await app.request(
      `/api/tasks/${b.id}/subtasks/sync`,
      asAgent(agent.id, 'PUT', { items: [{ title: 's', status: 'in_progress' }] }),
    );
    expect(sync.status).toBe(409);

    const ui = await app.request(`/api/tasks/${b.id}`, json('PATCH', { status: 'in_progress' }));
    expect(ui.status).toBe(200);
    expect(await ui.json()).toMatchObject({ status: 'in_progress', isReady: false });
  });
});

describe('task relations over REST', () => {
  type Result = {
    taskId: string;
    relations: Array<{ id: string; relation: string }>;
    added: number;
    removed: number;
    closed: boolean;
  };

  it('POST links, GET task / project relations show it, DELETE unlinks', async () => {
    const p = await createProject();
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const b = services.tasks.create({ projectId: p.id, title: 'B' });
    const res = await app.request(
      `/api/tasks/${a.id}/relations`,
      json('POST', { kind: 'duplicates', targets: [b.id], close: true }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      taskId: a.id,
      added: 1,
      removed: 0,
      closed: true,
      relations: [{ id: b.id, relation: 'duplicates' }],
    });
    const detail = (await (await app.request(`/api/tasks/${b.id}`)).json()) as { relations: Result['relations'] };
    expect(detail.relations.map((r) => [r.id, r.relation])).toEqual([[a.id, 'duplicatedBy']]);
    const edges = await app.request(`/api/projects/${p.id}/relations`);
    expect(await edges.json()).toMatchObject([{ taskId: a.id, relatedTaskId: b.id, kind: 'duplicates' }]);

    const del = await app.request(`/api/tasks/${b.id}/relations/${a.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ taskId: b.id, relations: [], removed: 1 });
    const again = (await (
      await app.request(`/api/tasks/${b.id}/relations/${a.id}`, { method: 'DELETE' })
    ).json()) as Result;
    expect(again.removed).toBe(0);
  });

  it('400 invalid body, 404 unknown task / project, 409 self and kind conflict', async () => {
    const p = await createProject();
    const a = services.tasks.create({ projectId: p.id, title: 'A' });
    const b = services.tasks.create({ projectId: p.id, title: 'B' });
    const post = (id: string, body: unknown) => app.request(`/api/tasks/${id}/relations`, json('POST', body));
    expect((await post(a.id, { kind: 'duplicates', targets: [a.id, b.id] })).status).toBe(400);
    expect((await post(a.id, { kind: 'relates', targets: [b.id], close: true })).status).toBe(400);
    const unknown = await post(a.id, { kind: 'relates', targets: ['nope'] });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Task not found: nope' });
    expect((await app.request(`/api/tasks/nope/relations/${a.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await app.request('/api/projects/nope/relations')).status).toBe(404);
    const self = await post(a.id, { kind: 'relates', targets: [a.id] });
    expect(self.status).toBe(409);
    expect(await self.json()).toEqual({ error: `Task #${a.id} cannot be related to itself` });
    expect((await post(a.id, { kind: 'relates', targets: [b.id] })).status).toBe(200);
    const conflict = await post(b.id, { kind: 'duplicates', targets: [a.id] });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: `#${b.id} and #${a.id} are already related (#${b.id} relates to #${a.id}); unlink_tasks first`,
    });
  });
});

describe('PUT /api/tasks/:id/subtasks/sync', () => {
  it('mirrors items end-to-end: update, create, prune', async () => {
    const { agent, project } = services.agents.register({ name: 'hook-agent', project: 'demo' });
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c'] }))
    ).json()) as Detail;
    const url = `/api/tasks/${task.id}/subtasks/sync`;

    const res = await app.request(url, {
      ...json('PUT', {
        items: [
          { title: 'a', status: 'done' },
          { title: 'd', status: 'in_progress' },
        ],
      }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(res.status).toBe(200);
    const synced = (await res.json()) as Detail;
    expect(synced.status).toBe('in_progress');
    expect(synced.subtasks.map((s) => [s.title, s.status])).toEqual([
      ['a', 'done'],
      ['b', 'todo'],
      ['c', 'todo'],
      ['d', 'in_progress'],
    ]);
    expect(synced.activity[0]!.agentName).toBe('hook-agent');

    const pruned = (await (
      await app.request(url, json('PUT', { items: [{ title: 'd', status: 'done' }], prune: true }))
    ).json()) as Detail;
    expect(pruned.subtasks.map((s) => [s.title, s.status])).toEqual([['d', 'done']]);
    expect(
      pruned.activity
        .filter((a) => a.type === 'subtask.deleted')
        .map((a) => a.payload.title)
        .sort(),
    ).toEqual(['a', 'b', 'c']);
  });

  it('returns 404 for an unknown task and 400 for an invalid body', async () => {
    const missing = await app.request('/api/tasks/nope/subtasks/sync', json('PUT', { items: [] }));
    expect(missing.status).toBe(404);

    const p = await createProject();
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T' }))
    ).json()) as Detail;
    const url = `/api/tasks/${task.id}/subtasks/sync`;
    expect((await app.request(url, json('PUT', { items: [{ title: 'x', status: 'bogus' }] }))).status).toBe(400);
    expect((await app.request(url, json('PUT', { items: [{ title: '', status: 'todo' }] }))).status).toBe(400);
    expect((await app.request(url, json('PUT', {}))).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ title: `t${i}`, status: 'todo' }));
    expect((await app.request(url, json('PUT', { items: tooMany }))).status).toBe(400);
  });
});

describe('CSRF guard', () => {
  const post = (headers: Record<string, string>, url = 'http://localhost:4000/api/projects') =>
    app.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ name: `p-${Math.random()}` }),
    });

  it('rejects a foreign Origin on writes with 403', async () => {
    const res = await post({ origin: 'http://evil.example', host: 'localhost:4000' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden origin' });
    const del = await app.request('/api/tasks/x', { method: 'DELETE', headers: { origin: 'http://evil.example' } });
    expect(del.status).toBe(403);
  });

  it('allows own origin, Vite dev origin and requests without Origin', async () => {
    expect((await post({})).status).toBe(201);
    expect((await post({ origin: 'http://localhost:4000', host: 'localhost:4000' })).status).toBe(201);
    expect((await post({ origin: 'http://127.0.0.1:4000', host: '127.0.0.1:4000' })).status).toBe(201);
    expect((await post({ origin: 'http://localhost:5173', host: 'localhost:4000' })).status).toBe(201);
    // Reads are never blocked.
    const get = await app.request('/api/projects', { headers: { origin: 'http://evil.example' } });
    expect(get.status).toBe(200);
  });

  it('sends security headers (CSP, frame-ancestors none, nosniff)', async () => {
    for (const url of ['/api/projects', '/']) {
      const res = await app.request(url);
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('trusts the Vite dev origin only outside production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const { createOriginGuards } = await import('./csrf.js');
    vi.unstubAllEnvs();
    const { originGuard } = createOriginGuards({ port: 4000 });
    const req = (origin: string) =>
      originGuard(
        {
          req: { method: 'POST', header: (n: string) => (n === 'origin' ? origin : undefined) },
          json: () => 'blocked',
        } as never,
        async () => {},
      );
    expect(await req('http://localhost:5173')).toBe('blocked');
    expect(await req('http://localhost:4000')).toBeUndefined();
  });

  it('requires application/json bodies (415)', async () => {
    const res = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'x' }),
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: 'Expected application/json' });
  });

  it('allows requests without Origin to /mcp but rejects foreign Origin', async () => {
    const ok = await app.request('/mcp', { method: 'POST' });
    expect(ok.status).not.toBe(403);
    const bad = await app.request('/mcp', { method: 'POST', headers: { origin: 'http://evil.example' } });
    expect(bad.status).toBe(403);
  });

  it('GET /api/meta returns name, serverVersion and protocolVersion', async () => {
    const res = await app.request('/api/meta');
    expect(res.status).toBe(200);
    const body = MetaSchema.parse(await res.json());
    expect(body).toMatchObject({
      name: 'awm',
      serverVersion: pkg.version,
      protocolVersion: AWM_PROTOCOL_VERSION,
      features: { ws: true, wsReads: true, email: false },
    });
  });

  it('GET /api/health shows only the embeddings flags, GET /api/meta the full state, without calling the model', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const res = await app.request('/api/health');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = HealthSchema.parse(await res.json());
      const s = services.embeddings.status();
      expect(body.status).toBe('ok');
      // Only the two flags: no model name, doc counts, mode, dims or error text on the unauthenticated probe.
      expect(body.embeddings).toEqual({ enabled: s.enabled, ready: false });
      expect(Object.keys(body.embeddings!).sort()).toEqual(['enabled', 'ready']);
      const meta = MetaSchema.parse(await (await app.request('/api/meta')).json());
      expect(meta.embeddings).toEqual({
        enabled: s.enabled,
        model: s.model,
        ready: false,
        pending: s.pending,
        embedded: 0,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('healthRoutes leaves embeddings out when the state is unknown or reading it throws', async () => {
    const plain = await healthRoutes().request('/');
    expect(await plain.json()).not.toHaveProperty('embeddings');
    const failing = healthRoutes(undefined, undefined, () => {
      throw new Error('db closed');
    });
    const res = await failing.request('/');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok' });
    expect(body).not.toHaveProperty('embeddings');
    const state = { enabled: true, model: 'bge-m3', ready: true, pending: 2, embedded: 40 };
    const ok = await healthRoutes(undefined, undefined, () => state).request('/');
    expect(HealthSchema.parse(await ok.json()).embeddings).toEqual({ enabled: true, ready: true });
    const meta = await metaRoutes(undefined, () => state).request('/');
    expect(MetaSchema.parse(await meta.json()).embeddings).toEqual(state);
  });

  it('GET /api/meta rejects foreign Host', async () => {
    const res = await app.request('/api/meta', { headers: { host: 'evil.example' } });
    expect(res.status).toBe(403);
  });

  it('rejects unknown or missing Host (DNS rebinding) on every route', async () => {
    const get = await app.request('/api/projects', { headers: { host: 'evil.example' } });
    expect(get.status).toBe(403);
    expect(await get.json()).toEqual({ error: 'Forbidden host' });
    const rebind = await post({ origin: 'http://evil.example', host: 'evil.example' });
    expect(rebind.status).toBe(403);
    expect((await app.request('/mcp', { method: 'POST', headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await app.request('/', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await app.request('/api/projects', { headers: { host: 'localhost:9999' } })).status).toBe(403);
  });
});

describe('agent cleanup over REST', () => {
  type AgentRow = { id: string; removedAt: string | null };
  const asAgent = (agentId: string, method: string, body?: unknown): RequestInit => {
    const init = json(method, body);
    return { ...init, headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': agentId } };
  };
  const ids = async (path: string) => ((await (await app.request(path)).json()) as AgentRow[]).map((a) => a.id).sort();

  it('PATCH /api/projects/:id agentCleanup round-trips (partial merge, validated)', async () => {
    const p = await createProject();
    const before = (await (await app.request(`/api/projects/${p.id}`)).json()) as { agentCleanup: unknown };
    expect(before.agentCleanup).toEqual({ enabled: true, idleMinutes: 10, onTaskDone: true });
    const res = await app.request(
      `/api/projects/${p.id}`,
      json('PATCH', { agentCleanup: { enabled: true, idleMinutes: 5 } }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { agentCleanup: unknown }).agentCleanup).toEqual({
      enabled: true,
      idleMinutes: 5,
      onTaskDone: true,
    });
    const listed = (await (await app.request('/api/projects')).json()) as Array<{ id: string; agentCleanup: unknown }>;
    expect(listed.find((x) => x.id === p.id)?.agentCleanup).toEqual({
      enabled: true,
      idleMinutes: 5,
      onTaskDone: true,
    });
    expect(
      (await app.request(`/api/projects/${p.id}`, json('PATCH', { agentCleanup: { idleMinutes: 0 } }))).status,
    ).toBe(400);
  });

  it('agent lists hide removed agents unless ?includeRemoved=true; calls keep them removed until they hold work', async () => {
    const { agent, project } = services.agents.register({ name: 'gone', project: 'demo' });
    const kept = services.agents.register({ name: 'kept', project: 'demo' }).agent;
    services.tasks.claim(services.tasks.create({ projectId: project.id, title: 'held' }).id, kept.id);
    services.projects.update(project.id, { agentCleanup: { enabled: true, idleMinutes: 1 } });
    services.agents.sweepRemoved(Date.now() + 90_000); // both idle by then
    // kept holds an open task: its heartbeat restores it.
    expect((await app.request(`/api/agents/${kept.id}/heartbeat`, { method: 'POST' })).status).toBe(200);
    expect(services.agents.get(kept.id)?.removedAt).toBeNull();

    expect(await ids('/api/agents')).toEqual([kept.id]);
    expect(await ids(`/api/projects/${project.id}/agents`)).toEqual([kept.id]);
    expect(await ids('/api/agents?includeRemoved=true')).toEqual([agent.id, kept.id].sort());
    expect(await ids(`/api/projects/${project.id}/agents?includeRemoved=true`)).toEqual([agent.id, kept.id].sort());
    expect(await ids('/api/agents?includeRemoved=')).toEqual([kept.id]);
    expect((await app.request('/api/agents?includeRemoved=maybe')).status).toBe(400);

    expect((await app.request(`/api/agents/${agent.id}/heartbeat`, { method: 'POST' })).status).toBe(200);
    expect(services.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));

    // A REST mutation by gone without work keeps it removed; claiming a task restores it.
    const task = services.tasks.create({ projectId: project.id, title: 'T' });
    const note = await app.request(`/api/tasks/${task.id}/notes`, asAgent(agent.id, 'POST', { text: 'still here' }));
    expect(note.status).toBeLessThan(300);
    expect(services.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
    const claim = await app.request(`/api/tasks/${task.id}/claim`, asAgent(agent.id, 'POST'));
    expect(claim.status).toBe(200);
    expect(services.agents.get(agent.id)?.removedAt).toBeNull();
    const acts = (await (await app.request(`/api/projects/${project.id}/activity?limit=5`)).json()) as Act[];
    expect(acts.find((a) => a.type === 'agent.restored')).toMatchObject({
      agentName: 'gone',
      payload: { name: 'gone' },
    });
  });

  it('an agent finishing its only task over REST is removed; the heartbeat keeps it removed', async () => {
    const { agent, project } = services.agents.register({ name: 'finisher', project: 'demo' });
    services.projects.update(project.id, { agentCleanup: { enabled: true } });
    const task = services.tasks.claim(services.tasks.create({ projectId: project.id, title: 'T' }).id, agent.id);
    const res = await app.request(`/api/tasks/${task.id}`, asAgent(agent.id, 'PATCH', { status: 'done' }));
    expect(res.status).toBe(200);
    expect(services.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
    expect(await ids(`/api/projects/${project.id}/agents`)).toEqual([]);

    expect((await app.request(`/api/agents/${agent.id}/heartbeat`, { method: 'POST' })).status).toBe(200);
    expect(services.agents.get(agent.id)?.removedAt).toEqual(expect.any(String));
    expect(await ids(`/api/projects/${project.id}/agents`)).toEqual([]);
  });
});

describe('agent staleness over REST', () => {
  const markStale = (agentId: string) => {
    services.agents.sweepStale(1, Date.now() + 60_000);
    return services.agents.get(agentId)?.staleAt;
  };

  it('POST /api/agents/:id/heartbeat returns 200 with the AgentControl, resumes a stale agent; 404 for unknown', async () => {
    const { agent } = services.agents.register({ name: 'hb', project: 'demo' });
    expect(markStale(agent.id)).toEqual(expect.any(String));
    const res = await app.request(`/api/agents/${agent.id}/heartbeat`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      paused: false,
      pauseReason: null,
      pausedBy: null,
      pausedAt: null,
      stopRequested: false,
      stopReason: null,
      stopRequestedAt: null,
    });
    expect(services.agents.get(agent.id)?.staleAt).toBeNull();
    const acts = (await (await app.request(`/api/projects/${agent.projectId}/activity?limit=1`)).json()) as Act[];
    expect(acts[0]).toMatchObject({ type: 'agent.resumed', agentName: 'hb' });

    const missing = await app.request('/api/agents/ghost/heartbeat', { method: 'POST' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: expect.stringContaining('ghost') });
  });

  it('POST /api/agents/register registers idempotently, validates, and flags a protocol mismatch', async () => {
    const post = (body: unknown) =>
      app.request('/api/agents/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const res = await post({ name: 'reg', project: 'reg-proj', protocolVersion: AWM_PROTOCOL_VERSION });
    expect(res.status).toBe(200);
    const first = (await res.json()) as Record<string, unknown>;
    expect(first).toMatchObject({ projectName: 'reg-proj', protocolVersion: AWM_PROTOCOL_VERSION });
    expect(first).not.toHaveProperty('protocolNotice');
    const direct = registerAgentResult(
      services.agents.register({ name: 'reg', project: 'reg-proj', protocolVersion: AWM_PROTOCOL_VERSION }),
      AWM_PROTOCOL_VERSION,
    );
    // The first call issued the agent's secret (CONTRACT "Agent credentials"); the direct re-register withholds it.
    expect(first).toMatchObject({ credential: 'issued', agentSecret: expect.any(String) });
    expect(direct).toMatchObject({ credential: 'withheld' });
    const credentialOnly = new Set(['agentSecret', 'agentCredential']);
    expect(
      Object.keys(first)
        .filter((k) => !credentialOnly.has(k))
        .sort(),
    ).toEqual(Object.keys(direct).sort());
    expect(services.projects.get(first.projectId as string)?.name).toBe('reg-proj');

    const again = (await (await post({ name: 'reg', project: 'reg-proj' })).json()) as Record<string, unknown>;
    expect(again.agentId).toBe(first.agentId);
    expect(again.protocolNotice).toEqual(expect.any(String));

    expect((await post({ project: 'reg-proj' })).status).toBe(400);
    expect((await post({ name: '', project: 'x' })).status).toBe(400);
  });

  it('POST /api/agents/register stores parentAgentId (given, or derived from a <parent>/sub- name) and lists it', async () => {
    const post = (body: unknown) =>
      app.request('/api/agents/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const reg = async (body: Record<string, unknown>) =>
      (await (await post({ project: 'tree-proj', ...body })).json()) as Record<string, string | null>;
    const root = await reg({ name: 'claude-code-abc123' });
    expect(root.parentAgentId).toBeNull();
    // Given explicitly (plain id or a credential): stored and returned.
    const child = await reg({ name: 'worker-1', parentAgentId: `${root.agentId}.${root.agentSecret}` });
    expect(child.parentAgentId).toBe(root.agentId);
    // An older plugin sends no parentAgentId: derived from `<parent name>/sub-<8 chars>`.
    const legacy = await reg({ name: 'claude-code-abc123/sub-0123abcd' });
    expect(legacy.parentAgentId).toBe(root.agentId);
    // No such parent name, or not the 8-char suffix: none.
    expect((await reg({ name: 'claude-code-zzz/sub-0123abcd' })).parentAgentId).toBeNull();
    expect((await reg({ name: 'claude-code-abc123/sub-607' })).parentAgentId).toBeNull();
    // Re-registration keeps a stored parent and may set a missing one.
    const late = await reg({ name: 'late' });
    expect(late.parentAgentId).toBeNull();
    expect((await reg({ name: 'late', parentAgentId: child.agentId })).parentAgentId).toBe(child.agentId);
    expect((await reg({ name: 'late', parentAgentId: root.agentId })).parentAgentId).toBe(child.agentId);

    // Unknown, other-project, self and cycle are rejected with 400.
    const other = await (await post({ name: 'x', project: 'other-tree-proj' })).json();
    expect((await post({ name: 'w2', project: 'tree-proj', parentAgentId: 'ghost' })).status).toBe(400);
    expect((await post({ name: 'w2', project: 'tree-proj', parentAgentId: other.agentId })).status).toBe(400);
    expect((await post({ name: 'claude-code-abc123', project: 'tree-proj', parentAgentId: root.agentId })).status).toBe(
      400,
    );
    expect((await post({ name: 'claude-code-abc123', project: 'tree-proj', parentAgentId: late.agentId })).status).toBe(
      400,
    );

    const list = (await (await app.request(`/api/projects/${root.projectId}/agents`)).json()) as {
      name: string;
      parentAgentId: string | null;
    }[];
    const byName = new Map(list.map((a) => [a.name, a.parentAgentId]));
    expect(byName.get('claude-code-abc123')).toBeNull();
    expect(byName.get('worker-1')).toBe(root.agentId);
    expect(byName.get('claude-code-abc123/sub-0123abcd')).toBe(root.agentId);
  });

  it('POST /api/agents/register resolves the project by repoUrl (any remote form) whatever the name', async () => {
    const proj = services.projects.create({
      name: 'canonical',
      rootPath: '/a/canonical',
      repoUrl: 'https://github.com/o/r',
    });
    const res = await app.request('/api/agents/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'wt',
        project: 'some-worktree-dir',
        rootPath: '/b/wt',
        repoUrl: 'git@github.com:o/r.git',
      }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { projectId: string }).projectId).toBe(proj.id);
    expect(services.projects.get(proj.id)?.rootPaths).toContain('/b/wt');
    expect(services.projects.list().some((p) => p.name === 'some-worktree-dir')).toBe(false);
  });

  it('agent role: register validates and stores it, /agents shows it, ?role= filters task lists', async () => {
    const post = (body: unknown) =>
      app.request('/api/agents/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const res = await post({ name: 'roled', project: 'roles', role: 'reviewer' });
    expect(res.status).toBe(200);
    const reg = (await res.json()) as { agentId: string; projectId: string; role: string | null };
    expect(reg.role).toBe('reviewer');
    expect((await post({ name: 'roled', project: 'roles', role: 'boss' })).status).toBe(400);
    expect(((await (await post({ name: 'roled', project: 'roles' })).json()) as { role: string }).role).toBe(
      'reviewer',
    );

    const listed = (await (await app.request(`/api/projects/${reg.projectId}/agents`)).json()) as Array<{
      role: string | null;
    }>;
    expect(listed[0]?.role).toBe('reviewer');
    const all = (await (await app.request('/api/agents')).json()) as Array<{ id: string; role: string | null }>;
    expect(all.find((a) => a.id === reg.agentId)?.role).toBe('reviewer');

    services.tasks.create({ projectId: reg.projectId, title: 'reviewed', agentId: reg.agentId });
    services.tasks.create({ projectId: reg.projectId, title: 'other' });
    const titles = async (qs: string) =>
      ((await (await app.request(`/api/projects/${reg.projectId}/tasks${qs}`)).json()) as Array<{ title: string }>).map(
        (t) => t.title,
      );
    expect(await titles('?role=reviewer')).toEqual(['reviewed']);
    expect(await titles('?role=planner')).toEqual([]);
    expect((await titles('?role=')).sort()).toEqual(['other', 'reviewed']);
    expect((await app.request(`/api/projects/${reg.projectId}/tasks?role=boss`)).status).toBe(400);
    const page = (await (await app.request(`/api/projects/${reg.projectId}/tasks/page?role=reviewer`)).json()) as {
      items: Array<{ title: string }>;
    };
    expect(page.items.map((t) => t.title)).toEqual(['reviewed']);
  });

  it('agent role: register with role null clears it; PATCH /api/agents/:id sets and clears it', async () => {
    const json = { 'content-type': 'application/json' };
    const reg = services.agents.register({ name: 'patched', project: 'roles', role: 'implementer' });
    const cleared = await app.request('/api/agents/register', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'patched', project: 'roles', role: null }),
    });
    expect(((await cleared.json()) as { role: string | null }).role).toBeNull();

    const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
      app.request(`/api/agents/${id}`, {
        method: 'PATCH',
        headers: { ...json, ...headers },
        body: JSON.stringify(body),
      });
    const set = await patch(reg.agent.id, { role: 'reviewer' });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { role: string | null }).role).toBe('reviewer');
    const row = services.activity.listForProject(reg.project.id, 1)[0];
    expect(row).toMatchObject({ type: 'agent.role_changed', agentId: null, payload: { from: null, to: 'reviewer' } });

    const by = services.agents.register({ name: 'boss', project: 'roles' }).agent;
    const unset = await patch(reg.agent.id, { role: null }, { 'x-awm-agent-id': by.id });
    expect(((await unset.json()) as { role: string | null }).role).toBeNull();
    expect(services.activity.listForProject(reg.project.id, 1)[0]).toMatchObject({
      agentId: by.id,
      payload: { to: null },
    });

    expect((await patch(reg.agent.id, { role: 'boss' })).status).toBe(400);
    expect((await patch(reg.agent.id, {})).status).toBe(400);
    expect((await patch('nope', { role: 'other' })).status).toBe(404);
  });

  it('task and agent JSON carry orphaned and staleAt', async () => {
    const { agent, project } = services.agents.register({ name: 'gone', project: 'demo' });
    const task = services.tasks.create({ projectId: project.id, title: 'T', agentId: agent.id });
    const fresh = (await (await app.request(`/api/tasks/${task.id}`)).json()) as Detail & { orphaned: boolean };
    expect(fresh.orphaned).toBe(false);
    markStale(agent.id);

    const agents = (await (await app.request(`/api/projects/${project.id}/agents`)).json()) as Array<{
      staleAt: string | null;
    }>;
    expect(agents[0]?.staleAt).toEqual(expect.any(String));
    const list = (await (await app.request(`/api/projects/${project.id}/tasks`)).json()) as Array<{
      orphaned: boolean;
    }>;
    expect(list[0]?.orphaned).toBe(true);
    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as {
      orphaned: boolean;
      assignedAgent: { staleAt: string | null };
      activity: Act[];
    };
    expect(detail.orphaned).toBe(true);
    expect(detail.assignedAgent.staleAt).toEqual(expect.any(String));
    expect(detail.activity[0]).toMatchObject({ type: 'task.orphaned', agentName: 'gone' });
  });

  it('GET /api/projects carries orphanedCount (open tasks of stale agents only)', async () => {
    const { agent, project } = services.agents.register({ name: 'lost', project: 'orph' });
    services.tasks.create({ projectId: project.id, title: 'Open 1', agentId: agent.id });
    services.tasks.create({ projectId: project.id, title: 'Open 2', agentId: agent.id, status: 'blocked' });
    services.tasks.create({ projectId: project.id, title: 'Done', agentId: agent.id, status: 'done' });
    services.tasks.create({ projectId: project.id, title: 'Unassigned' });
    const count = async () =>
      ((await (await app.request('/api/projects')).json()) as Array<{ id: string; orphanedCount: number }>).find(
        (x) => x.id === project.id,
      )?.orphanedCount;
    expect(await count()).toBe(0);
    markStale(agent.id);
    expect(await count()).toBe(2);
  });
});

describe('agent pause and stop over REST', () => {
  const json = { 'content-type': 'application/json' };
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { ...json, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('GET /api/agents/:id returns the agent; 404 for unknown', async () => {
    const { agent } = services.agents.register({ name: 'one', project: 'ps' });
    const res = await app.request(`/api/agents/${agent.id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: agent.id, name: 'one', pausedAt: null, stopRequestedAt: null });
    expect((await app.request('/api/agents/ghost')).status).toBe(404);
  });

  it('PATCH paused pauses and resumes, records activity, refuses claims; agents get 409', async () => {
    const { agent, project } = services.agents.register({ name: 'worker', project: 'ps' });
    const task = services.tasks.create({ projectId: project.id, title: 'T' });

    const paused = await send('PATCH', `/api/agents/${agent.id}`, { paused: true, reason: 'wrong branch' });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ pausedAt: expect.any(String), pauseReason: 'wrong branch' });
    expect(services.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.paused',
      agentId: null,
      payload: { agentId: agent.id, name: 'worker', reason: 'wrong branch' },
    });
    const hb = await send('POST', `/api/agents/${agent.id}/heartbeat`);
    expect(await hb.json()).toMatchObject({ paused: true, pauseReason: 'wrong branch', stopRequested: false });

    const claim = await send('POST', `/api/tasks/${task.id}/claim`, undefined, { 'x-awm-agent-id': agent.id });
    expect(claim.status).toBe(409);
    expect(await claim.json()).toEqual({ error: expect.stringContaining('paused') });
    const assign = await send('PATCH', `/api/tasks/${task.id}`, { assignedAgentId: agent.id });
    expect(assign.status).toBe(409);

    const other = services.agents.register({ name: 'other', project: 'ps' }).agent;
    expect(
      (await send('PATCH', `/api/agents/${agent.id}`, { paused: false }, { 'x-awm-agent-id': other.id })).status,
    ).toBe(409);

    const resumed = await send('PATCH', `/api/agents/${agent.id}`, { paused: false });
    expect(await resumed.json()).toMatchObject({ pausedAt: null, pauseReason: null, pausedBy: null });
    expect(services.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'agent.unpaused' });
    expect((await send('POST', `/api/tasks/${task.id}/claim`, undefined, { 'x-awm-agent-id': agent.id })).status).toBe(
      200,
    );

    expect((await send('PATCH', `/api/agents/${agent.id}`, { paused: 'yes' })).status).toBe(400);
    expect((await send('PATCH', '/api/agents/ghost', { paused: true })).status).toBe(404);
  });

  it('POST /stop, DELETE /stop and POST /stop-ack', async () => {
    const { agent, project } = services.agents.register({ name: 'stoppy', project: 'ps' });
    const task = services.tasks.create({ projectId: project.id, title: 'T', agentId: agent.id });

    const stop = await send('POST', `/api/agents/${agent.id}/stop`, { reason: 'enough' });
    expect(stop.status).toBe(200);
    const first = (await stop.json()) as { stopRequestedAt: string; stopReason: string };
    expect(first).toMatchObject({ stopRequestedAt: expect.any(String), stopReason: 'enough' });
    const again = (await (await send('POST', `/api/agents/${agent.id}/stop`, {})).json()) as {
      stopRequestedAt: string;
    };
    expect(again.stopRequestedAt).toBe(first.stopRequestedAt);
    expect(services.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'agent.stop_requested' });

    // Release stays allowed; a new claim is refused.
    expect((await send('POST', `/api/tasks/${task.id}/release`, {}, { 'x-awm-agent-id': agent.id })).status).toBe(200);
    expect((await send('POST', `/api/tasks/${task.id}/claim`, undefined, { 'x-awm-agent-id': agent.id })).status).toBe(
      409,
    );

    // A re-register keeps the request.
    const reg = (await (await send('POST', '/api/agents/register', { name: 'stoppy', project: 'ps' })).json()) as {
      stopRequested: boolean;
      stopReason: string | null;
      paused: boolean;
    };
    expect(reg).toMatchObject({ stopRequested: true, stopReason: 'enough', paused: false });

    const ack = await send(
      'POST',
      `/api/agents/${agent.id}/stop-ack`,
      { releasedTaskIds: [task.id] },
      { 'x-awm-agent-id': agent.id },
    );
    expect(ack.status).toBe(204);
    expect(services.agents.get(agent.id)?.stopRequestedAt).toBeNull();
    expect(services.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.stop_acknowledged',
      agentId: agent.id,
      payload: { releasedTaskIds: [task.id] },
    });
    expect((await send('POST', `/api/agents/${agent.id}/stop-ack`, {})).status).toBe(400);

    await send('POST', `/api/agents/${agent.id}/stop`, {});
    const cancelled = await send('DELETE', `/api/agents/${agent.id}/stop`);
    expect(await cancelled.json()).toMatchObject({ stopRequestedAt: null });
    expect(services.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'agent.stop_cancelled' });
    expect((await send('POST', `/api/agents/${agent.id}/stop`, {}, { 'x-awm-agent-id': agent.id })).status).toBe(409);
    expect((await send('DELETE', '/api/agents/ghost/stop')).status).toBe(404);
  });
});

describe('questions over REST', () => {
  type Q = {
    id: string;
    status: string;
    answer: string | null;
    answeredByAgentId: string | null;
    askedByName: string | null;
  };
  const setup = async () => {
    const reg = services.agents.register({ name: 'asker', project: 'qp' });
    const task = services.tasks.create({ projectId: reg.project.id, title: 'T', agentId: reg.agent.id });
    const actor = { agentId: reg.agent.id };
    return { projectId: reg.project.id, agentId: reg.agent.id, task, actor };
  };

  it('GET /api/agents/:id/answers lists the answered questions of the agent after `since`; 404 unknown agent; 400 bad since', async () => {
    const { agentId, task, actor } = await setup();
    const q1 = services.questions.ask(task.id, { question: 'a' }, actor);
    services.questions.ask(task.id, { question: 'b' }, actor);
    const get = async (qs = '') => (await app.request(`/api/agents/${agentId}/answers${qs}`)).json() as Promise<Q[]>;
    expect(await get()).toEqual([]);
    const answered = services.questions.answer(q1.id, { answer: 'x' });
    const list = await get();
    expect(list.map((q) => [q.id, q.answer])).toEqual([[q1.id, 'x']]);
    expect(await get(`?since=${encodeURIComponent(answered.answeredAt!)}`)).toEqual([]);
    expect(await get('?since=2000-01-01T00:00:00.000Z')).toHaveLength(1);
    expect((await app.request('/api/agents/ghost/answers')).status).toBe(404);
    expect((await app.request(`/api/agents/${agentId}/answers?since=yesterday`)).status).toBe(400);
  });

  it('GET /api/projects/:id/questions filters by status; 404 unknown project; 400 bad status', async () => {
    const { projectId, task, actor } = await setup();
    const q1 = services.questions.ask(task.id, { question: 'a' }, actor);
    services.questions.ask(task.id, { question: 'b' }, actor);
    services.questions.answer(q1.id, { answer: 'x' });

    const all = (await (await app.request(`/api/projects/${projectId}/questions`)).json()) as Q[];
    expect(all.map((q) => q.status)).toEqual(['open', 'answered']);
    expect(all[0]!.askedByName).toBe('asker');
    const open = (await (await app.request(`/api/projects/${projectId}/questions?status=open`)).json()) as Q[];
    expect(open).toHaveLength(1);
    expect((await app.request('/api/projects/nope/questions')).status).toBe(404);
    expect((await app.request(`/api/projects/${projectId}/questions?status=waiting`)).status).toBe(400);

    const projects = (await (await app.request('/api/projects')).json()) as Array<{
      id: string;
      openQuestions: number;
    }>;
    expect(projects.find((p) => p.id === projectId)?.openQuestions).toBe(1);
    const tasks = (await (await app.request(`/api/projects/${projectId}/tasks`)).json()) as Array<{
      openQuestions: number;
    }>;
    expect(tasks[0]!.openQuestions).toBe(1);
    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as {
      openQuestions: number;
      questions: Q[];
    };
    expect(detail.openQuestions).toBe(1);
    expect(detail.questions).toHaveLength(2);
  });

  it('POST /api/questions/:id/answer -> 200 then 409; attributed via x-awm-agent-id; 400 empty answer', async () => {
    const { task, actor, agentId } = await setup();
    const q = services.questions.ask(task.id, { question: 'Go?' }, actor);
    expect((await app.request(`/api/questions/${q.id}/answer`, json('POST', { answer: '' }))).status).toBe(400);
    const ok = await app.request(`/api/questions/${q.id}/answer`, json('POST', { answer: 'yes' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: q.id, status: 'answered', answer: 'yes', answeredByAgentId: null });
    const again = await app.request(`/api/questions/${q.id}/answer`, json('POST', { answer: 'no' }));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Question already answered' });

    const q2 = services.questions.ask(task.id, { question: 'Other?' }, actor);
    const init = json('POST', { answer: 'from agent' });
    const byAgent = await app.request(`/api/questions/${q2.id}/answer`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': agentId },
    });
    expect(((await byAgent.json()) as Q).answeredByAgentId).toBe(agentId);
    expect((await app.request('/api/questions/nope/answer', json('POST', { answer: 'x' }))).status).toBe(404);
  });

  it('POST /api/questions/:id/cancel -> 200 (with or without body); 409 when not open; 404 unknown', async () => {
    const { task, actor } = await setup();
    const q = services.questions.ask(task.id, { question: 'Go?' }, actor);
    const res = await app.request(`/api/questions/${q.id}/cancel`, json('POST', {}));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Q).status).toBe('cancelled');
    expect((await app.request(`/api/questions/${q.id}/cancel`, { method: 'POST' })).status).toBe(409);
    const q2 = services.questions.ask(task.id, { question: 'Again?' }, actor);
    expect((await app.request(`/api/questions/${q2.id}/cancel`, { method: 'POST' })).status).toBe(200);
    expect((await app.request('/api/questions/nope/cancel', json('POST', {}))).status).toBe(404);
    const q3 = services.questions.ask(task.id, { question: 'Third?' }, actor);
    expect(
      (await app.request(`/api/questions/${q3.id}/cancel`, json('POST', { reason: 'x'.repeat(501) }))).status,
    ).toBe(400);
    const withReason = await app.request(
      `/api/questions/${q3.id}/cancel`,
      json('POST', { reason: 'moot; user in chat' }),
    );
    expect(withReason.status).toBe(200);
    expect(((await withReason.json()) as Q & { cancelReason: string }).cancelReason).toBe('moot; user in chat');
  });
});

describe('messages over REST', () => {
  type Msg = {
    id: string;
    fromAgentId: string | null;
    fromName: string | null;
    toAgentId: string | null;
    toName: string | null;
    text: string;
  };
  const setup = () => {
    const a = services.agents.register({ name: 'alice', project: 'demo' });
    const b = services.agents.register({ name: 'bob', project: 'demo' });
    return { projectId: a.project.id, alice: a.agent.id, bob: b.agent.id };
  };

  it('POST /api/messages as UI and with x-awm-agent-id; GET /api/projects/:id/messages newest first', async () => {
    const { projectId, alice, bob } = setup();
    // A body agentId is ignored: without the header the sender is the human.
    const ui = await app.request('/api/messages', json('POST', { projectId, text: 'hello all', agentId: alice }));
    expect(ui.status).toBe(201);
    expect(await ui.json()).toMatchObject({
      projectId,
      fromAgentId: null,
      fromName: null,
      toAgentId: null,
      text: 'hello all',
    });

    const direct = await app.request('/api/messages', {
      ...json('POST', { projectId, text: 'hi bob', toAgentId: bob }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': alice },
    });
    expect(direct.status).toBe(201);
    expect(await direct.json()).toMatchObject({ fromAgentId: alice, fromName: 'alice', toAgentId: bob, toName: 'bob' });

    const list = (await (await app.request(`/api/projects/${projectId}/messages`)).json()) as Msg[];
    expect(list.map((m) => m.text)).toEqual(['hi bob', 'hello all']);
    const one = (await (await app.request(`/api/projects/${projectId}/messages?limit=1`)).json()) as Msg[];
    expect(one.map((m) => m.text)).toEqual(['hi bob']);
    const activity = (await (await app.request(`/api/projects/${projectId}/activity?limit=1`)).json()) as Array<{
      type: string;
    }>;
    expect(activity[0]?.type).toBe('message.posted');
  });

  it('POST /api/agents/:id/inbox/read marks messages read (body optional)', async () => {
    const { projectId, alice, bob } = setup();
    const first = services.messages.post({ projectId, text: 'one', agentId: alice });
    services.messages.post({ projectId, text: 'two', agentId: alice });
    services.messages.post({ projectId, text: 'three', agentId: alice });
    const json = { method: 'POST', headers: { 'content-type': 'application/json' } };
    const part = await app.request(`/api/agents/${bob}/inbox/read`, {
      ...json,
      body: JSON.stringify({ upTo: first.id }),
    });
    expect(part.status).toBe(200);
    expect(await part.json()).toEqual({ marked: 1, unread: 2 });
    const rest = await app.request(`/api/agents/${bob}/inbox/read`, { method: 'POST' });
    expect(rest.status).toBe(200);
    expect(await rest.json()).toEqual({ marked: 2, unread: 0 });
    expect((await app.request('/api/agents/ghost/inbox/read', { method: 'POST' })).status).toBe(404);
    expect(
      (await app.request(`/api/agents/${bob}/inbox/read`, { ...json, body: JSON.stringify({ upTo: 'nope' }) })).status,
    ).toBe(404);
    expect(
      (await app.request(`/api/agents/${bob}/inbox/read`, { ...json, body: JSON.stringify({ upTo: 5 }) })).status,
    ).toBe(400);
  });

  it('GET /api/agents/:id/inbox reports unread without marking read', async () => {
    const { projectId, alice, bob } = setup();
    expect(await (await app.request(`/api/agents/${bob}/inbox`)).json()).toEqual({
      unread: 0,
      latest: null,
      unreadDirect: 0,
      unreadHuman: 0,
      latestDirect: null,
      latestBroadcast: null,
    });
    const one = services.messages.post({ projectId, text: 'one', agentId: alice });
    const last = services.messages.post({ projectId, text: 'two' });
    const inbox = await app.request(`/api/agents/${bob}/inbox`);
    expect(inbox.status).toBe(200);
    expect(await inbox.json()).toEqual({
      unread: 2,
      latest: last,
      unreadDirect: 1,
      unreadHuman: 1,
      latestDirect: last,
      latestBroadcast: one,
    });
    expect(((await (await app.request(`/api/agents/${bob}/inbox`)).json()) as { unread: number }).unread).toBe(2);
    expect((await app.request('/api/agents/ghost/inbox')).status).toBe(404);
  });

  it('messages endpoints return 400/404/409', async () => {
    const { projectId, alice } = setup();
    const other = services.agents.register({ name: 'zed', project: 'other' }).agent.id;
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      app.request('/api/messages', {
        ...json('POST', body),
        headers: { 'content-type': 'application/json', ...headers },
      });
    expect((await post({ projectId, text: '' })).status).toBe(400);
    expect((await post({ projectId, text: 'x'.repeat(2001) })).status).toBe(400);
    expect((await post({ projectId: 'nope', text: 'x' })).status).toBe(404);
    expect((await post({ projectId, text: 'x', toAgentId: 'ghost' })).status).toBe(404);
    expect((await post({ projectId, text: 'x', toAgentId: other })).status).toBe(409);
    expect((await post({ projectId, text: 'x', toAgentId: alice }, { 'x-awm-agent-id': alice })).status).toBe(409);
    expect((await app.request('/api/projects/nope/messages')).status).toBe(404);
    expect((await app.request(`/api/projects/${projectId}/messages?limit=0`)).status).toBe(400);
    expect((await app.request(`/api/projects/${projectId}/messages?limit=201`)).status).toBe(400);
  });
});

describe('handoff summary over REST', () => {
  const setup = async () => {
    const p = await createProject('handoffs');
    const agent = services.agents.register({ name: 'bot', project: 'handoffs' }).agent;
    const create = async (title: string) => {
      const res = await app.request('/api/tasks', json('POST', { projectId: p.id, title }));
      return (await res.json()) as { id: string };
    };
    return { p, agent, create };
  };

  it('PATCH summary with x-awm-agent-id attributes the handoff; GET returns it; 400 on invalid summary', async () => {
    const { agent, create } = await setup();
    const t = await create('T');
    const res = await app.request(`/api/tasks/${t.id}`, {
      ...json('PATCH', { status: 'done', summary: { changed: 'Did X', files: ['a.ts'] } }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.summary).toMatchObject({
      changed: 'Did X',
      files: ['a.ts'],
      remaining: '',
      agentId: agent.id,
      agentName: 'bot',
    });
    expect(body).not.toHaveProperty('hint');
    const got = (await (await app.request(`/api/tasks/${t.id}`)).json()) as { summary: unknown };
    expect(got.summary).toEqual(body.summary);
    const bad = await app.request(`/api/tasks/${t.id}`, json('PATCH', { summary: { changed: '' } }));
    expect(bad.status).toBe(400);
    const cleared = await app.request(`/api/tasks/${t.id}`, json('PATCH', { summary: null }));
    expect(((await cleared.json()) as { summary: unknown }).summary).toBeNull();
    const list = (await (
      await app.request(`/api/projects/${(body as { projectId: string }).projectId}/tasks`)
    ).json()) as object[];
    expect(list[0]).not.toHaveProperty('summary');
  });

  it('GET /api/projects/:id/handoffs: newest first, limit, 404 unknown project, 400 bad limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { p, create } = await setup();
      const a = await create('A');
      const b = await create('B');
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      await app.request(`/api/tasks/${a.id}`, json('PATCH', { summary: { changed: 'first', remaining: 'todo' } }));
      vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
      await app.request(`/api/tasks/${b.id}`, json('PATCH', { summary: { changed: 'second' } }));
      const res = await app.request(`/api/projects/${p.id}/handoffs`);
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{ taskId: string; agentName: string | null; remaining: string }>;
      expect(list.map((h) => h.taskId)).toEqual([b.id, a.id]);
      expect(list[1]).toMatchObject({ agentName: null, remaining: 'todo' });
      const one = (await (await app.request(`/api/projects/${p.id}/handoffs?limit=1`)).json()) as unknown[];
      expect(one).toHaveLength(1);
      expect((await app.request('/api/projects/nope/handoffs')).status).toBe(404);
      expect((await app.request(`/api/projects/${p.id}/handoffs?limit=0`)).status).toBe(400);
      expect((await app.request(`/api/projects/${p.id}/handoffs?limit=21`)).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('links over REST', () => {
  type Detail = {
    id: string;
    files: string[];
    commits: string[];
    effort: Record<string, number> | null;
    subtasks: Array<{ id: string; files: string[]; commits: string[] }>;
    activity: Array<{ type: string; agentId: string | null; agentName: string | null }>;
  };
  const createTask = async (projectId: string) => {
    const res = await app.request('/api/tasks', json('POST', { projectId, title: 'T', subtasks: ['s1'] }));
    return (await res.json()) as Detail;
  };

  it('POST /api/tasks/:id/links appends and returns TaskDetail; 400 invalid SHA / empty; 404 unknown task or subtask', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const res = await app.request(`/api/tasks/${t.id}/links`, json('POST', { files: ['a.ts'], commits: ['ABC1234'] }));
    expect(res.status).toBe(200);
    const d = (await res.json()) as Detail;
    expect(d).toMatchObject({ id: t.id, files: ['a.ts'], commits: ['abc1234'] });
    expect(d.activity[0]).toMatchObject({ type: 'links.changed', agentId: null });

    const sub = await app.request(
      `/api/tasks/${t.id}/links`,
      json('POST', { subtaskId: t.subtasks[0]!.id, files: ['b.ts'] }),
    );
    expect(((await sub.json()) as Detail).subtasks[0]).toMatchObject({ files: ['b.ts'], commits: [] });

    expect((await app.request(`/api/tasks/${t.id}/links`, json('POST', { commits: ['xyz'] }))).status).toBe(400);
    expect((await app.request(`/api/tasks/${t.id}/links`, json('POST', {}))).status).toBe(400);
    expect((await app.request('/api/tasks/nope/links', json('POST', { files: ['a'] }))).status).toBe(404);
    expect(
      (await app.request(`/api/tasks/${t.id}/links`, json('POST', { subtaskId: 'nope', files: ['a'] }))).status,
    ).toBe(404);
  });

  it('POST /api/tasks/:id/links stores commitMeta as source plugin and returns it on GET; 400 for a sha matching no commit', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const body = {
      commits: ['abc1234'],
      commitMeta: [{ sha: 'abc1234', subject: 'Hello', author: 'Ann', committedAt: '2026-03-01T12:00:00+01:00' }],
    };
    const res = await app.request(`/api/tasks/${t.id}/links`, json('POST', body));
    expect(res.status).toBe(200);
    const meta = ((await res.json()) as { commitMeta: Array<Record<string, unknown>> }).commitMeta;
    expect(meta).toEqual([
      expect.objectContaining({
        sha: 'abc1234',
        subject: 'Hello',
        author: 'Ann',
        committedAt: '2026-03-01T11:00:00.000Z',
        source: 'plugin',
      }),
    ]);
    const got = (await (await app.request(`/api/tasks/${t.id}`)).json()) as { commitMeta: unknown[] };
    expect(got.commitMeta).toHaveLength(1);
    const bad = await app.request(
      `/api/tasks/${t.id}/links`,
      json('POST', { commits: ['abc1234'], commitMeta: [{ sha: 'fffffff', subject: 'x' }] }),
    );
    expect(bad.status).toBe(400);
  });

  it('POST /api/tasks/:id/links returns 409 over the per-task cap', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const batch = (from: number) => Array.from({ length: 100 }, (_, i) => `f${from + i}`);
    await app.request(`/api/tasks/${t.id}/links`, json('POST', { files: batch(0) }));
    await app.request(`/api/tasks/${t.id}/links`, json('POST', { files: batch(100) }));
    const res = await app.request(`/api/tasks/${t.id}/links`, json('POST', { files: ['extra'] }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'Too many files linked (max 200)' });
  });

  it('POST /api/tasks/:id/links links PRs to the task; 400 with subtaskId or a non-http URL; 409 over 20; PATCH prs replaces', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const pr = 'https://github.com/o/r/pull/5';
    const res = await app.request(`/api/tasks/${t.id}/links`, json('POST', { prs: [`${pr}/`] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: t.id, prs: [pr], prCount: 1 });
    const withSub = await app.request(
      `/api/tasks/${t.id}/links`,
      json('POST', { subtaskId: t.subtasks[0]!.id, prs: [pr] }),
    );
    expect(withSub.status).toBe(400);
    expect(JSON.stringify(await withSub.json())).toContain('prs are task-level: omit subtaskId');
    expect((await app.request(`/api/tasks/${t.id}/links`, json('POST', { prs: ['javascript:alert(1)'] }))).status).toBe(
      400,
    );
    const many = Array.from({ length: 20 }, (_, i) => `https://github.com/o/r/pull/${100 + i}`);
    const over = await app.request(`/api/tasks/${t.id}/links`, json('POST', { prs: many }));
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ error: 'Too many PRs linked (max 20)' });
    const listed = (await (await app.request(`/api/projects/${p.id}/tasks`)).json()) as Array<Record<string, unknown>>;
    expect(listed[0]).toMatchObject({ prCount: 1 });
    expect(listed[0]).not.toHaveProperty('prs');
    const patched = await app.request(`/api/tasks/${t.id}`, json('PATCH', { prs: [] }));
    expect(await patched.json()).toMatchObject({ prs: [], prCount: 0 });
  });

  it('PATCH /api/tasks/:id and /api/subtasks/:id replace files/commits', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    await app.request(`/api/tasks/${t.id}/links`, json('POST', { files: ['a.ts', 'b.ts'], commits: ['abc1234'] }));
    const patched = await app.request(`/api/tasks/${t.id}`, json('PATCH', { files: ['b.ts'] }));
    expect((await patched.json()) as Detail).toMatchObject({ files: ['b.ts'], commits: ['abc1234'] });
    const subId = t.subtasks[0]!.id;
    const subRes = await app.request(`/api/subtasks/${subId}`, json('PATCH', { commits: ['def5678'] }));
    expect(subRes.status).toBe(200);
    expect(await subRes.json()).toMatchObject({ id: subId, commits: ['def5678'], files: [] });
    expect((await app.request(`/api/subtasks/${subId}`, json('PATCH', { commits: ['nope'] }))).status).toBe(400);
  });

  it('PATCH /api/subtasks/:id effort: stamped with the header agent, null clears, 400 for invalid values', async () => {
    const { agent } = services.agents.register({ name: 'measurer', project: 'demo' });
    const t = await createTask(agent.projectId);
    const subId = t.subtasks[0]!.id;
    const headers = { 'content-type': 'application/json', 'x-awm-agent-id': agent.id };
    const res = await app.request(`/api/subtasks/${subId}`, {
      ...json('PATCH', { effort: { seconds: 30, outputTokens: 7 } }),
      headers,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: subId,
      status: 'todo',
      effort: { seconds: 30, outputTokens: 7, agentId: agent.id },
    });
    const detail = (await (await app.request(`/api/tasks/${t.id}`)).json()) as Detail;
    expect(detail.effort).toEqual({
      seconds: 30,
      inputTokens: 0,
      outputTokens: 7,
      cacheReadTokens: 0,
      measured: 1,
      withTokens: 1,
      costUsd: null,
    });
    const cleared = await app.request(`/api/subtasks/${subId}`, json('PATCH', { effort: null }));
    expect(await cleared.json()).toMatchObject({ effort: null });
    for (const effort of [{ seconds: -1 }, { seconds: 1.5 }, { seconds: 31 * 24 * 3600 }, { inputTokens: 5 }]) {
      expect(
        (await app.request(`/api/subtasks/${subId}`, json('PATCH', { effort }))).status,
        JSON.stringify(effort),
      ).toBe(400);
    }
  });

  it('links via x-awm-agent-id are attributed to the agent', async () => {
    const { agent } = services.agents.register({ name: 'linker', project: 'demo' });
    const t = await createTask(agent.projectId);
    const res = await app.request(`/api/tasks/${t.id}/links`, {
      ...json('POST', { commits: ['abc1234'] }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(((await res.json()) as Detail).activity[0]).toMatchObject({
      type: 'links.changed',
      agentId: agent.id,
      agentName: 'linker',
    });
  });

  it('projects accept an http(s) repoUrl (normalised) and reject others with 400', async () => {
    const p = await createProject();
    const ok = await app.request(`/api/projects/${p.id}`, json('PATCH', { repoUrl: 'https://github.com/me/demo.git' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ repoUrl: 'https://github.com/me/demo' });
    for (const repoUrl of ['javascript:alert(1)', 'ftp://example.com/x', 'not a url']) {
      expect((await app.request(`/api/projects/${p.id}`, json('PATCH', { repoUrl }))).status, repoUrl).toBe(400);
    }
    const cleared = await app.request(`/api/projects/${p.id}`, json('PATCH', { repoUrl: null }));
    expect(await cleared.json()).toMatchObject({ repoUrl: null });
    const created = await app.request(
      '/api/projects',
      json('POST', { name: 'withrepo', repoUrl: 'http://git.local/r/' }),
    );
    expect(await created.json()).toMatchObject({ repoUrl: 'http://git.local/r' });
  });
});

describe('x-awm-original-timestamp (hook outbox replay)', () => {
  type Detail = {
    id: string;
    updatedAt: string;
    subtasks: Array<{ id: string; title: string; status: string; updatedAt: string }>;
    activity: Array<{ type: string; createdAt: string }>;
    noteEntries: Array<{ body: string; createdAt: string }>;
  };
  const createTask = async (projectId: string) => {
    const res = await app.request('/api/tasks', json('POST', { projectId, title: 'T', subtasks: ['s1'] }));
    return (await res.json()) as Detail;
  };
  const withOriginal = (init: RequestInit, ts: string): RequestInit => ({
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-awm-original-timestamp': ts },
  });
  const recent = (iso: string) => Math.abs(Date.now() - Date.parse(iso)) < 10_000;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  /** Waits a few ms, then returns "now": strictly ordered times for writes made around it. */
  const later = async () => {
    await new Promise((r) => setTimeout(r, 5));
    const at = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    return at;
  };

  it('POST links / notes with a past header date the activity row and the note entry; updatedAt stays now', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const past = ago(2 * 60 * 60 * 1000);

    const links = await app.request(
      `/api/tasks/${t.id}/links`,
      withOriginal(json('POST', { commits: ['abc1234'] }), past),
    );
    expect(links.status).toBe(200);
    const afterLinks = (await links.json()) as Detail;
    expect(afterLinks.activity.find((a) => a.type === 'links.changed')!.createdAt).toBe(past);
    expect(recent(afterLinks.updatedAt)).toBe(true);

    const subId = t.subtasks[0]!.id;
    const note = await app.request(
      `/api/tasks/${t.id}/notes`,
      withOriginal(json('POST', { text: 'queued', subtaskId: subId }), past),
    );
    expect(note.status).toBe(200);
    const d = (await note.json()) as Detail;
    expect(d.noteEntries.find((e) => e.body === 'queued')!.createdAt).toBe(past);
    expect(d.activity.find((a) => a.type === 'note.added')!.createdAt).toBe(past);
    expect(recent(d.updatedAt)).toBe(true);
    expect(recent(d.subtasks[0]!.updatedAt)).toBe(true);
  });

  it('a header too far in the future, older than 7 days or garbage is ignored (now), never a 400', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const bad = [
      new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      ago(8 * 24 * 60 * 60 * 1000),
      'yesterday',
      '2026-10-01 10:00',
    ];
    for (const [i, ts] of bad.entries()) {
      const res = await app.request(`/api/tasks/${t.id}/notes`, withOriginal(json('POST', { text: `n${i}` }), ts));
      expect(res.status, ts).toBe(200);
      const d = (await res.json()) as Detail;
      expect(recent(d.noteEntries.find((e) => e.body === `n${i}`)!.createdAt), ts).toBe(true);
      expect(recent(d.activity[0]!.createdAt), ts).toBe(true);
    }
    const links = await app.request(
      `/api/tasks/${t.id}/links`,
      withOriginal(json('POST', { files: ['a.ts'] }), 'garbage'),
    );
    expect(links.status).toBe(200);
    expect(recent(((await links.json()) as Detail).activity[0]!.createdAt)).toBe(true);
  });

  it('a write carrying the header (valid or not) is attributed to the agent but does not refresh its lastSeenAt', async () => {
    const { agent } = services.agents.register({ name: 'replayer', project: 'demo' });
    const t = await createTask(agent.projectId);
    const subId = t.subtasks[0]!.id;
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const asAgent = (init: RequestInit, ts?: string): RequestInit => {
      const headers: Record<string, string> = {
        ...(init.headers as Record<string, string>),
        'x-awm-agent-id': agent.id,
      };
      if (ts !== undefined) headers['x-awm-original-timestamp'] = ts;
      return { ...init, headers };
    };
    const seen = () => services.agents.get(agent.id)!.lastSeenAt;
    const before = seen();
    await pause();
    const writes: Array<[string, RequestInit]> = [
      [`/api/tasks/${t.id}/links`, json('POST', { commits: ['abc1234'] })],
      [`/api/tasks/${t.id}/notes`, json('POST', { text: 'replayed' })],
      [`/api/tasks/${t.id}/subtasks/sync`, json('PUT', { items: [{ title: 's1', status: 'in_progress' }] })],
      [`/api/subtasks/${subId}`, json('PATCH', { status: 'done' })],
    ];
    for (const [i, [url, init]] of writes.entries()) {
      const res = await app.request(url, asAgent(init, i % 2 === 0 ? ago(60_000) : 'garbage'));
      expect(res.status, url).toBe(200);
    }
    expect(seen()).toBe(before);
    const detail = (await (await app.request(`/api/tasks/${t.id}`)).json()) as {
      activity: Array<{ type: string; agentId: string | null }>;
    };
    for (const type of ['links.changed', 'note.added', 'subtask.status_changed']) {
      expect(detail.activity.find((a) => a.type === type)?.agentId, type).toBe(agent.id);
    }

    // Control: the same write without the header is a heartbeat.
    await app.request(`/api/tasks/${t.id}/notes`, asAgent(json('POST', { text: 'live' })));
    expect(seen()).not.toBe(before);
  });

  it('PATCH: a replayed status older than the live change is skipped (other fields apply); a newer one applies', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const subId = t.subtasks[0]!.id;
    const queuedAt = await later(); // queued while the server was down, before the live "done" below
    await later();
    expect((await app.request(`/api/subtasks/${subId}`, json('PATCH', { status: 'done' }))).status).toBe(200);
    const statusRows = async () =>
      ((await (await app.request(`/api/tasks/${t.id}`)).json()) as Detail).activity.filter(
        (a) => a.type === 'subtask.status_changed',
      );
    const before = (await statusRows()).length;

    const stale = await app.request(
      `/api/subtasks/${subId}`,
      withOriginal(json('PATCH', { status: 'in_progress', effort: { seconds: 12 } }), queuedAt),
    );
    expect(stale.status).toBe(200);
    const kept = (await stale.json()) as { status: string; effort: { seconds: number } | null };
    expect(kept.status).toBe('done');
    expect(kept.effort?.seconds).toBe(12);
    expect(await statusRows()).toHaveLength(before);

    // Newer than the subtask's last change (a time up to 60 s ahead clamps to now): applied.
    const newer = await app.request(
      `/api/subtasks/${subId}`,
      withOriginal(json('PATCH', { status: 'in_progress' }), new Date(Date.now() + 30_000).toISOString()),
    );
    expect(((await newer.json()) as { status: string }).status).toBe('in_progress');
    expect(await statusRows()).toHaveLength(before + 1);

    // An invalid header is "now" (no guard), as before.
    const garbage = await app.request(
      `/api/subtasks/${subId}`,
      withOriginal(json('PATCH', { status: 'done' }), 'garbage'),
    );
    expect(((await garbage.json()) as { status: string }).status).toBe('done');
  });

  it('a live write to another field after the queued status does not drop it; the status row is dated', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const subId = t.subtasks[0]!.id;
    const queuedAt = await later(); // queued behind other writes (lock busy), then live writes land first
    await later();
    await app.request(`/api/tasks/${t.id}/notes`, json('POST', { text: 'live note', subtaskId: subId }));
    await app.request(`/api/subtasks/${subId}`, json('PATCH', { notes: 'live scratchpad' }));
    await app.request(`/api/tasks/${t.id}/links`, json('POST', { subtaskId: subId, files: ['a.ts'] }));

    const res = await app.request(
      `/api/subtasks/${subId}`,
      withOriginal(json('PATCH', { status: 'in_progress' }), queuedAt),
    );
    expect(((await res.json()) as { status: string }).status).toBe('in_progress');
    const d = (await (await app.request(`/api/tasks/${t.id}`)).json()) as {
      activity: Array<{ type: string; createdAt: string; payload: { recordedAt?: string } }>;
    };
    const row = d.activity.find((a) => a.type === 'subtask.status_changed')!;
    expect(row.createdAt).toBe(queuedAt);
    expect(recent(row.payload.recordedAt!)).toBe(true);

    // The same through sync: a queued `done` from before another live note still applies.
    const syncAt = await later();
    await app.request(`/api/tasks/${t.id}/notes`, json('POST', { text: 'another', subtaskId: subId }));
    const sync = await app.request(
      `/api/tasks/${t.id}/subtasks/sync`,
      withOriginal(json('PUT', { items: [{ title: 's1', status: 'done' }] }), syncAt),
    );
    expect(((await sync.json()) as Detail).subtasks[0]!.status).toBe('done');

    // A replayed status older than that applied one is still skipped.
    const older = await app.request(
      `/api/subtasks/${subId}`,
      withOriginal(json('PATCH', { status: 'blocked' }), queuedAt),
    );
    expect(((await older.json()) as { status: string }).status).toBe('done');
  });

  it('sync: the guard applies per subtask; writes of one outage replayed in order all apply', async () => {
    const p = await createProject();
    const created = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'T', subtasks: ['a', 'b'] }),
    );
    const t = (await created.json()) as Detail;
    const [a, b] = t.subtasks;
    const t0 = await later();
    await later();
    // Live after the outage started: a was finished.
    await app.request(`/api/subtasks/${a!.id}`, json('PATCH', { status: 'done' }));
    const t1 = await later();
    const t2 = await later();

    // Replayed in order: a sync (t0), a note on b (t1), then b done (t2).
    const sync = await app.request(
      `/api/tasks/${t.id}/subtasks/sync`,
      withOriginal(
        json('PUT', {
          items: [
            { title: 'a', status: 'in_progress' },
            { title: 'b', status: 'in_progress' },
            { title: 'c', status: 'in_progress' },
          ],
        }),
        t0,
      ),
    );
    const afterSync = (await sync.json()) as Detail;
    const status = (d: Detail) => Object.fromEntries(d.subtasks.map((s) => [s.title, s.status]));
    expect(status(afterSync)).toEqual({ a: 'done', b: 'in_progress', c: 'in_progress' });
    const c = afterSync.subtasks.find((s) => s.title === 'c')!;
    expect(c.updatedAt).toBe(t0); // created by the replay: dated by it, so later replayed changes still apply

    await app.request(
      `/api/tasks/${t.id}/notes`,
      withOriginal(json('POST', { text: 'step report', subtaskId: b!.id }), t1),
    );
    const done = await app.request(`/api/subtasks/${b!.id}`, withOriginal(json('PATCH', { status: 'done' }), t2));
    expect(((await done.json()) as { status: string }).status).toBe('done');
    const doneC = await app.request(
      `/api/tasks/${t.id}/subtasks/sync`,
      withOriginal(json('PUT', { items: [{ title: 'c', status: 'done' }] }), t2),
    );
    expect(status((await doneC.json()) as Detail)).toEqual({ a: 'done', b: 'done', c: 'done' });
  });

  it('a header up to 60 s ahead clamps to now', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const soon = new Date(Date.now() + 30_000).toISOString();
    const res = await app.request(`/api/tasks/${t.id}/notes`, withOriginal(json('POST', { text: 'soon' }), soon));
    const entry = ((await res.json()) as Detail).noteEntries.find((e) => e.body === 'soon')!;
    expect(Date.parse(entry.createdAt)).toBeLessThanOrEqual(Date.now());
    expect(recent(entry.createdAt)).toBe(true);
  });
});

describe('project notes over REST', () => {
  type Notes = {
    projectId: string;
    notes: string | null;
    version: number;
    updatedAt: string | null;
    updatedByName: string | null;
  };

  it('GET/PUT /api/projects/:id/notes: round-trip, 404 unknown project, 400 invalid body, 409 stale baseVersion', async () => {
    const p = await createProject();
    const empty = await app.request(`/api/projects/${p.id}/notes`);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({
      projectId: p.id,
      notes: null,
      version: 0,
      updatedAt: null,
      updatedByName: null,
    });

    const put = await app.request(`/api/projects/${p.id}/notes`, json('PUT', { text: 'Use pnpm.', baseVersion: 0 }));
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ projectId: p.id, notes: 'Use pnpm.', version: 1, updatedByName: null });
    const appended = await app.request(
      `/api/projects/${p.id}/notes`,
      json('PUT', { text: 'ESM only.', mode: 'append' }),
    );
    expect(((await appended.json()) as Notes).version).toBe(2);
    const got = (await (await app.request(`/api/projects/${p.id}/notes`)).json()) as Notes;
    expect(got).toMatchObject({ version: 2 });
    expect(got.notes?.split('\n')).toEqual(['Use pnpm.', '', 'ESM only.']);

    const stale = await app.request(`/api/projects/${p.id}/notes`, json('PUT', { text: 'x', baseVersion: 1 }));
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toContain('now v2');
    expect((await app.request(`/api/projects/${p.id}/notes`, json('PUT', { text: 'x'.repeat(10001) }))).status).toBe(
      400,
    );
    expect((await app.request(`/api/projects/${p.id}/notes`, json('PUT', { mode: 'append' }))).status).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/notes`, json('PUT', { text: 'x', baseVersion: -1 }))).status).toBe(
      400,
    );
    expect((await app.request('/api/projects/nope/notes')).status).toBe(404);
    expect((await app.request('/api/projects/nope/notes', json('PUT', { text: 'x' }))).status).toBe(404);
    const acts = (await (await app.request(`/api/projects/${p.id}/activity?limit=1`)).json()) as Array<{
      type: string;
      taskId: string | null;
    }>;
    expect(acts[0]).toMatchObject({ type: 'project.notes_updated', taskId: null });
  });

  it('attributes notes edits to the agent (updatedByName, activity agentName)', async () => {
    const { agent, project } = services.agents.register({ name: 'scribe', project: 'demo' });
    const res = await app.request(`/api/projects/${project.id}/notes`, {
      ...json('PUT', { text: 'Rule.', mode: 'append' }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(await res.json()).toMatchObject({ notes: 'Rule.', updatedByName: 'scribe' });
    const acts = (await (await app.request(`/api/projects/${project.id}/activity?limit=1`)).json()) as Array<
      Record<string, unknown>
    >;
    expect(acts[0]).toMatchObject({ type: 'project.notes_updated', agentId: agent.id, agentName: 'scribe' });
  });
});

describe('task templates over REST', () => {
  type Tpl = { id: string; projectId: string; name: string; description: string | null; subtasks: string[] };

  it('templates accept object steps on POST and PATCH and return steps', async () => {
    const p = await createProject();
    const res = await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', { name: 'rich', subtasks: ['Plain', { title: 'Build', estimate: 'M', model: 'sonnet' }] }),
    );
    expect(res.status).toBe(201);
    const t = (await res.json()) as Tpl & { steps: unknown[] };
    expect(t.subtasks).toEqual(['Plain', 'Build']);
    expect(t.steps).toEqual([
      { title: 'Plain', estimate: null, model: null },
      { title: 'Build', estimate: 'M', model: 'sonnet' },
    ]);
    const patched = await app.request(
      `/api/templates/${t.id}`,
      json('PATCH', { subtasks: [{ title: 'Build', model: 'haiku' }] }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      subtasks: ['Build'],
      steps: [{ title: 'Build', estimate: null, model: 'haiku' }],
    });
  });

  it('templates CRUD: 201, 409 duplicate, PATCH rename conflict 409, DELETE 204, 404 unknown', async () => {
    const p = await createProject();
    expect(await (await app.request(`/api/projects/${p.id}/templates`)).json()).toEqual([]);
    const created = await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', { name: ' feature ', description: 'Feature work', subtasks: ['Run tests', 'Update docs'] }),
    );
    expect(created.status).toBe(201);
    const feature = (await created.json()) as Tpl;
    expect(feature).toMatchObject({
      projectId: p.id,
      name: 'feature',
      description: 'Feature work',
      subtasks: ['Run tests', 'Update docs'],
    });
    const bugfix = (await (
      await app.request(
        `/api/projects/${p.id}/templates`,
        json('POST', { name: 'Bugfix', subtasks: ['Add a failing test'] }),
      )
    ).json()) as Tpl;
    const listed = (await (await app.request(`/api/projects/${p.id}/templates`)).json()) as Tpl[];
    expect(listed.map((t) => t.name)).toEqual(['Bugfix', 'feature']);

    const dup = await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', { name: 'FEATURE', subtasks: ['x'] }),
    );
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toBe('Template name already exists: FEATURE');
    expect(
      (await app.request(`/api/projects/${p.id}/templates`, json('POST', { name: 'x', subtasks: [] }))).status,
    ).toBe(400);
    expect(
      (await app.request(`/api/projects/${p.id}/templates`, json('POST', { name: '', subtasks: ['a'] }))).status,
    ).toBe(400);
    expect(
      (await app.request('/api/projects/nope/templates', json('POST', { name: 'x', subtasks: ['a'] }))).status,
    ).toBe(404);
    expect((await app.request('/api/projects/nope/templates')).status).toBe(404);

    const patched = await app.request(
      `/api/templates/${feature.id}`,
      json('PATCH', { description: null, subtasks: ['Implement', 'Run tests'] }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      name: 'feature',
      description: null,
      subtasks: ['Implement', 'Run tests'],
    });
    expect((await app.request(`/api/templates/${bugfix.id}`, json('PATCH', { name: 'Feature' }))).status).toBe(409);
    expect((await app.request('/api/templates/nope', json('PATCH', { name: 'y' }))).status).toBe(404);

    expect((await app.request(`/api/templates/${bugfix.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/templates/${bugfix.id}`, { method: 'DELETE' })).status).toBe(404);
    const acts = (await (await app.request(`/api/projects/${p.id}/activity?limit=10`)).json()) as Array<{
      type: string;
      taskId: string | null;
    }>;
    expect(acts.filter((a) => a.type.startsWith('template.')).map((a) => a.type)).toEqual([
      'template.deleted',
      'template.updated',
      'template.created',
      'template.created',
    ]);
  });

  it('task fields round-trip over POST / GET / PATCH; 400 on 51 criteria and a bad priority', async () => {
    const p = await createProject();
    const url = `/api/projects/${p.id}/templates`;
    const created = await app.request(
      url,
      json('POST', {
        name: 'rich',
        subtasks: ['a'],
        taskDescription: 'Body',
        criteria: ['c1', 'c2'],
        priority: 'p1',
        estimate: 'M',
      }),
    );
    expect(created.status).toBe(201);
    const rich = (await created.json()) as { id: string };
    const want = { taskDescription: 'Body', criteria: ['c1', 'c2'], priority: 'p1', estimate: 'M' };
    expect(rich).toMatchObject(want);
    expect(((await (await app.request(url)).json()) as unknown[])[0]).toMatchObject(want);

    const patched = await app.request(
      `/api/templates/${rich.id}`,
      json('PATCH', { criteria: ['only'], priority: null, estimate: 45 }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      taskDescription: 'Body',
      criteria: ['only'],
      priority: null,
      estimate: 45,
    });

    const many = Array.from({ length: 51 }, (_, i) => `c${i}`);
    expect((await app.request(url, json('POST', { name: 'x', subtasks: ['a'], criteria: many }))).status).toBe(400);
    expect((await app.request(url, json('POST', { name: 'x', subtasks: ['a'], priority: 'p9' }))).status).toBe(400);
    expect((await app.request(`/api/templates/${rich.id}`, json('PATCH', { criteria: many }))).status).toBe(400);
    expect((await app.request(`/api/templates/${rich.id}`, json('PATCH', { priority: 'urgent' }))).status).toBe(400);
  });

  it('POST /api/tasks with template expands steps; unknown template 404', async () => {
    const p = await createProject();
    await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', { name: 'feature', subtasks: ['Run tests', 'Update docs'] }),
    );
    const res = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'Add X', subtasks: ['Implement X'], template: 'Feature' }),
    );
    expect(res.status).toBe(201);
    const task = (await res.json()) as { subtasks: Array<{ title: string }> };
    expect(task.subtasks.map((s) => s.title)).toEqual(['Implement X', 'Run tests', 'Update docs']);
    const missing = await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'Y', template: 'nope' }));
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe('Template not found: nope (available: feature)');
  });

  it('POST /api/tasks and bulk with templateParams substitute {{name}}; a missing required param is 400 listing the params', async () => {
    const p = await createProject();
    const created = await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', {
        name: 'release',
        subtasks: ['Tag {{version}}'],
        taskDescription: 'Ship {{version}} to {{env}}',
        criteria: ['Notes for {{version}}'],
        params: [
          { name: 'version', required: true },
          { name: 'env', default: 'prod' },
        ],
        verification: ['{{version}} is live'],
      }),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ verification: ['{{version}} is live'] });
    const res = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'R', template: 'release', templateParams: { version: '1.2.0' } }),
    );
    expect(res.status).toBe(201);
    const task = (await res.json()) as {
      description: string;
      subtasks: Array<{ title: string }>;
      criteria: Array<{ text: string }>;
    };
    expect(task.subtasks.map((s) => s.title)).toEqual(['Tag 1.2.0', 'Verify: 1.2.0 is live']);
    expect(task.description).toBe('Ship 1.2.0 to prod');
    expect(task.criteria.map((c) => c.text)).toEqual(['Notes for 1.2.0']);

    const bad = await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'B', template: 'release' }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('missing required parameter(s): version');
    const bulkBad = await app.request(
      `/api/projects/${p.id}/tasks/bulk`,
      json('POST', { tasks: [{ title: 'B', template: 'release' }] }),
    );
    expect(bulkBad.status).toBe(400);
    const bulk = await app.request(
      `/api/projects/${p.id}/tasks/bulk`,
      json('POST', { tasks: [{ title: 'B', template: 'release', templateParams: { version: '3' } }] }),
    );
    expect(bulk.status).toBe(201);
    const noTpl = await app.request(
      '/api/tasks',
      json('POST', { projectId: p.id, title: 'N', templateParams: { version: '1' } }),
    );
    expect(noTpl.status).toBe(400);
  });

  it('GET /api/milestones/:id/forecast: burn-down, ETA, risk against the due date; 404 unknown; late ones reach the overview', async () => {
    const p = await createProject();
    const mk = async (name: string, dueDate: string) =>
      (await (
        await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name, dueDate }))
      ).json()) as Milestone;
    const late = await mk('Late', '2020-01-01');
    const fine = await mk('Fine', '2099-01-01');
    await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'open', milestoneId: late.id }));
    const done = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'x', milestoneId: fine.id }))
    ).json()) as { id: string };
    await app.request(`/api/tasks/${done.id}`, json('PATCH', { status: 'done' }));

    const lateRes = await app.request(`/api/milestones/${late.id}/forecast`);
    expect(lateRes.status).toBe(200);
    const lateF = (await lateRes.json()) as MilestoneForecast;
    expect(MilestoneForecastSchema.parse(lateF)).toBeTruthy();
    expect(lateF).toMatchObject({
      milestoneId: late.id,
      name: 'Late',
      dueDate: '2020-01-01',
      open: 1,
      risk: 'late',
      uncertain: true,
      etaDate: null,
    });
    expect(lateF.points).toHaveLength(1);
    expect(lateF.points[0]).toMatchObject({ total: 1, open: 1, done: 0 });
    expect(lateF.ideal).toBeNull();

    const fineF = (await (await app.request(`/api/milestones/${fine.id}/forecast`)).json()) as MilestoneForecast;
    expect(fineF).toMatchObject({ open: 0, risk: 'ok' });
    expect(fineF.etaDate).toBe(fineF.points[0]!.date);

    expect((await app.request('/api/milestones/nope/forecast')).status).toBe(404);

    const overview = OverviewSchema.parse(await (await app.request('/api/overview')).json());
    expect(overview.atRiskMilestones).toEqual([
      expect.objectContaining({ id: late.id, projectId: p.id, name: 'Late', risk: 'late', open: 1, etaDate: null }),
    ]);
  });

  it('milestones CRUD: 201, 409 duplicate, PATCH rename conflict 409, DELETE 204 detaches tasks, 404 unknown', async () => {
    const p = await createProject();
    expect(await (await app.request(`/api/projects/${p.id}/milestones`)).json()).toEqual([]);
    const created = await app.request(
      `/api/projects/${p.id}/milestones`,
      json('POST', { name: ' v1.0 ', description: 'First release', dueDate: '2026-12-01' }),
    );
    expect(created.status).toBe(201);
    const v1 = (await created.json()) as Milestone;
    expect(v1).toMatchObject({ projectId: p.id, name: 'v1.0', description: 'First release', dueDate: '2026-12-01' });
    const beta = (await (
      await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name: 'Beta' }))
    ).json()) as Milestone;

    const dup = await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name: 'V1.0' }));
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toBe('Milestone name already exists: V1.0');
    expect((await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name: '' }))).status).toBe(400);
    expect(
      (await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name: 'x', dueDate: 'tomorrow' }))).status,
    ).toBe(400);
    expect((await app.request('/api/projects/nope/milestones', json('POST', { name: 'x' }))).status).toBe(404);
    expect((await app.request('/api/projects/nope/milestones')).status).toBe(404);

    // Tasks join by id (UI) or by name; the list filter takes an id or `none`.
    const a = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'A', milestoneId: v1.id }))
    ).json()) as { id: string; milestoneId: string | null };
    expect(a.milestoneId).toBe(v1.id);
    const b = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'B', milestone: 'beta' }))
    ).json()) as {
      id: string;
      milestoneId: string | null;
    };
    expect(b.milestoneId).toBe(beta.id);
    await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'C' }));
    const titlesOf = async (query: string) =>
      ((await (await app.request(`/api/projects/${p.id}/tasks?${query}`)).json()) as Array<{ title: string }>).map(
        (t) => t.title,
      );
    expect(await titlesOf(`milestone=${v1.id}`)).toEqual(['A']);
    expect(await titlesOf('milestone=none')).toEqual(['C']);
    expect(await titlesOf('milestone=')).toEqual(['A', 'B', 'C']);
    const listed = (await (await app.request(`/api/projects/${p.id}/milestones`)).json()) as MilestoneWithCounts[];
    expect(listed.map((m) => [m.name, m.taskCounts.total])).toEqual([
      ['Beta', 1],
      ['v1.0', 1],
    ]);
    const moved = await app.request(`/api/tasks/${a.id}`, json('PATCH', { milestoneId: null }));
    expect(((await moved.json()) as { milestoneId: string | null }).milestoneId).toBeNull();
    expect((await app.request(`/api/tasks/${a.id}`, json('PATCH', { milestone: 'nope' }))).status).toBe(404);

    const patched = await app.request(`/api/milestones/${v1.id}`, json('PATCH', { description: null, dueDate: null }));
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ name: 'v1.0', description: null, dueDate: null });
    expect((await app.request(`/api/milestones/${beta.id}`, json('PATCH', { name: 'V1.0' }))).status).toBe(409);
    expect((await app.request('/api/milestones/nope', json('PATCH', { name: 'y' }))).status).toBe(404);

    expect((await app.request(`/api/milestones/${beta.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/milestones/${beta.id}`, { method: 'DELETE' })).status).toBe(404);
    const detached = (await (await app.request(`/api/tasks/${b.id}`)).json()) as { milestoneId: string | null };
    expect(detached.milestoneId).toBeNull();
    const acts = (await (await app.request(`/api/projects/${p.id}/activity?limit=20`)).json()) as Array<{
      type: string;
      payload: unknown;
    }>;
    expect(acts.filter((x) => x.type.startsWith('milestone.')).map((x) => x.type)).toEqual([
      'milestone.deleted',
      'milestone.updated',
      'milestone.created',
      'milestone.created',
    ]);
    expect(acts.find((x) => x.type === 'milestone.deleted')?.payload).toEqual({
      name: 'Beta',
      detachedTasks: 1,
      milestoneId: expect.any(String),
      taskIds: [expect.any(String)],
    });
  });

  it('schedules CRUD + run now: 201, 400 bad cron / zone, 409 duplicate, PATCH, run 201, DELETE 204, 404 unknown', async () => {
    const p = await createProject();
    await app.request(`/api/projects/${p.id}/templates`, json('POST', { name: 'chore', subtasks: ['Update', 'Test'] }));
    expect(await (await app.request(`/api/projects/${p.id}/schedules`)).json()).toEqual([]);
    const created = await app.request(
      `/api/projects/${p.id}/schedules`,
      json('POST', {
        name: ' Deps ',
        cron: '0 9 * * mon',
        timezone: 'Europe/Warsaw',
        title: 'Dependency update',
        template: 'CHORE',
      }),
    );
    expect(created.status).toBe(201);
    const s = ScheduleSchema.parse(await created.json());
    expect(s).toMatchObject({ projectId: p.id, name: 'Deps', template: 'chore', enabled: true, lastRunAt: null });
    expect(s.nextRunAt).not.toBeNull();

    const bad = await app.request(
      `/api/projects/${p.id}/schedules`,
      json('POST', { name: 'x', cron: '61 * * * *', title: 'X' }),
    );
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain('minute value 61 is out of range 0-59');
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/schedules`,
          json('POST', { name: 'x', cron: '0 0 30 2 *', title: 'X' }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/schedules`,
          json('POST', { name: 'x', cron: '@daily', title: 'X', timezone: 'Mars/Base' }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await app.request(`/api/projects/${p.id}/schedules`, json('POST', { name: 'deps', cron: '@daily', title: 'X' })))
        .status,
    ).toBe(409);
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/schedules`,
          json('POST', { name: 'y', cron: '@daily', title: 'Y', milestone: 'nope' }),
        )
      ).status,
    ).toBe(404);
    expect((await app.request('/api/projects/nope/schedules')).status).toBe(404);

    await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: 'chore' }));
    const patched = await app.request(
      `/api/schedules/${s.id}`,
      json('PATCH', { enabled: false, template: null, labels: ['CHORE'], timezone: 'europe/warsaw' }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      enabled: false,
      nextRunAt: null,
      template: null,
      templateId: null,
      labels: ['chore'],
      timezone: 'Europe/Warsaw',
    });
    expect((await app.request(`/api/schedules/${s.id}`, json('PATCH', { labels: ['nope'] }))).status).toBe(404);
    expect((await app.request('/api/schedules/nope', json('PATCH', { enabled: true }))).status).toBe(404);
    // Schedule + template labels over the per-task max: 409 (every run would fail).
    const many = Array.from({ length: 10 }, (_, i) => `m${i}`);
    for (const name of many) await app.request(`/api/projects/${p.id}/labels`, json('POST', { name }));
    await app.request(
      `/api/projects/${p.id}/templates`,
      json('POST', { name: 'tagged', subtasks: ['x'], labels: ['chore'] }),
    );
    const over = await app.request(`/api/schedules/${s.id}`, json('PATCH', { template: 'tagged', labels: many }));
    expect(over.status).toBe(409);
    expect(JSON.stringify(await over.json())).toContain("including the template's");

    const run = await app.request(`/api/schedules/${s.id}/run`, { method: 'POST' });
    expect(run.status).toBe(201);
    const result = ScheduleRunResultSchema.parse(await run.json());
    const task = (await (await app.request(`/api/tasks/${result.taskId}`)).json()) as {
      title: string;
      labels: { name: string }[];
    };
    expect(task.title).toMatch(/^Dependency update \d{4}-\d{2}-\d{2}$/);
    expect(task.labels.map((l) => l.name)).toEqual(['chore']);
    expect(result.schedule).toMatchObject({ lastTaskId: result.taskId, nextRunAt: null });
    expect((await app.request('/api/schedules/nope/run', { method: 'POST' })).status).toBe(404);

    expect((await app.request(`/api/schedules/${s.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/schedules/${s.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await app.request(`/api/tasks/${result.taskId}`)).status).toBe(200);
    const acts = (await (await app.request(`/api/projects/${p.id}/activity?limit=20`)).json()) as Array<{
      type: string;
    }>;
    expect(acts.filter((x) => x.type.startsWith('schedule.')).map((x) => x.type)).toEqual([
      'schedule.deleted',
      'schedule.updated',
      'schedule.created',
    ]);
  });

  it('decisions: create 201 (proposed / accepted), list filters, PATCH verdicts and edits, 404 / 409 / 400', async () => {
    const p = await createProject();
    const base = `/api/projects/${p.id}/decisions`;
    expect(await (await app.request(base)).json()).toEqual([]);
    const task = (await (await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T' }))).json()) as {
      id: string;
    };
    const created = await app.request(
      base,
      json('POST', { title: ' Use SQLite ', decision: 'WAL mode', taskId: task.id }),
    );
    expect(created.status).toBe(201);
    const a = (await created.json()) as Decision;
    expect(a).toMatchObject({
      number: 1,
      title: 'Use SQLite',
      status: 'proposed',
      taskId: task.id,
      taskTitle: 'T',
      agentName: null,
    });
    const b = (await (
      await app.request(base, json('POST', { title: 'Hono', decision: 'h', status: 'accepted' }))
    ).json()) as Decision;
    expect(b).toMatchObject({ number: 2, status: 'accepted' });

    expect((await app.request(base, json('POST', { title: '', decision: 'x' }))).status).toBe(400);
    expect((await app.request(base, json('POST', { title: 'x', decision: 'x', status: 'superseded' }))).status).toBe(
      400,
    );
    expect((await app.request(base, json('POST', { title: 'x', decision: 'x', taskId: 'nope' }))).status).toBe(404);
    expect((await app.request(base, json('POST', { title: 'x', decision: 'x', supersedesId: a.id }))).status).toBe(409);
    expect((await app.request('/api/projects/nope/decisions')).status).toBe(404);

    const accepted = await app.request(
      `/api/decisions/${a.id}`,
      json('PATCH', { status: 'accepted', consequences: 'No server' }),
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ status: 'accepted', consequences: 'No server' });
    expect((await app.request(`/api/decisions/${a.id}`, json('PATCH', { status: 'rejected' }))).status).toBe(409);
    expect((await app.request(`/api/decisions/${a.id}`, json('PATCH', { title: 'locked' }))).status).toBe(409);
    expect((await app.request('/api/decisions/nope', json('PATCH', { title: 'y' }))).status).toBe(404);
    expect((await app.request(`/api/decisions/${a.id}`, json('PATCH', { status: 'superseded' }))).status).toBe(400);
    const next = (await (
      await app.request(
        base,
        json('POST', { title: 'Postgres', decision: 'p', supersedesId: a.id, status: 'accepted' }),
      )
    ).json()) as Decision;
    expect(await (await app.request(`/api/decisions/${a.id}`)).json()).toMatchObject({
      status: 'superseded',
      supersededById: next.id,
      supersededByNumber: 3,
    });
    expect((await app.request('/api/decisions/nope')).status).toBe(404);

    const titles = async (q: string) =>
      ((await (await app.request(`${base}?${q}`)).json()) as Decision[]).map((d) => d.title);
    expect(await titles('')).toEqual(['Use SQLite', 'Hono', 'Postgres']);
    expect(await titles('status=accepted')).toEqual(['Hono', 'Postgres']);
    expect(await titles(`taskId=${task.id}&status=`)).toEqual(['Use SQLite']);
    expect((await app.request(`${base}?status=nope`)).status).toBe(400);
  });

  it('decision votes: PUT / DELETE / GET votes, mine per caller, 400 / 404 / 409', async () => {
    const { agent, project } = services.agents.register({ name: 'voter', project: 'demo' });
    const base = `/api/projects/${project.id}/decisions`;
    const d = (await (await app.request(base, json('POST', { title: 'V', decision: 'v' }))).json()) as Decision;
    const asAgent = (method: string, body?: unknown) => ({
      ...json(method, body),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    const url = `/api/decisions/${d.id}/vote`;
    const put = await app.request(url, asAgent('PUT', { vote: 'for' }));
    expect(put.status).toBe(200);
    expect(((await put.json()) as Decision).votes).toEqual({ for: 1, against: 0, mine: 'for' });
    expect(((await (await app.request(url, json('PUT', { vote: 'against' }))).json()) as Decision).votes).toEqual({
      for: 1,
      against: 1,
      mine: 'against',
    });
    expect(((await (await app.request(`/api/decisions/${d.id}`, asAgent('GET'))).json()) as Decision).votes.mine).toBe(
      'for',
    );
    expect(((await (await app.request(base, asAgent('GET'))).json()) as Decision[])[0]!.votes).toEqual({
      for: 1,
      against: 1,
      mine: 'for',
    });
    const voters = (await (await app.request(`/api/decisions/${d.id}/votes`)).json()) as Array<{
      voterId: string;
      voterName: string | null;
      vote: string;
    }>;
    expect(voters).toHaveLength(2);
    expect(voters.find((v) => v.voterId === agent.id)).toMatchObject({ voterName: 'voter', vote: 'for' });
    expect(((await (await app.request(url, asAgent('DELETE'))).json()) as Decision).votes).toEqual({
      for: 0,
      against: 1,
      mine: null,
    });
    expect((await app.request(url, json('PUT', { vote: 'maybe' }))).status).toBe(400);
    expect((await app.request('/api/decisions/nope/vote', json('PUT', { vote: 'for' }))).status).toBe(404);
    expect((await app.request('/api/decisions/nope/vote', json('DELETE'))).status).toBe(404);
    expect((await app.request('/api/decisions/nope/votes')).status).toBe(404);
    await app.request(`/api/decisions/${d.id}`, json('PATCH', { status: 'accepted' }));
    expect((await app.request(url, json('PUT', { vote: 'for' }))).status).toBe(409);
    expect((await app.request(url, json('DELETE'))).status).toBe(409);
  });

  it('attributes decisions created over REST to the agent from x-awm-agent-id', async () => {
    const { agent, project } = services.agents.register({ name: 'dec', project: 'demo' });
    const res = await app.request(`/api/projects/${project.id}/decisions`, {
      ...json('POST', { title: 't', decision: 'd' }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(await res.json()).toMatchObject({ agentId: agent.id, agentName: 'dec' });
    const acts = (await (await app.request(`/api/projects/${project.id}/activity?limit=1`)).json()) as Array<
      Record<string, unknown>
    >;
    expect(acts[0]).toMatchObject({ type: 'decision.proposed', agentName: 'dec', payload: { number: 1, title: 't' } });
  });

  it('attributes template changes to the agent from x-awm-agent-id', async () => {
    const { agent, project } = services.agents.register({ name: 'tpl', project: 'demo' });
    const res = await app.request(`/api/projects/${project.id}/templates`, {
      ...json('POST', { name: 'feature', subtasks: ['a'] }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    expect(res.status).toBe(201);
    const acts = (await (await app.request(`/api/projects/${project.id}/activity?limit=1`)).json()) as Array<
      Record<string, unknown>
    >;
    expect(acts[0]).toMatchObject({
      type: 'template.created',
      agentId: agent.id,
      agentName: 'tpl',
      payload: { name: 'feature', stepCount: 1 },
    });
  });
});

describe('definition of done over REST', () => {
  type Item = { id: string; text: string };
  type ProjectBody = { id: string; definitionOfDone: Item[] };
  type TaskBody = {
    id: string;
    status: string;
    dodCheck: { checkedAt: string; items: Array<Item & { confirmed: boolean }> } | null;
  };

  it('PATCH /api/projects/:id definitionOfDone round-trips; 400 on >20 items, >200 chars, duplicates', async () => {
    const p = await createProject();
    expect(((await (await app.request(`/api/projects/${p.id}`)).json()) as ProjectBody).definitionOfDone).toHaveLength(
      3,
    );
    const res = await app.request(
      `/api/projects/${p.id}`,
      json('PATCH', { definitionOfDone: ['Tests pass', '  Docs updated'] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectBody;
    expect(body.definitionOfDone.map((i) => i.text)).toEqual(['Tests pass', 'Docs updated']);
    const listed = (await (await app.request('/api/projects')).json()) as ProjectBody[];
    expect(listed[0]!.definitionOfDone).toEqual(body.definitionOfDone);

    const tooMany = Array.from({ length: 21 }, (_, i) => `item ${i}`);
    for (const bad of [tooMany, ['x'.repeat(201)], ['Tests pass', 'tests PASS'], ['  ']]) {
      expect((await app.request(`/api/projects/${p.id}`, json('PATCH', { definitionOfDone: bad }))).status).toBe(400);
    }
    const after = (await (await app.request(`/api/projects/${p.id}`)).json()) as ProjectBody;
    expect(after.definitionOfDone).toEqual(body.definitionOfDone);
  });

  it('PATCH /api/tasks/:id dodConfirmed: snapshot on done, toggles later, 409 for unknown ids or a non-done task', async () => {
    const p = await createProject();
    const proj = (await (
      await app.request(`/api/projects/${p.id}`, json('PATCH', { definitionOfDone: ['Tests pass', 'Docs'] }))
    ).json()) as ProjectBody;
    const [tests, docs] = proj.definitionOfDone;
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T' }))
    ).json()) as TaskBody;
    const url = `/api/tasks/${task.id}`;

    const early = await app.request(url, json('PATCH', { dodConfirmed: [tests!.id] }));
    expect(early.status).toBe(409);
    const unknown = await app.request(url, json('PATCH', { status: 'done', dodConfirmed: ['nope'] }));
    expect(unknown.status).toBe(409);
    expect(((await unknown.json()) as { error: string }).error).toContain(
      `Unknown DoD item ids: nope. Current items: ${tests!.id}=Tests pass`,
    );

    const done = (await (await app.request(url, json('PATCH', { status: 'done' }))).json()) as TaskBody;
    expect(done.dodCheck?.items.map((i) => i.confirmed)).toEqual([false, false]);
    const ticked = (await (
      await app.request(url, json('PATCH', { dodConfirmed: [tests!.id, docs!.id] }))
    ).json()) as TaskBody;
    expect(ticked.dodCheck?.items.map((i) => i.confirmed)).toEqual([true, true]);
    expect(ticked).not.toHaveProperty('dodWarning');
    const listed = (await (await app.request(`/api/projects/${p.id}/tasks`)).json()) as TaskBody[];
    expect(listed[0]!.dodCheck).toEqual(ticked.dodCheck);
  });
});

describe('review gate over REST', () => {
  type TaskBody = {
    id: string;
    status: string;
    assignedAgentId: string | null;
    dodCheck: { items: Array<{ id: string; confirmed: boolean }> } | null;
  };
  const err = async (res: Response) => ((await res.json()) as { error: string }).error;

  it('PATCH reviewRequired; agents (x-awm-agent-id) finish with in_review, the human approves or sends back', async () => {
    const reg = services.agents.register({ name: 'alice', project: 'demo' });
    const pid = reg.project.id;
    const asAgent = (method: string, body?: unknown): RequestInit => {
      const init = json(method, body);
      return { ...init, headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': reg.agent.id } };
    };
    const task = (await (
      await app.request('/api/tasks', asAgent('POST', { projectId: pid, title: 'T' }))
    ).json()) as TaskBody;
    const url = `/api/tasks/${task.id}`;

    // Gate off: in_review is a 409, agent done works as before (checked on a second task).
    expect((await app.request(url, json('PATCH', { status: 'in_review' }))).status).toBe(409);
    const proj = await app.request(`/api/projects/${pid}`, json('PATCH', { reviewRequired: true }));
    expect(((await proj.json()) as { reviewRequired: boolean }).reviewRequired).toBe(true);
    expect((await app.request(`/api/projects/${pid}`, json('PATCH', { reviewRequired: 'yes' }))).status).toBe(400);

    const rejected = await app.request(url, asAgent('PATCH', { status: 'done' }));
    expect(rejected.status).toBe(409);
    expect(await err(rejected)).toMatch(/requires review/);
    expect((await app.request(`${url}/move`, asAgent('POST', { status: 'done' }))).status).toBe(409);
    const inReview = (await (await app.request(url, asAgent('PATCH', { status: 'in_review' }))).json()) as TaskBody;
    expect(inReview.status).toBe('in_review');
    expect((await app.request(`${url}/claim`, asAgent('POST'))).status).toBe(409);

    // Send back: 400 without a comment, 409 for an agent, then the human.
    expect((await app.request(`${url}/return`, json('POST', { comment: '  ' }))).status).toBe(400);
    expect((await app.request(`${url}/return`, asAgent('POST', { comment: 'x' }))).status).toBe(409);
    const back = await app.request(`${url}/return`, json('POST', { comment: 'Add tests' }));
    expect(back.status).toBe(200);
    expect(((await back.json()) as TaskBody).status).toBe('in_progress');
    expect((await app.request(`${url}/return`, json('POST', { comment: 'again' }))).status).toBe(409);
    const messages = (await (await app.request(`/api/projects/${pid}/messages`)).json()) as Array<{
      fromAgentId: string | null;
      toAgentId: string;
      text: string;
    }>;
    expect(messages[0]).toMatchObject({ fromAgentId: null, toAgentId: reg.agent.id });

    // Approve: the human's PATCH done.
    await app.request(url, asAgent('PATCH', { status: 'in_review' }));
    const approved = await app.request(url, json('PATCH', { status: 'done' }));
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as TaskBody).status).toBe('done');
    const counts = (await (await app.request(`/api/projects/${pid}/tasks/index`)).json()) as {
      counts: Record<string, number>;
    };
    expect(counts.counts).toMatchObject({ done: 1, in_review: 0 });
  });
});

describe('GET /api/projects/:id/tasks filters', () => {
  type Row = { title: string; updatedAt: string };
  const list = async (projectId: string, qs: string) => {
    const res = await app.request(`/api/projects/${projectId}/tasks${qs}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as Row[]).map((t) => t.title);
  };

  afterEach(() => vi.useRealTimers());

  it('GET /tasks accepts status list, q, agent, dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = await createProject();
    const { agent } = services.agents.register({ name: 'alice', project: 'demo' });
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    services.tasks.create({ projectId: p.id, title: 'Login page', agentId: agent.id });
    vi.setSystemTime(new Date('2026-03-02T12:00:00.000Z'));
    services.tasks.create({ projectId: p.id, title: 'Logout', status: 'blocked', subtasks: ['fix LOGIN redirect'] });
    vi.setSystemTime(new Date('2026-03-03T12:00:00.000Z'));
    services.tasks.create({ projectId: p.id, title: '100% coverage', status: 'done' });

    expect(await list(p.id, '')).toEqual(['Login page', 'Logout', '100% coverage']);
    expect(await list(p.id, '?status=todo,blocked')).toEqual(['Login page', 'Logout']);
    expect(await list(p.id, '?q=login')).toEqual(['Login page', 'Logout']);
    expect(await list(p.id, '?q=LOGIN+redirect')).toEqual(['Logout']);
    expect(await list(p.id, `?q=${encodeURIComponent('0%')}`)).toEqual(['100% coverage']);
    expect(await list(p.id, `?agent=${agent.id}`)).toEqual(['Login page']);
    expect(await list(p.id, '?agent=none')).toEqual(['Logout', '100% coverage']);
    // Inclusive bounds on updatedAt; offsets are normalised to UTC.
    expect(await list(p.id, '?updatedFrom=2026-03-02T12:00:00.000Z')).toEqual(['Logout', '100% coverage']);
    expect(await list(p.id, '?updatedTo=2026-03-02T12:00:00.000Z')).toEqual(['Login page', 'Logout']);
    expect(
      await list(
        p.id,
        `?updatedFrom=${encodeURIComponent('2026-03-02T00:00:00+02:00')}&updatedTo=2026-03-02T23:59:59.999Z`,
      ),
    ).toEqual(['Logout']);
    expect(await list(p.id, '?q=log&status=blocked&agent=none&updatedFrom=2026-03-01T00:00:00Z')).toEqual(['Logout']);
  });

  it('GET /tasks returns 400 for bad status, q > 200, bad datetime, from > to', async () => {
    const p = await createProject();
    for (const qs of [
      '?status=bogus',
      '?status=todo,bogus',
      `?q=${'x'.repeat(201)}`,
      '?updatedFrom=yesterday',
      '?updatedTo=2026-01-01',
      '?updatedFrom=2026-02-01T00:00:00Z&updatedTo=2026-01-01T00:00:00Z',
    ]) {
      const res = await app.request(`/api/projects/${p.id}/tasks${qs}`);
      expect(res.status, qs).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
    expect((await app.request('/api/projects/nope/tasks?q=x')).status).toBe(404);
  });

  it('GET /tasks treats empty params as absent', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'A' });
    services.tasks.create({ projectId: p.id, title: 'B', status: 'done' });
    expect(await list(p.id, '?status=&q=&agent=&updatedFrom=&updatedTo=')).toEqual(['A', 'B']);
    expect(await list(p.id, '?q=%20%20')).toEqual(['A', 'B']);
  });

  it('GET /tasks with unknown agent id returns []', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'A' });
    expect(await list(p.id, '?agent=no-such-agent')).toEqual([]);
  });
});

describe('archiving over REST', () => {
  const titles = async (projectId: string, qs = '') => {
    const res = await app.request(`/api/projects/${projectId}/tasks${qs}`);
    expect(res.status, qs).toBe(200);
    return ((await res.json()) as { title: string }[]).map((t) => t.title);
  };

  it('GET /tasks?includeArchived=true|false|1|0|bogus', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'Open' });
    const done = services.tasks.create({ projectId: p.id, title: 'Done', status: 'done' });
    services.tasks.update(done.id, { archived: true });
    expect(await titles(p.id)).toEqual(['Open']);
    expect(await titles(p.id, '?includeArchived=false')).toEqual(['Open']);
    expect(await titles(p.id, '?includeArchived=0')).toEqual(['Open']);
    expect(await titles(p.id, '?includeArchived=')).toEqual(['Open']);
    expect(await titles(p.id, '?includeArchived=true')).toEqual(['Open', 'Done']);
    expect(await titles(p.id, '?includeArchived=1&status=done')).toEqual(['Done']);
    expect((await app.request(`/api/projects/${p.id}/tasks?includeArchived=bogus`)).status).toBe(400);
    // The detail of an archived task is returned normally.
    const res = await app.request(`/api/tasks/${done.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { archivedAt: string | null }).archivedAt).not.toBeNull();
  });

  it('PATCH /api/tasks/:id {archived} archives a done task, 409 when not done', async () => {
    const p = await createProject();
    const open = services.tasks.create({ projectId: p.id, title: 'Open' });
    const res = await app.request(`/api/tasks/${open.id}`, json('PATCH', { archived: true }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('Only done tasks can be archived');
    const done = services.tasks.create({ projectId: p.id, title: 'Done', status: 'done' });
    const ok = await app.request(`/api/tasks/${done.id}`, json('PATCH', { archived: true }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { archivedAt: string | null }).archivedAt).not.toBeNull();
    const back = await app.request(`/api/tasks/${done.id}`, json('PATCH', { archived: false }));
    expect(((await back.json()) as { archivedAt: string | null }).archivedAt).toBeNull();
  });

  it('POST /api/projects/:id/archive-done -> {archived}; counts in GET /api/projects; 400 / 404', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'Open' });
    services.tasks.create({ projectId: p.id, title: 'D1', status: 'done' });
    services.tasks.create({ projectId: p.id, title: 'D2', status: 'done' });
    const res = await app.request(`/api/projects/${p.id}/archive-done`, json('POST', { olderThanDays: 0 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ archived: 2 });
    expect(await titles(p.id)).toEqual(['Open']);
    const projects = (await (await app.request('/api/projects')).json()) as {
      taskCounts: { total: number; done: number };
      archivedCount: number;
    }[];
    expect(projects[0]).toMatchObject({ taskCounts: { total: 1, done: 0 }, archivedCount: 2 });
    for (const body of [{}, { olderThanDays: -1 }, { olderThanDays: 1.5 }, { olderThanDays: '3' }]) {
      expect(
        (await app.request(`/api/projects/${p.id}/archive-done`, json('POST', body))).status,
        JSON.stringify(body),
      ).toBe(400);
    }
    expect((await app.request('/api/projects/nope/archive-done', json('POST', { olderThanDays: 0 }))).status).toBe(404);
  });
});

describe('move over REST', () => {
  const withAgent = (init: RequestInit, agentId: string): RequestInit => ({
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-awm-agent-id': agentId },
  });

  it('POST /api/tasks/:id/move -> 200 TaskDetail (reorder and status), 400 bad body, 404 unknown task', async () => {
    const p = await createProject();
    const a = services.tasks.create({ projectId: p.id, title: 'a' });
    const b = services.tasks.create({ projectId: p.id, title: 'b' });
    const res = await app.request(`/api/tasks/${b.id}/move`, json('POST', { beforeId: a.id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: b.id, position: 1, subtasks: [], activity: expect.any(Array) });
    const moved = await app.request(`/api/tasks/${a.id}/move`, json('POST', { status: 'done', beforeId: null }));
    expect(await moved.json()).toMatchObject({ id: a.id, status: 'done' });
    expect((await app.request(`/api/tasks/${a.id}/move`, json('POST', { status: 'nope' }))).status).toBe(400);
    expect((await app.request(`/api/tasks/${a.id}/move`, json('POST', { beforeId: '' }))).status).toBe(400);
    expect((await app.request('/api/tasks/missing/move', json('POST', {}))).status).toBe(404);
  });

  it('POST /api/subtasks/:id/move -> 200 Subtask; stale beforeId appends; 400; 404; attributed via x-awm-agent-id', async () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 't', subtasks: ['s1', 's2', 's3'] });
    const [s1, s2] = services.tasks.get(t.id)!.subtasks;
    const res = await app.request(
      `/api/subtasks/${s2.id}/move`,
      withAgent(json('POST', { beforeId: s1.id }), agent.id),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: s2.id, position: 1 });
    expect(services.activity.listForTask(t.id, 1)[0]).toMatchObject({ type: 'subtask.updated', agentId: agent.id });
    const stale = await app.request(`/api/subtasks/${s2.id}/move`, json('POST', { beforeId: 'gone' }));
    expect(await stale.json()).toMatchObject({ id: s2.id, position: 3 });
    expect(services.tasks.get(t.id)!.subtasks.map((s) => s.title)).toEqual(['s1', 's3', 's2']);
    expect((await app.request(`/api/subtasks/${s2.id}/move`, json('POST', { beforeId: 5 }))).status).toBe(400);
    expect((await app.request('/api/subtasks/missing/move', json('POST', {}))).status).toBe(404);
  });

  it('GET /api/tasks/:id returns subtasks in a deterministic order with duplicate positions', async () => {
    const p = await createProject();
    const t = services.tasks.create({ projectId: p.id, title: 't', subtasks: ['a', 'b', 'c'] });
    const ids = services.tasks.get(t.id)!.subtasks.map((s) => s.id);
    for (const id of ids) services.subtasks.update(id, { position: 1 });
    const res = await app.request(`/api/tasks/${t.id}`);
    const got = ((await res.json()) as { subtasks: { id: string }[] }).subtasks.map((s) => s.id);
    expect(got).toEqual([...ids].sort());
  });
});

describe('GET /api/search', () => {
  it('searches across projects, validates against SearchResultSchema and rejects a bad query', async () => {
    const a = services.agents.register({ name: 'alice', project: 'alpha' });
    const b = services.agents.register({ name: 'bob', project: 'beta' });
    services.tasks.create({ projectId: a.project.id, title: 'Tapir in alpha' });
    services.tasks.create({ projectId: b.project.id, title: 'Tapir in beta' });
    const res = await app.request('/api/search?q=tapir');
    expect(res.status).toBe(200);
    const body = SearchResultSchema.parse(await res.json());
    expect(body.results.map((h) => h.projectName).sort()).toEqual(['alpha', 'beta']);
    const one = SearchResultSchema.parse(
      await (await app.request(`/api/search?q=tapir&projectId=${b.project.id}&limit=5`)).json(),
    );
    expect(one.results.map((h) => h.projectName)).toEqual(['beta']);
    expect((await app.request('/api/search?q=')).status).toBe(400);
    expect((await app.request('/api/search?q=tapir&limit=500')).status).toBe(400);
  });

  it('parses mode and kinds: fts by default, hybrid falls back to fts without a query vector, bad values 400', async () => {
    const a = services.agents.register({ name: 'alice', project: 'alpha' });
    services.tasks.create({ projectId: a.project.id, title: 'Tapir task' });
    services.messages.post({ projectId: a.project.id, text: 'tapir message' }, { agentId: a.agent.id });
    const embed = vi.spyOn(services.embeddings, 'embedQuery').mockResolvedValue(null);
    const get = async (qs: string) =>
      SearchResultSchema.parse(await (await app.request(`/api/search?q=tapir${qs}`)).json());

    const fts = await get('');
    expect(fts.mode).toBe('fts');
    expect(fts.results).toHaveLength(2);
    expect(embed).not.toHaveBeenCalled();
    expect((await get('&kinds=message')).results.map((h) => h.kind)).toEqual(['message']);
    expect((await get('&kinds=task,%20message&mode=')).results).toHaveLength(2);
    const hybrid = await get('&mode=hybrid&kinds=task');
    expect(embed).toHaveBeenCalledWith('tapir');
    expect(hybrid.mode).toBe('fts');
    expect(hybrid.results.map((h) => h.kind)).toEqual(['task']);
    expect((await app.request('/api/search?q=tapir&mode=semantic')).status).toBe(400);
    expect((await app.request('/api/search?q=tapir&kinds=task,bogus')).status).toBe(400);
  });
});

describe('GET /api/overview', () => {
  it('returns agents and tasks across two projects and validates against OverviewSchema', async () => {
    const a = services.agents.register({ name: 'alice', project: 'alpha' });
    const b = services.agents.register({ name: 'bob', project: 'beta' });
    services.tasks.create({
      projectId: a.project.id,
      title: 'A',
      status: 'in_progress',
      agentId: a.agent.id,
      description: 'secret',
    });
    services.tasks.create({ projectId: b.project.id, title: 'B', status: 'blocked' });
    services.tasks.create({ projectId: b.project.id, title: 'C' });
    const res = await app.request('/api/overview');
    expect(res.status).toBe(200);
    const body = OverviewSchema.parse(await res.json());
    expect(body.tasks.map((t) => [t.title, t.projectName])).toEqual([
      ['B', 'beta'],
      ['A', 'alpha'],
    ]);
    expect(body.tasks[1]).not.toHaveProperty('description');
    expect(body.agents.map((x) => x.name).sort()).toEqual(['alice', 'bob']);
    expect(body.agents.find((x) => x.name === 'bob')?.projectName).toBe('beta');
  });

  it('?view=summary: slim tasks, group counts, no throughput; default response keeps its full shape; unknown view is 400', async () => {
    const a = services.agents.register({ name: 'alice', project: 'alpha' });
    services.tasks.create({
      projectId: a.project.id,
      title: 'A',
      status: 'in_progress',
      agentId: a.agent.id,
      description: 'secret',
    });
    services.tasks.create({ projectId: a.project.id, title: 'B', status: 'blocked' });
    const asked = services.tasks.create({ projectId: a.project.id, title: 'C', status: 'blocked' });
    services.questions.ask(asked.id, { question: 'go on?' });
    const held = services.tasks.create({ projectId: a.project.id, title: 'D', status: 'blocked', agentId: a.agent.id });
    const fullRes = await app.request('/api/overview');
    const fullText = await fullRes.text();
    const full = OverviewSchema.parse(JSON.parse(fullText));
    expect(Object.keys(full.tasks[0]!)).toContain('criteriaCounts');
    expect(full.throughput.length).toBeGreaterThan(0);

    const res = await app.request('/api/overview?view=summary');
    expect(res.status).toBe(200);
    const text = await res.text();
    const sum = OverviewSummarySchema.parse(JSON.parse(text));
    expect(sum).not.toHaveProperty('throughput');
    // counts cover every overview task; tasks leave out the unassigned blocked one without an open question (B).
    expect(sum.counts).toEqual({ needs_input: 1, in_review: 0, blocked: 2, in_progress: 1 });
    expect(sum.agents).toEqual(full.agents);
    expect(sum.atRiskMilestones).toEqual(full.atRiskMilestones);
    expect(full.tasks.map((t) => t.title).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(sum.tasks.map((t) => t.id)).toEqual(full.tasks.filter((t) => t.title !== 'B').map((t) => t.id));
    expect(sum.tasks.some((t) => t.id === held.id)).toBe(true);
    expect(Object.keys(sum.tasks[0]!).sort()).toEqual(
      [
        'assignedAgent',
        'assignedAgentId',
        'id',
        'key',
        'openQuestions',
        'orphaned',
        'projectId',
        'projectName',
        'status',
        'subtaskCounts',
        'title',
        'updatedAt',
      ].sort(),
    );
    expect(Object.keys(sum.tasks.find((t) => t.title === 'A')!.assignedAgent!).sort()).toEqual([
      'id',
      'lastSeenAt',
      'name',
      'staleAt',
    ]);
    expect(text.length).toBeLessThan(fullText.length);

    expect((await app.request('/api/overview?view=bogus')).status).toBe(400);
    expect(await (await app.request('/api/overview?view=')).text()).toBe(fullText);
  });

  it('is host-guarded like other /api routes', async () => {
    const res = await app.request('/api/overview', { headers: { host: 'evil.example' } });
    expect(res.status).toBe(403);
  });
});

describe('notes history over REST', () => {
  type Version = {
    id: string;
    taskId: string;
    subtaskId: string | null;
    body: string;
    agentName: string | null;
    createdAt: string;
  };

  async function createTask(projectId: string, subtasks: string[] = []) {
    const res = await app.request('/api/tasks', json('POST', { projectId, title: 'T', subtasks }));
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; subtasks: Array<{ id: string }> };
  }

  it('GET /api/tasks/:id/note-versions returns newest-first after two PATCHes', async () => {
    const p = await createProject();
    const t = await createTask(p.id);
    const empty = await app.request(`/api/tasks/${t.id}/note-versions`);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);
    for (const notes of ['one', 'two', 'three']) {
      expect((await app.request(`/api/tasks/${t.id}`, json('PATCH', { notes }))).status).toBe(200);
    }
    const list = (await (await app.request(`/api/tasks/${t.id}/note-versions`)).json()) as Version[];
    expect(list.map((v) => v.body)).toEqual(['two', 'one']);
    expect(list[0]).toMatchObject({ taskId: t.id, subtaskId: null, agentName: null });
  });

  it('GET ?subtaskId= returns subtask versions; 404 for foreign subtask and unknown task; 400 invalid query', async () => {
    const p = await createProject();
    const t = await createTask(p.id, ['a']);
    const other = await createTask(p.id, ['x']);
    const subId = t.subtasks[0]!.id;
    await app.request(`/api/subtasks/${subId}`, json('PATCH', { notes: 'a1' }));
    await app.request(`/api/subtasks/${subId}`, json('PATCH', { notes: null }));
    const list = (await (await app.request(`/api/tasks/${t.id}/note-versions?subtaskId=${subId}`)).json()) as Version[];
    expect(list.map((v) => [v.subtaskId, v.body])).toEqual([[subId, 'a1']]);
    expect(await (await app.request(`/api/tasks/${t.id}/note-versions`)).json()).toEqual([]);
    expect((await app.request(`/api/tasks/${t.id}/note-versions?subtaskId=${other.subtasks[0]!.id}`)).status).toBe(404);
    expect((await app.request('/api/tasks/nope/note-versions')).status).toBe(404);
    expect((await app.request(`/api/tasks/${t.id}/note-versions?subtaskId=`)).status).toBe(400);
  });

  it('x-awm-agent-id header is recorded as agentName on the version', async () => {
    const { agent, project } = services.agents.register({ name: 'scribe', project: 'demo' });
    const t = await createTask(project.id);
    await app.request(`/api/tasks/${t.id}`, json('PATCH', { notes: 'draft' }));
    await app.request(`/api/tasks/${t.id}`, {
      ...json('PATCH', { notes: 'final' }),
      headers: { 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
    });
    const list = (await (await app.request(`/api/tasks/${t.id}/note-versions`)).json()) as Version[];
    expect(list).toEqual([expect.objectContaining({ body: 'draft', agentName: 'scribe' })]);
  });
});

describe('static UI (PWA manifest, LAN Host)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'awm-static-'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>AWM</title>');
    writeFileSync(
      path.join(dir, 'manifest.webmanifest'),
      JSON.stringify({ name: 'Agent Working Manager', short_name: 'AWM' }),
    );
    mkdirSync(path.join(dir, 'icons'));
    writeFileSync(path.join(dir, 'icons', 'icon-192.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const staticApp = (hostname?: string) =>
    createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: dir,
      ...(hostname ? { hostname } : {}),
    });
  const get = (a: Hono, url: string, host = 'localhost:4000') => a.request(url, { headers: { host } });

  it('serves /manifest.webmanifest as a manifest, not the SPA index.html', async () => {
    const res = await get(staticApp(), '/manifest.webmanifest');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/manifest\+json/);
    expect(await res.json()).toMatchObject({ short_name: 'AWM' });
    const icon = await get(staticApp(), '/icons/icon-192.png');
    expect(icon.headers.get('content-type')).toBe('image/png');
  });

  it('still falls back to index.html for client routes', async () => {
    const res = await get(staticApp(), '/projects/abc');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await res.text()).toContain('<title>AWM</title>');
  });

  it('rejects a LAN Host by default and with --host 0.0.0.0 (documented; use --host <LAN-IP>)', async () => {
    expect((await get(staticApp(), '/', '192.168.1.5:4000')).status).toBe(403);
    expect((await get(staticApp('0.0.0.0'), '/', '192.168.1.5:4000')).status).toBe(403);
  });

  it('allows the LAN Host when bound to that address', async () => {
    const lan = staticApp('192.168.1.5');
    expect((await get(lan, '/', '192.168.1.5:4000')).status).toBe(200);
    expect((await get(lan, '/manifest.webmanifest', '192.168.1.5:4000')).status).toBe(200);
    expect((await get(lan, '/', '192.168.1.6:4000')).status).toBe(403);
    expect((await get(lan, '/', 'localhost:4000')).status).toBe(200);
  });
});

describe('GET /api/projects/:id/metrics', () => {
  it('returns 200 with the ProjectMetrics shape', async () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    services.tasks.claim(t.id, agent.id);
    services.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    const res = await app.request(`/api/projects/${project.id}/metrics?includeSubtasks=true`);
    expect(res.status).toBe(200);
    const body = ProjectMetricsSchema.parse(await res.json());
    expect(body.totals.tasksCompleted).toBe(1);
    expect(body.tasks[0]!.subtasks?.map((s) => s.title)).toEqual(['s']);
    expect(body.agents.map((a) => a.name)).toContain('alice');
    expect(body.throughput.weeks).toBe(8);
    expect(body.throughput.buckets).toHaveLength(8);
    expect(body.byAgent).toEqual([{ agentId: agent.id, name: 'alice', open: 0, done: 1 }]);
    const four = ProjectMetricsSchema.parse(
      await (await app.request(`/api/projects/${project.id}/metrics?weeks=4`)).json(),
    );
    expect(four.throughput.buckets).toHaveLength(4);

    const plain = ProjectMetricsSchema.parse(await (await app.request(`/api/projects/${project.id}/metrics`)).json());
    expect(plain.tasks[0]).not.toHaveProperty('subtasks');
  });

  it('404 for an unknown project, 400 for a bad window', async () => {
    expect((await app.request('/api/projects/nope/metrics')).status).toBe(404);
    const p = await createProject();
    const bad = (q: string) => app.request(`/api/projects/${p.id}/metrics?${q}`);
    expect((await bad('from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(400);
    expect((await bad('from=2024-01-01T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(400);
    expect((await bad('from=yesterday')).status).toBe(400);
    expect((await bad('includeSubtasks=maybe')).status).toBe(400);
    expect((await bad('weeks=0')).status).toBe(400);
    expect((await bad('weeks=27')).status).toBe(400);
    expect((await bad('weeks=2.5')).status).toBe(400);
    expect((await bad('from=&to=')).status).toBe(200);
  });
});

describe('GET /api/projects/:id/export', () => {
  const seed = () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 'Ship it', subtasks: ['a', 'b'] });
    const sub = services.tasks.get(t.id)!.subtasks[0]!;
    services.subtasks.update(sub.id, { status: 'done' });
    services.tasks.update(
      t.id,
      { status: 'done', summary: { changed: 'Shipped.', files: [], remaining: '' } },
      { agentId: agent.id },
    );
    services.tasks.create({ projectId: project.id, title: 'Open' });
    return project;
  };

  it('returns the json changelog by default, no-store', async () => {
    const project = seed();
    const res = await app.request(`/api/projects/${project.id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = ProjectChangelogSchema.parse(await res.json());
    expect(body.project).toEqual({ id: project.id, name: 'demo' });
    expect(body.entries.map((e) => [e.title, e.completedBy, e.summary, e.openSubtasks])).toEqual([
      ['Ship it', 'alice', 'Shipped.', 1],
    ]);
    expect(body.entries[0]).not.toHaveProperty('subtasks');
  });

  it('format=md returns text/markdown', async () => {
    const project = seed();
    const res = await app.request(`/api/projects/${project.id}/export?format=md&includeSubtasks=true`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const md = await res.text();
    expect(md).toContain('# Changelog: demo');
    expect(md).toContain('- **Ship it** (alice)\n  Shipped.\n  _(1 subtask not done)_\n  - [x] a\n');
  });

  it('includeSubtasks=false parses as false; empty values are absent', async () => {
    const project = seed();
    const body = ProjectChangelogSchema.parse(
      await (await app.request(`/api/projects/${project.id}/export?includeSubtasks=false&since=&format=`)).json(),
    );
    expect(body.entries[0]).not.toHaveProperty('subtasks');
  });

  it('404 (JSON error) for an unknown project, also for format=md', async () => {
    const res = await app.request('/api/projects/nope/export?format=md');
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error');
  });

  it('400 for a bad format, a bad date and since after until', async () => {
    const p = await createProject();
    const bad = (q: string) => app.request(`/api/projects/${p.id}/export?${q}`);
    expect((await bad('format=html')).status).toBe(400);
    expect((await bad('since=yesterday')).status).toBe(400);
    expect((await bad('until=2026-02-30')).status).toBe(400);
    expect((await bad('since=2026-03-02&until=2026-03-01')).status).toBe(400);
    expect((await bad('includeArchived=maybe')).status).toBe(400);
    expect((await bad('since=2026-03-01&until=2026-03-01')).status).toBe(200);
  });
});

describe('board review over REST', () => {
  it('GET /review: json, md, overrides, no-store; 400 bad query, 404 unknown project', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'Thin todo' });
    const res = await app.request(`/api/projects/${p.id}/review`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const r = ReviewReportSchema.parse(await res.json());
    expect(r.counts.thin_todo).toBe(1);
    const over = ReviewReportSchema.parse(
      await (await app.request(`/api/projects/${p.id}/review?staleDays=7&duplicateThreshold=0.9`)).json(),
    );
    expect(over.settings).toMatchObject({ staleDays: 7, duplicateThreshold: 0.9, minSteps: 2 });
    const md = await app.request(`/api/projects/${p.id}/review?format=md`);
    expect(md.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await md.text()).toContain('## Thin todo (1)');
    for (const bad of ['staleDays=0', 'minSteps=11', 'duplicateThreshold=0.4', 'format=xml', 'questionDays=abc']) {
      expect((await app.request(`/api/projects/${p.id}/review?${bad}`)).status, bad).toBe(400);
    }
    expect((await app.request('/api/projects/nope/review')).status).toBe(404);
  });

  it('review-settings: defaults, PUT 200 (400 bad body), GET, DELETE 204; POST /review/run', async () => {
    const p = await createProject();
    expect(
      ReviewSettingsSchema.parse(await (await app.request(`/api/projects/${p.id}/review-settings`)).json()),
    ).toMatchObject({ enabled: false, createdAt: null });
    const put = await app.request(
      `/api/projects/${p.id}/review-settings`,
      json('PUT', { enabled: true, cron: '0 9 * * 1', staleDays: 5 }),
    );
    expect(put.status).toBe(200);
    expect(ReviewSettingsSchema.parse(await put.json())).toMatchObject({
      enabled: true,
      cron: '0 9 * * 1',
      staleDays: 5,
      nextRunAt: expect.any(String),
    });
    expect(
      (await app.request(`/api/projects/${p.id}/review-settings`, json('PUT', { enabled: true, cron: '61 * * * *' })))
        .status,
    ).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/review-settings`, json('PUT', { staleDays: 5 }))).status).toBe(
      400,
    );
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/review-settings`,
          json('PUT', { enabled: false, duplicateThreshold: 2 }),
        )
      ).status,
    ).toBe(400);
    services.tasks.create({ projectId: p.id, title: 'Thin todo' });
    const run = await app.request(`/api/projects/${p.id}/review/run`, json('POST'));
    expect(run.status).toBe(200);
    const body = RunReviewResultSchema.parse(await run.json());
    expect(body.report.total).toBe(1);
    expect(body.messageId).toEqual(expect.any(String));
    expect(
      ((await (await app.request(`/api/projects/${p.id}/review-settings`)).json()) as { lastResult: { total: number } })
        .lastResult.total,
    ).toBe(1);
    expect((await app.request(`/api/projects/${p.id}/review-settings`, { method: 'DELETE' })).status).toBe(204);
    expect(await (await app.request(`/api/projects/${p.id}/review-settings`)).json()).toMatchObject({
      createdAt: null,
      lastResult: null,
    });
    expect((await app.request('/api/projects/nope/review-settings')).status).toBe(404);
    expect((await app.request('/api/projects/nope/review/run', json('POST'))).status).toBe(404);
  });
});

describe('project digest over REST', () => {
  const hookBody = {
    name: 'chat',
    url: 'https://hooks.example.com/services/T0/B0/abcdefgh',
    events: ['task.status_changed'],
    format: 'slack',
  };
  const seedDigest = async () => {
    const p = await createProject();
    const hook = (await (await app.request(`/api/projects/${p.id}/webhooks`, json('POST', hookBody))).json()) as {
      id: string;
    };
    services.tasks.create({ projectId: p.id, title: 'Open task' });
    return { p, hook };
  };

  it('GET /changes: windows, no-store; 400 bad / future / too old since, 404 unknown project', async () => {
    const { p } = await seedDigest();
    const res = await app.request(`/api/projects/${p.id}/changes`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { projectId: string; done: { current: number; previous: number | null } };
    expect(body.projectId).toBe(p.id);
    expect(body.done.previous).toBe(0);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    expect((await app.request(`/api/projects/${p.id}/changes?since=${encodeURIComponent(since)}`)).status).toBe(200);
    for (const bad of [
      'since=yesterday',
      'since=2000-01-01T00:00:00Z',
      `since=${encodeURIComponent(new Date(Date.now() + 86_400_000).toISOString())}`,
    ])
      expect((await app.request(`/api/projects/${p.id}/changes?${bad}`)).status, bad).toBe(400);
    expect((await app.request('/api/projects/nope/changes')).status).toBe(404);
  });

  it('GET /digest: json by default, md with format=md, no-store; 400 bad query, 404 unknown project', async () => {
    const { p } = await seedDigest();
    const res = await app.request(`/api/projects/${p.id}/digest`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const d = ProjectDigestSchema.parse(await res.json());
    expect(d.project).toEqual({ id: p.id, name: 'demo' });
    expect(d.opened.items.map((t) => t.title)).toEqual(['Open task']);

    const md = await app.request(`/api/projects/${p.id}/digest?format=md&since=2000-01-01`);
    expect(md.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await md.text()).toContain('## Opened (1)');
    expect((await app.request(`/api/projects/${p.id}/digest?since=2026-02-02&until=2026-01-01`)).status).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/digest?format=xml`)).status).toBe(400);
    // Unparsable bounds are rejected by the zod schema before build() runs (never a 500 from toISOString).
    for (const bad of [
      'until=2026-13-45T99:99:99Z',
      'until=2026-02-30T00:00:00Z',
      'until=garbage',
      'since=2026-02-30T00:00:00Z',
      'until=2026-02-30',
    ]) {
      expect((await app.request(`/api/projects/${p.id}/digest?${bad}`)).status, bad).toBe(400);
    }
    expect((await app.request('/api/projects/nope/digest')).status).toBe(404);
  });

  it('digest-settings: null, PUT 200 (400 bad cron / foreign webhook, 404 unknown webhook), GET, DELETE 204', async () => {
    const { p, hook } = await seedDigest();
    expect(await (await app.request(`/api/projects/${p.id}/digest-settings`)).json()).toBeNull();
    const put = await app.request(
      `/api/projects/${p.id}/digest-settings`,
      json('PUT', { cron: '0 9 * * 1', timezone: 'Europe/Warsaw', webhookId: hook.id }),
    );
    expect(put.status).toBe(200);
    expect(ProjectDigestSettingsSchema.parse(await put.json())).toMatchObject({
      cron: '0 9 * * 1',
      timezone: 'Europe/Warsaw',
      webhookId: hook.id,
      webhookName: 'chat',
    });
    expect(await (await app.request(`/api/projects/${p.id}/digest-settings`)).json()).toMatchObject({
      webhookId: hook.id,
    });
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/digest-settings`,
          json('PUT', { cron: '61 * * * *', webhookId: hook.id }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await app.request(`/api/projects/${p.id}/digest-settings`, json('PUT', { cron: '@daily', webhookId: 'nope' })))
        .status,
    ).toBe(404);
    const other = await createProject('other');
    const foreign = (await (
      await app.request(`/api/projects/${other.id}/webhooks`, json('POST', hookBody))
    ).json()) as { id: string };
    expect(
      (
        await app.request(
          `/api/projects/${p.id}/digest-settings`,
          json('PUT', { cron: '@daily', webhookId: foreign.id }),
        )
      ).status,
    ).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/digest-settings`, { method: 'DELETE' })).status).toBe(204);
    expect(await (await app.request(`/api/projects/${p.id}/digest-settings`)).json()).toBeNull();
    expect((await app.request('/api/projects/nope/digest-settings')).status).toBe(404);
  });

  it('POST /digest/send: 202 with a pending project.digest delivery; 409 without a webhook', async () => {
    const { p, hook } = await seedDigest();
    expect((await app.request(`/api/projects/${p.id}/digest/send`, json('POST', {}))).status).toBe(409);
    const res = await app.request(`/api/projects/${p.id}/digest/send`, json('POST', { webhookId: hook.id }));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ webhookId: hook.id, event: 'project.digest', status: 'pending' });
    const list = (await (await app.request(`/api/webhooks/${hook.id}/deliveries`)).json()) as Array<{ event: string }>;
    expect(list.map((d) => d.event)).toEqual(['project.digest']);
  });
});

describe('GET /api/projects/:id/timeline', () => {
  it('returns 200 with the Timeline shape; gapMin overrides the default gap', async () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 'T' });
    services.tasks.claim(t.id, agent.id);
    services.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    const res = await app.request(`/api/projects/${project.id}/timeline`);
    expect(res.status).toBe(200);
    const body = TimelineSchema.parse(await res.json());
    expect(body.gapMs).toBe(SESSION_GAP_MS);
    expect(Date.parse(body.to) - Date.parse(body.from)).toBe(24 * 60 * 60 * 1000);
    const lane = body.lanes.find((l) => l.agentId === agent.id)!;
    expect(lane).toMatchObject({ name: 'alice', live: true });
    expect(lane.sessions).toHaveLength(1);
    expect(lane.sessions[0]).toMatchObject({ open: true, taskIds: [t.id] });
    expect(lane.markers).toEqual([expect.objectContaining({ kind: 'done', taskId: t.id })]);
    expect(lane.sessions[0]!.segments).toEqual([expect.objectContaining({ taskId: t.id })]);
    expect(lane.sessions[0]!.effort).toBeNull();
    expect(lane).toMatchObject({ waiting: [], waitingOnHuman: false });
    // The UI lane (task created from REST without an agent) comes last.
    expect(body.lanes.at(-1)!.agentId).toBeNull();

    const gap = TimelineSchema.parse(await (await app.request(`/api/projects/${project.id}/timeline?gapMin=5`)).json());
    expect(gap.gapMs).toBe(5 * 60_000);
  });

  it('404 for an unknown project, 400 for a bad window or gapMin', async () => {
    expect((await app.request('/api/projects/nope/timeline')).status).toBe(404);
    const p = await createProject();
    const bad = (q: string) => app.request(`/api/projects/${p.id}/timeline?${q}`);
    expect((await bad('from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z')).status).toBe(400);
    expect((await bad('from=2026-01-01T00:00:00Z&to=2026-02-02T00:00:00Z')).status).toBe(400);
    expect((await bad('from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z')).status).toBe(200);
    expect((await bad('from=yesterday')).status).toBe(400);
    expect((await bad('gapMin=0')).status).toBe(400);
    expect((await bad('gapMin=121')).status).toBe(400);
    expect((await bad('gapMin=2.5')).status).toBe(400);
    expect((await bad('from=&to=&gapMin=')).status).toBe(200);
  });
});

describe('Host allowlist for a wildcard bind', () => {
  const ifaces = {
    lo: [
      {
        address: '127.0.0.1',
        family: 'IPv4',
        internal: true,
        netmask: '255.0.0.0',
        mac: '00:00:00:00:00:00',
        cidr: null,
      },
    ],
    eth0: [
      {
        address: '192.168.1.20',
        family: 'IPv4',
        internal: false,
        netmask: '255.255.255.0',
        mac: 'aa:bb:cc:dd:ee:ff',
        cidr: null,
      },
      {
        address: 'fe80::1',
        family: 'IPv6',
        internal: false,
        netmask: 'ffff::',
        mac: 'aa:bb:cc:dd:ee:ff',
        cidr: null,
        scopeid: 2,
      },
      {
        address: 'fd00::20',
        family: 'IPv6',
        internal: false,
        netmask: 'ffff::',
        mac: 'aa:bb:cc:dd:ee:ff',
        cidr: null,
        scopeid: 0,
      },
    ],
  } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;

  it('wildcard bind allows interface IP Host header', async () => {
    const wild = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      hostname: '0.0.0.0',
      staticDir: '/nonexistent-awm-static-dir',
      networkInterfaces: () => ifaces,
    });
    const status = async (host: string) => (await wild.request('/api/meta', { headers: { host } })).status;
    expect(await status('192.168.1.20:4000')).toBe(200);
    expect(await status('[fd00::20]:4000')).toBe(200);
    expect(await status('localhost:4000')).toBe(200);
    expect(await status('127.0.0.1:4000')).toBe(200);
    expect(await status('[fe80::1]:4000')).toBe(403); // link-local skipped
    expect(await status('192.168.1.99:4000')).toBe(403);
    expect(await status('evil.example:4000')).toBe(403);
  });

  it('a loopback or specific bind adds no interface addresses', async () => {
    const local = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      hostname: '127.0.0.1',
      staticDir: '/nonexistent-awm-static-dir',
      networkInterfaces: () => ifaces,
    });
    expect((await local.request('/api/meta', { headers: { host: '192.168.1.20:4000' } })).status).toBe(403);
  });

  it('allowedHosts (AWM_ALLOWED_HOSTS, a TLS reverse proxy) adds names to the Host and Origin allowlist', async () => {
    const proxied = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      hostname: '127.0.0.1',
      allowedHosts: allowedHostsFromEnv(' Board.Example.com, bad/name ,'),
      staticDir: '/nonexistent-awm-static-dir',
    });
    expect((await proxied.request('/api/meta', { headers: { host: 'board.example.com' } })).status).toBe(200);
    expect((await proxied.request('/api/meta', { headers: { host: 'other.example.com' } })).status).toBe(403);
    const write = (origin: string) =>
      proxied.request('/api/projects', {
        method: 'POST',
        headers: { host: 'board.example.com', origin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: `p-${origin.length}` }),
      });
    expect((await write('https://board.example.com')).status).toBe(201);
    expect((await write('https://evil.example')).status).toBe(403);
  });
});

describe('priority and WIP limit over REST', () => {
  type Item = { id: string; title: string; priority: string };

  it('task create / bulk / PATCH take priority; ?priority= filters; p9 is a 400', async () => {
    const p = await createProject();
    const created = async (body: unknown) => {
      const res = await app.request('/api/tasks', json('POST', body));
      expect(res.status).toBe(201);
      return (await res.json()) as Item;
    };
    const a = await created({ projectId: p.id, title: 'A' });
    const b = await created({ projectId: p.id, title: 'B', priority: 'p0' });
    expect([a.priority, b.priority]).toEqual(['p2', 'p0']);
    expect(
      (await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'X', priority: 'p9' }))).status,
    ).toBe(400);

    const bulk = await app.request(
      `/api/projects/${p.id}/tasks/bulk`,
      json('POST', { tasks: [{ title: 'C', priority: 'p3' }] }),
    );
    expect(bulk.status).toBe(201);
    const patched = await app.request(`/api/tasks/${a.id}`, json('PATCH', { priority: 'p1' }));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as Item).priority).toBe('p1');
    expect((await app.request(`/api/tasks/${a.id}`, json('PATCH', { priority: 'p9' }))).status).toBe(400);

    const titles = async (query: string) => {
      const res = await app.request(`/api/projects/${p.id}/tasks${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as Item[]).map((t) => `${t.title}:${t.priority}`);
    };
    expect(await titles('')).toEqual(['A:p1', 'B:p0', 'C:p3']);
    expect(await titles('?priority=p0,p1')).toEqual(['A:p1', 'B:p0']);
    expect(await titles('?priority=p3&status=todo')).toEqual(['C:p3']);
    expect(await titles('?priority=')).toEqual(['A:p1', 'B:p0', 'C:p3']);
    expect((await app.request(`/api/projects/${p.id}/tasks?priority=p0,p9`)).status).toBe(400);
  });

  it('GET /tasks/page?sort=priority orders by priority, then board order; bad sort / wrong-kind cursor is a 400', async () => {
    const p = await createProject();
    services.tasks.create({ projectId: p.id, title: 'a', priority: 'p2' });
    services.tasks.create({ projectId: p.id, title: 'b', priority: 'p0' });
    services.tasks.create({ projectId: p.id, title: 'c', priority: 'p1' });
    const page = async (query: string) => {
      const res = await app.request(`/api/projects/${p.id}/tasks/page${query}`);
      expect(res.status).toBe(200);
      return (await res.json()) as { items: Item[]; nextCursor: string | null; total: number };
    };
    const first = await page('?sort=priority&limit=2');
    expect(first.items.map((t) => t.title)).toEqual(['b', 'c']);
    const second = await page(`?sort=priority&limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((t) => t.title)).toEqual(['a']);
    expect((await page('?limit=3')).items.map((t) => t.title)).toEqual(['a', 'b', 'c']);
    expect((await page('?sort=priority&priority=p1,p2')).items.map((t) => t.title)).toEqual(['c', 'a']);
    expect((await app.request(`/api/projects/${p.id}/tasks/page?sort=title`)).status).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/tasks/page?cursor=${first.nextCursor}`)).status).toBe(400);
  });

  it('PATCH /api/projects/:id takes wipLimit (0..100)', async () => {
    const p = await createProject();
    const patch = (body: unknown) => app.request(`/api/projects/${p.id}`, json('PATCH', body));
    const res = await patch({ wipLimit: 2 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { wipLimit: number }).wipLimit).toBe(2);
    expect((await patch({ wipLimit: -1 })).status).toBe(400);
    expect((await patch({ wipLimit: 101 })).status).toBe(400);
    expect((await patch({ wipLimit: 1.5 })).status).toBe(400);
    expect(services.projects.mustGet(p.id).wipLimit).toBe(2);
  });

  it('claim returns wipWarning once the agent holds more in_progress tasks than wipLimit (never blocks)', async () => {
    const { agent, project } = services.agents.register({ name: 'cli-agent', project: 'demo' });
    services.projects.update(project.id, { wipLimit: 1 });
    const t1 = services.tasks.create({ projectId: project.id, title: 'One' });
    const t2 = services.tasks.create({ projectId: project.id, title: 'Two' });
    const claim = async (id: string) => {
      const res = await app.request(`/api/tasks/${id}/claim`, {
        method: 'POST',
        headers: { 'x-awm-agent-id': agent.id },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { status: string; assignedAgentId: string; wipWarning?: string };
    };
    const first = await claim(t1.id);
    expect(first).toMatchObject({ status: 'in_progress', assignedAgentId: agent.id });
    expect(first).not.toHaveProperty('wipWarning');
    const second = await claim(t2.id);
    expect(second).toMatchObject({ status: 'in_progress', assignedAgentId: agent.id });
    expect(second.wipWarning).toBe(
      `WIP limit exceeded: you now have 2 tasks in progress (limit 1): #${t1.id} 'One', #${t2.id} 'Two'. ` +
        'Finish or release_task one before taking more.',
    );
  });
});

describe('app types over REST', () => {
  type Row = { id: string; name: string; color: string; taskCount?: number; milestoneCount?: number };

  it('CRUD (201, 409 duplicate, 400 bad colour / reserved name, PATCH, DELETE 204, 404) and task / milestone fields', async () => {
    const p = await createProject();
    const created = await app.request(`/api/projects/${p.id}/app-types`, json('POST', { name: 'UI' }));
    expect(created.status).toBe(201);
    const ui = (await created.json()) as Row;
    expect(ui).toMatchObject({ projectId: p.id, name: 'UI', color: 'gray' });
    expect((await app.request(`/api/projects/${p.id}/app-types`, json('POST', { name: 'ui' }))).status).toBe(409);
    expect((await app.request(`/api/projects/${p.id}/app-types`, json('POST', { name: 'none' }))).status).toBe(400);
    expect(
      (await app.request(`/api/projects/${p.id}/app-types`, json('POST', { name: 'x', color: 'mauve' }))).status,
    ).toBe(400);
    const ms = await app.request(`/api/projects/${p.id}/milestones`, json('POST', { name: 'M', appTypeId: ui.id }));
    expect(((await ms.json()) as { appTypeId: string }).appTypeId).toBe(ui.id);
    const task = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'T', milestone: 'M' }))
    ).json()) as { id: string; appType: unknown };
    expect(task.appType).toEqual({ id: ui.id, name: 'UI', color: 'gray', inheritedFrom: 'milestone' });
    const own = await app.request(`/api/tasks/${task.id}`, json('PATCH', { appType: 'UI' }));
    expect(((await own.json()) as { appType: { inheritedFrom: null } }).appType.inheritedFrom).toBeNull();
    const filtered = (await (await app.request(`/api/projects/${p.id}/tasks?appType=${ui.id}`)).json()) as Row[];
    expect(filtered.map((t) => t.id)).toEqual([task.id]);
    expect((await app.request(`/api/projects/${p.id}/tasks?appType=none,${ui.id}`)).status).toBe(400);
    const listed = (await (await app.request(`/api/projects/${p.id}/app-types`)).json()) as Row[];
    expect(listed.map((t) => [t.name, t.taskCount, t.milestoneCount])).toEqual([['UI', 1, 1]]);
    const patched = await app.request(`/api/app-types/${ui.id}`, json('PATCH', { name: 'Web', color: 'red' }));
    expect(await patched.json()).toMatchObject({ name: 'Web', color: 'red' });
    expect((await app.request(`/api/app-types/${ui.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/app-types/${ui.id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('labels over REST', () => {
  type LabelRow = { id: string; name: string; color: string; taskCount?: number };
  type Item = { id: string; title: string; labels: LabelRow[] };

  it('labels CRUD: 201 with default colour, 409 duplicate, 400 bad colour, PATCH rename/recolour, DELETE 204, 404 unknown', async () => {
    const p = await createProject();
    expect(await (await app.request(`/api/projects/${p.id}/labels`)).json()).toEqual([]);
    const created = await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: 'bug' }));
    expect(created.status).toBe(201);
    const bug = (await created.json()) as LabelRow;
    expect(bug).toMatchObject({ projectId: p.id, name: 'bug', color: 'gray' });
    const ui = (await (
      await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: 'UI', color: 'teal' }))
    ).json()) as LabelRow;
    expect(ui.color).toBe('teal');
    expect((await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: 'BUG' }))).status).toBe(409);
    expect(
      (await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: 'x', color: 'mauve' }))).status,
    ).toBe(400);
    expect((await app.request(`/api/projects/${p.id}/labels`, json('POST', { name: ' ' }))).status).toBe(400);
    expect((await app.request('/api/projects/nope/labels', json('POST', { name: 'x' }))).status).toBe(404);
    expect((await app.request('/api/projects/nope/labels')).status).toBe(404);

    services.tasks.create({ projectId: p.id, title: 'T', labelIds: [bug.id] });
    const listed = (await (await app.request(`/api/projects/${p.id}/labels`)).json()) as LabelRow[];
    expect(listed.map((l) => [l.name, l.taskCount])).toEqual([
      ['bug', 1],
      ['UI', 0],
    ]);
    const patched = await app.request(`/api/labels/${bug.id}`, json('PATCH', { name: 'Defect', color: 'red' }));
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ name: 'Defect', color: 'red' });
    expect((await app.request(`/api/labels/${bug.id}`, json('PATCH', { name: 'ui' }))).status).toBe(409);
    expect((await app.request(`/api/labels/${bug.id}`, json('PATCH', { color: 'mauve' }))).status).toBe(400);
    expect((await app.request('/api/labels/nope', json('PATCH', { name: 'y' }))).status).toBe(404);
    expect((await app.request(`/api/labels/${bug.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/labels/${bug.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('task create / bulk / PATCH take labels or labelIds; ?label= filters (none, any of); none mixed with ids is a 400', async () => {
    const p = await createProject();
    const other = await createProject('other-labels');
    const bug = services.labels.create(p.id, { name: 'bug' });
    const ui = services.labels.create(p.id, { name: 'ui' });
    const foreign = services.labels.create(other.id, { name: 'foreign' });
    const a = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'A', labels: ['BUG'] }))
    ).json()) as Item;
    expect(a.labels).toEqual([{ id: bug.id, name: 'bug', color: bug.color }]);
    const b = (await (
      await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'B', labelIds: [ui.id] }))
    ).json()) as Item;
    expect(b.labels.map((l) => l.name)).toEqual(['ui']);
    const bulk = await app.request(
      `/api/projects/${p.id}/tasks/bulk`,
      json('POST', { tasks: [{ title: 'C' }, { title: 'D', labels: ['ui', 'bug'] }] }),
    );
    expect(bulk.status).toBe(201);
    const unknown = await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'X', labels: ['nope'] }));
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toBe('Label not found: nope (available: bug, ui)');
    expect(
      (await app.request('/api/tasks', json('POST', { projectId: p.id, title: 'X', labelIds: [foreign.id] }))).status,
    ).toBe(409);

    const patched = await app.request(`/api/tasks/${a.id}`, json('PATCH', { labelIds: [ui.id, bug.id] }));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as Item).labels.map((l) => l.name)).toEqual(['bug', 'ui']);
    expect(
      ((await (await app.request(`/api/tasks/${b.id}`, json('PATCH', { labelIds: [] }))).json()) as Item).labels,
    ).toEqual([]);
    expect((await app.request(`/api/tasks/${b.id}`, json('PATCH', { labelIds: ['nope'] }))).status).toBe(404);

    const titles = async (query: string) => {
      const res = await app.request(`/api/projects/${p.id}/tasks${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as Item[]).map((t) => t.title);
    };
    expect(await titles(`?label=${bug.id}`)).toEqual(['A', 'D']);
    expect(await titles(`?label=${bug.id},${ui.id}`)).toEqual(['A', 'D']);
    expect(await titles('?label=none')).toEqual(['B', 'C']);
    expect(await titles('?label=')).toEqual(['A', 'B', 'C', 'D']);
    expect(await titles(`?label=${ui.id}&status=todo`)).toEqual(['A', 'D']);
    expect((await app.request(`/api/projects/${p.id}/tasks?label=none,${bug.id}`)).status).toBe(400);
    const page = await app.request(`/api/projects/${p.id}/tasks/page?label=none`);
    expect(page.status).toBe(200);
    expect(((await page.json()) as { items: Item[]; total: number }).total).toBe(2);
    expect((await app.request(`/api/projects/${p.id}/tasks/page?label=${bug.id},none`)).status).toBe(400);
  });
});

describe('saved views over REST', () => {
  type ViewRow = {
    id: string;
    projectId: string;
    name: string;
    tab: string;
    query: Record<string, string>;
    isDefault: boolean;
  };
  const base = (pid: string) => `/api/projects/${pid}/views`;

  it('CRUD: 201, list by name, PATCH (default switch), DELETE 204, 409 duplicate, 400 unknown query key / bad tab / blank name, 404 unknown project', async () => {
    const p = await createProject();
    expect(await (await app.request(base(p.id))).json()).toEqual([]);
    const res = await app.request(
      base(p.id),
      json('POST', { name: 'Urgent', tab: 'list', query: { priority: 'p0', sort: 'priority' } }),
    );
    expect(res.status).toBe(201);
    const urgent = (await res.json()) as ViewRow;
    expect(urgent).toMatchObject({
      projectId: p.id,
      name: 'Urgent',
      tab: 'list',
      query: { priority: 'p0', sort: 'priority' },
      isDefault: false,
    });
    const mine = (await (
      await app.request(
        base(p.id),
        json('POST', { name: 'Mine', tab: 'board', query: { agent: 'me' }, isDefault: true }),
      )
    ).json()) as ViewRow;
    expect(mine.isDefault).toBe(true);
    expect(((await (await app.request(base(p.id))).json()) as ViewRow[]).map((v) => v.name)).toEqual([
      'Mine',
      'Urgent',
    ]);

    expect((await app.request(base(p.id), json('POST', { name: 'URGENT', tab: 'board', query: {} }))).status).toBe(409);
    expect(
      (await app.request(base(p.id), json('POST', { name: 'x', tab: 'board', query: { trash: '1' } }))).status,
    ).toBe(400);
    expect((await app.request(base(p.id), json('POST', { name: 'x', tab: 'graph', query: {} }))).status).toBe(400);
    expect((await app.request(base(p.id), json('POST', { name: ' ', tab: 'board', query: {} }))).status).toBe(400);
    expect(
      (await app.request('/api/projects/nope/views', json('POST', { name: 'x', tab: 'board', query: {} }))).status,
    ).toBe(404);
    expect((await app.request('/api/projects/nope/views')).status).toBe(404);

    const patched = await app.request(
      `${base(p.id)}/${urgent.id}`,
      json('PATCH', { name: 'P0', isDefault: true, query: { priority: 'p0' } }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ name: 'P0', isDefault: true, query: { priority: 'p0' } });
    const listed = (await (await app.request(base(p.id))).json()) as ViewRow[];
    expect(listed.map((v) => [v.name, v.isDefault])).toEqual([
      ['Mine', false],
      ['P0', true],
    ]);
    expect((await app.request(`${base(p.id)}/${urgent.id}`, json('PATCH', { query: { nope: '1' } }))).status).toBe(400);
    expect((await app.request(`${base(p.id)}/${urgent.id}`, json('PATCH', { name: 'mine' }))).status).toBe(409);

    expect((await app.request(`${base(p.id)}/${mine.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`${base(p.id)}/${mine.id}`, { method: 'DELETE' })).status).toBe(404);
    expect(((await (await app.request(base(p.id))).json()) as ViewRow[]).map((v) => v.name)).toEqual(['P0']);
  });

  it('stores the board swimlane `group` key; an unknown key is still rejected', async () => {
    const p = await createProject();
    const res = await app.request(
      base(p.id),
      json('POST', { name: 'Lanes', tab: 'board', query: { group: 'priority' } }),
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ tab: 'board', query: { group: 'priority' } });
    expect(
      (await app.request(base(p.id), json('POST', { name: 'Bad', tab: 'board', query: { swimlane: 'x' } }))).status,
    ).toBe(400);
  });

  it('PATCH / DELETE of a view under another project is 404', async () => {
    const p = await createProject('one');
    const q = await createProject('two');
    const v = (await (
      await app.request(base(p.id), json('POST', { name: 'a', tab: 'board', query: {} }))
    ).json()) as ViewRow;
    expect((await app.request(`${base(q.id)}/${v.id}`, json('PATCH', { name: 'b' }))).status).toBe(404);
    expect((await app.request(`${base(q.id)}/${v.id}`, { method: 'DELETE' })).status).toBe(404);
    expect(((await (await app.request(base(p.id))).json()) as ViewRow[]).map((x) => x.name)).toEqual(['a']);
  });
});

describe('parent / epic filters over REST', () => {
  it('filters /tasks and /tasks/page by parent (id, none) and epic', async () => {
    const { sqlite, db } = openDb(':memory:');
    const bus = new EventBus();
    const services = createServices(db, bus);
    const app = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
    });
    const get = (path: string) => app.request(path, { headers: { host: 'localhost:4000' } });
    const p = services.projects.create({ name: 'demo' });
    const epic = services.tasks.create({ projectId: p.id, title: 'Epic' });
    services.tasks.create({ projectId: p.id, title: 'Kid1', parentId: epic.id });
    const kid2 = services.tasks.create({ projectId: p.id, title: 'Kid2', parentId: epic.id });
    services.tasks.create({ projectId: p.id, title: 'Solo' });
    const titles = async (path: string) =>
      ((await (await get(path)).json()) as Array<{ title: string }>).map((t) => t.title);
    const pageTitles = async (q: string) =>
      (
        (await (await get(`/api/projects/${p.id}/tasks/page?${q}`)).json()) as { items: Array<{ title: string }> }
      ).items.map((t) => t.title);

    expect(await titles(`/api/projects/${p.id}/tasks?parent=${epic.id}`)).toEqual(['Kid1', 'Kid2']);
    expect(await titles(`/api/projects/${p.id}/tasks?parent=nope`)).toEqual([]);
    expect(await titles(`/api/projects/${p.id}/tasks?parent=none`)).toEqual(['Epic', 'Solo']);
    expect(await titles(`/api/projects/${p.id}/tasks?epic=true`)).toEqual(['Epic']);
    expect(await titles(`/api/projects/${p.id}/tasks?epic=false`)).toHaveLength(4);
    expect(await pageTitles(`parent=${epic.id}`)).toEqual(['Kid1', 'Kid2']);
    expect(await pageTitles('epic=true')).toEqual(['Epic']);

    // A child restored alone while its parent is trashed counts as top-level; an epic needs live children.
    services.tasks.delete(epic.id);
    services.tasks.restore(kid2.id);
    expect(await titles(`/api/projects/${p.id}/tasks?parent=none`)).toEqual(['Kid2', 'Solo']);
    expect(await titles(`/api/projects/${p.id}/tasks?epic=true`)).toEqual([]);
    sqlite.close();
  });
});
