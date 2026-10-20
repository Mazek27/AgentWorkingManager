import type { CompleteSprintResult, Sprint, SprintWithStats } from '@awm/shared';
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

const req = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: 'localhost:4000', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('REST sprints', () => {
  it('POST /projects/:id/sprints creates (201) with defaults; 400 bad dates / reserved name; 404 project; 409 duplicate name', async () => {
    const p = services.projects.create({ name: 'demo' });
    const res = await req(`/api/projects/${p.id}/sprints`, 'POST', { name: 'Sprint 1', goal: 'ship' });
    expect(res.status).toBe(201);
    const s = (await res.json()) as Sprint;
    expect(s).toMatchObject({ name: 'Sprint 1', goal: 'ship', state: 'planned', projectId: p.id });
    expect(s.endDate >= s.startDate).toBe(true);
    expect((await req(`/api/projects/${p.id}/sprints`, 'POST', { name: 'sprint 1' })).status).toBe(409);
    expect(
      (
        await req(`/api/projects/${p.id}/sprints`, 'POST', {
          name: 'S',
          startDate: '2026-02-02',
          endDate: '2026-02-01',
        })
      ).status,
    ).toBe(400);
    expect((await req(`/api/projects/${p.id}/sprints`, 'POST', { name: 'backlog' })).status).toBe(400);
    expect((await req(`/api/projects/${p.id}/sprints`, 'POST', {})).status).toBe(400);
    expect((await req('/api/projects/nope/sprints', 'POST', { name: 'X' })).status).toBe(404);
  });

  it('GET /projects/:id/sprints lists active first, then planned by start date, then completed; 404 project', async () => {
    const p = services.projects.create({ name: 'demo' });
    const mk = (name: string, startDate: string, endDate: string) =>
      services.sprints.create(p.id, { name, startDate, endDate });
    const done = mk('Done', '2026-01-01', '2026-01-07');
    services.sprints.start(done.id);
    services.sprints.complete(done.id, { openTasks: 'backlog' });
    mk('Later', '2026-03-01', '2026-03-07');
    const act = mk('Current', '2026-02-01', '2026-02-07');
    mk('Soon', '2026-02-08', '2026-02-14');
    services.sprints.start(act.id);
    services.tasks.create({ projectId: p.id, title: 'T', sprintId: act.id });
    const res = await req(`/api/projects/${p.id}/sprints`, 'GET');
    expect(res.status).toBe(200);
    const list = (await res.json()) as SprintWithStats[];
    expect(list.map((s) => s.name)).toEqual(['Current', 'Soon', 'Later', 'Done']);
    expect(list[0]!.stats).toMatchObject({ total: 1, open: 1 });
    expect(list[3]!.completedStats).not.toBeNull();
    expect((await req('/api/projects/nope/sprints', 'GET')).status).toBe(404);
  });

  it('PATCH /sprints/:id updates; 400 dates; 404; 409 name taken / completed', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.sprints.create(p.id, { name: 'A', startDate: '2026-02-01', endDate: '2026-02-07' });
    services.sprints.create(p.id, { name: 'B', startDate: '2026-02-08', endDate: '2026-02-14' });
    const ok = await req(`/api/sprints/${a.id}`, 'PATCH', { goal: 'g', endDate: '2026-02-10' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ goal: 'g', endDate: '2026-02-10' });
    expect((await req(`/api/sprints/${a.id}`, 'PATCH', { endDate: '2026-01-01' })).status).toBe(400);
    expect((await req(`/api/sprints/${a.id}`, 'PATCH', { name: 'b' })).status).toBe(409);
    expect((await req('/api/sprints/nope', 'PATCH', { goal: 'x' })).status).toBe(404);
    services.sprints.start(a.id);
    services.sprints.complete(a.id, { openTasks: 'backlog' });
    const ro = await req(`/api/sprints/${a.id}`, 'PATCH', { goal: 'again' });
    expect(ro.status).toBe(409);
    expect(JSON.stringify(await ro.json())).toContain('read-only');
  });

  it('POST /sprints/:id/start; 409 when another is active or it is not planned; 404', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.sprints.create(p.id, { name: 'A' });
    const b = services.sprints.create(p.id, { name: 'B' });
    const ok = await req(`/api/sprints/${a.id}/start`, 'POST');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ state: 'active' });
    const second = await req(`/api/sprints/${b.id}/start`, 'POST');
    expect(second.status).toBe(409);
    expect(JSON.stringify(await second.json())).toContain('Sprint A is already active');
    expect((await req(`/api/sprints/${a.id}/start`, 'POST')).status).toBe(409);
    expect((await req('/api/sprints/nope/start', 'POST')).status).toBe(404);
  });

  it('POST /sprints/:id/complete carries the open tasks over and validates', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.sprints.create(p.id, { name: 'A' });
    const b = services.sprints.create(p.id, { name: 'B' });
    services.sprints.start(a.id);
    const done = services.tasks.create({ projectId: p.id, title: 'done', sprintId: a.id });
    services.tasks.update(done.id, { status: 'done' });
    const open = services.tasks.create({ projectId: p.id, title: 'open', sprintId: a.id });

    expect((await req(`/api/sprints/${a.id}/complete`, 'POST', {})).status).toBe(400);
    expect((await req(`/api/sprints/${a.id}/complete`, 'POST', { openTasks: 'move' })).status).toBe(400);
    expect((await req(`/api/sprints/${a.id}/complete`, 'POST', { openTasks: 'move', toSprintId: 'nope' })).status).toBe(
      404,
    );
    expect((await req(`/api/sprints/${b.id}/complete`, 'POST', { openTasks: 'backlog' })).status).toBe(409);

    const res = await req(`/api/sprints/${a.id}/complete`, 'POST', { openTasks: 'move', toSprintId: b.id });
    expect(res.status).toBe(200);
    const out = (await res.json()) as CompleteSprintResult;
    expect(out.moved).toEqual([open.id]);
    expect(out.sprint).toMatchObject({ state: 'completed', stats: { total: 2, done: 1, open: 1 } });
    expect(out.sprint.completedStats).toMatchObject({ carriedOver: 1, openTasks: 'move', toSprintId: b.id });
    expect(services.tasks.mustGet(open.id).sprintId).toBe(b.id);
    expect(services.tasks.mustGet(done.id).sprintId).toBe(a.id);
    expect((await req(`/api/sprints/${a.id}/complete`, 'POST', { openTasks: 'backlog' })).status).toBe(409);
  });

  it('DELETE /sprints/:id (204) detaches the tasks; 409 when active / completed; 404', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.sprints.create(p.id, { name: 'A' });
    const b = services.sprints.create(p.id, { name: 'B' });
    const t = services.tasks.create({ projectId: p.id, title: 'T', sprintId: a.id });
    expect((await req(`/api/sprints/${a.id}`, 'DELETE')).status).toBe(204);
    expect(services.tasks.mustGet(t.id).sprintId).toBeNull();
    expect((await req(`/api/sprints/${a.id}`, 'DELETE')).status).toBe(404);
    services.sprints.start(b.id);
    expect((await req(`/api/sprints/${b.id}`, 'DELETE')).status).toBe(409);
    services.sprints.complete(b.id, { openTasks: 'backlog' });
    expect((await req(`/api/sprints/${b.id}`, 'DELETE')).status).toBe(409);
  });

  it('task routes accept sprintId and the sprint filter', async () => {
    const p = services.projects.create({ name: 'demo' });
    const a = services.sprints.create(p.id, { name: 'A' });
    const t = (await (await req('/api/tasks', 'POST', { projectId: p.id, title: 'T', sprintId: a.id })).json()) as {
      id: string;
      sprintId: string;
    };
    expect(t.sprintId).toBe(a.id);
    const u = services.tasks.create({ projectId: p.id, title: 'U' });
    const bulk = await req(`/api/projects/${p.id}/tasks/bulk`, 'PATCH', { ids: [u.id], patch: { sprintId: a.id } });
    expect(bulk.status).toBe(200);
    expect(services.tasks.mustGet(u.id).sprintId).toBe(a.id);
    expect((await req(`/api/tasks/${u.id}`, 'PATCH', { sprintId: null })).status).toBe(200);
    const inSprint = (await (await req(`/api/projects/${p.id}/tasks?sprint=${a.id}`, 'GET')).json()) as Array<{
      id: string;
    }>;
    expect(inSprint.map((x) => x.id)).toEqual([t.id]);
    const none = (await (await req(`/api/projects/${p.id}/tasks?sprint=none`, 'GET')).json()) as Array<{ id: string }>;
    expect(none.map((x) => x.id)).toEqual([u.id]);
  });
});
