import { type Criterion, MAX_CRITERIA_PER_TASK, type ServerEvent, type TaskDetail } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let app: Hono;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
  app = createApp({
    services: svc,
    bus,
    mcp: createMcpHandler(svc),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'T' });
  events.length = 0;
  return { agent, project, task, actor: { agentId: agent.id } };
};
const criterionActivity = (taskId: string) =>
  svc.activity
    .listForTask(taskId, 50)
    .filter((a) => a.type.startsWith('criterion.'))
    .reverse()
    .map((a) => [a.type, a.payload]);
const listItem = (projectId: string, taskId: string) => svc.tasks.list(projectId).find((t) => t.id === taskId);

describe('criteria service', () => {
  it('adds unticked criteria in order, records one row each, bumps the task and emits task.changed', () => {
    const { project, task, actor } = setup();
    sqlite.prepare("UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(task.id);
    const created = svc.criteria.add(task.id, { texts: ['Export works', 'Docs updated'] }, actor);
    expect(created.map((c) => [c.text, c.done, c.position])).toEqual([
      ['Export works', false, 1],
      ['Docs updated', false, 2],
    ]);
    const more = svc.criteria.add(task.id, { texts: ['Third'] }, actor);
    expect(more[0]?.position).toBe(3);
    expect(svc.tasks.mustGet(task.id).criteria.map((c) => c.text)).toEqual(['Export works', 'Docs updated', 'Third']);
    expect(svc.tasks.mustGet(task.id).updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo' });
    expect(criterionActivity(task.id)).toEqual([
      ['criterion.added', { criterionId: created[0]?.id, text: 'Export works' }],
      ['criterion.added', { criterionId: created[1]?.id, text: 'Docs updated' }],
      ['criterion.added', { criterionId: more[0]?.id, text: 'Third' }],
    ]);
  });

  it('rejects more than MAX_CRITERIA_PER_TASK without writing anything; 404 for a deleted or unknown task', () => {
    const { task, actor } = setup();
    svc.criteria.add(task.id, { texts: Array.from({ length: MAX_CRITERIA_PER_TASK - 1 }, (_, i) => `c${i}`) }, actor);
    expect(() => svc.criteria.add(task.id, { texts: ['a', 'b'] }, actor)).toThrow(ConflictError);
    expect(svc.criteria.listOf(task.id)).toHaveLength(MAX_CRITERIA_PER_TASK - 1);
    expect(() => svc.criteria.add('nope', { texts: ['a'] }, actor)).toThrow(NotFoundError);
    svc.tasks.delete(task.id, actor);
    expect(() => svc.criteria.add(task.id, { texts: ['a'] }, actor)).toThrow(NotFoundError);
  });

  it('ticks, unticks and edits; an unchanged value records nothing; never changes the task status', () => {
    const { project, task, actor } = setup();
    svc.tasks.update(task.id, { status: 'done' }, actor);
    const [c] = svc.criteria.add(task.id, { texts: ['Works'] }, actor) as [Criterion];
    events.length = 0;
    expect(svc.criteria.update(c.id, { done: false }, actor)).toMatchObject({ done: false });
    expect(events).toEqual([]);
    const ticked = svc.criteria.update(c.id, { done: true }, actor);
    expect(ticked.done).toBe(true);
    svc.criteria.update(c.id, { text: 'Works offline' }, actor);
    expect(svc.tasks.mustGet(task.id).status).toBe('done');
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'done' });
    expect(criterionActivity(task.id).slice(1)).toEqual([
      [
        'criterion.updated',
        { criterionId: c.id, text: 'Works', changed: ['done'], done: true, before: { done: false } },
      ],
      [
        'criterion.updated',
        { criterionId: c.id, text: 'Works offline', changed: ['text'], done: true, before: { text: 'Works' } },
      ],
    ]);
    expect(() => svc.criteria.update('nope', { done: true }, actor)).toThrow(NotFoundError);
  });

  it('moves in front of a sibling (front / middle / end), stale beforeId = end, records position activity', () => {
    const { project, task, actor } = setup();
    const [a, b, c, d] = svc.criteria.add(task.id, { texts: ['A', 'B', 'C', 'D'] }, actor) as [
      Criterion,
      Criterion,
      Criterion,
      Criterion,
    ];
    const order = () =>
      svc.criteria
        .listOf(task.id)
        .map((x) => x.text)
        .join('');
    sqlite.prepare("UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(task.id);
    events.length = 0;
    expect(svc.criteria.move(d.id, { beforeId: a.id }, actor).text).toBe('D');
    expect(order()).toBe('DABC');
    expect(svc.criteria.listOf(task.id).map((x) => x.position)).toEqual([1, 2, 3, 4]);
    expect(listItem(project.id, task.id)!.updatedAt > '2000-01-01T00:00:00.000Z').toBe(true);
    expect(events.filter((e) => e.type === 'task.changed')).toHaveLength(1);
    svc.criteria.move(d.id, { beforeId: c.id }, actor);
    expect(order()).toBe('ABDC');
    svc.criteria.move(a.id, { beforeId: null }, actor);
    expect(order()).toBe('BDCA');
    svc.criteria.move(b.id, { beforeId: 'nope' }, actor);
    expect(order()).toBe('DCAB');
    svc.criteria.move(d.id, {}, actor);
    expect(order()).toBe('CABD');
    expect(criterionActivity(task.id).slice(-1)).toEqual([
      ['criterion.updated', { criterionId: d.id, text: 'D', changed: ['position'], from: 1, to: 4 }],
    ]);
  });

  it('a no-op move writes, records and emits nothing; stale beforeId from another task = end', () => {
    const { task, actor } = setup();
    const other = svc.tasks.create({ projectId: task.projectId, title: 'O' });
    const [a, b] = svc.criteria.add(task.id, { texts: ['A', 'B'] }, actor) as [Criterion, Criterion];
    const [o] = svc.criteria.add(other.id, { texts: ['O'] }, actor) as [Criterion];
    const before = sqlite.prepare('SELECT updated_at FROM tasks WHERE id = ?').get(task.id);
    const activityCount = svc.activity.listForTask(task.id, 50).length;
    events.length = 0;
    expect(svc.criteria.move(b.id, { beforeId: null }, actor).id).toBe(b.id);
    expect(svc.criteria.move(a.id, { beforeId: b.id }, actor).id).toBe(a.id);
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(activityCount);
    expect(sqlite.prepare('SELECT updated_at FROM tasks WHERE id = ?').get(task.id)).toEqual(before);
    expect(events).toEqual([]);
    svc.criteria.move(a.id, { beforeId: o.id }, actor);
    expect(svc.criteria.listOf(task.id).map((x) => x.text)).toEqual(['B', 'A']);
  });

  it('moves on a done task; a deleted task or unknown criterion is NotFound', () => {
    const { task, actor } = setup();
    const [a, b] = svc.criteria.add(task.id, { texts: ['A', 'B'] }, actor) as [Criterion, Criterion];
    svc.tasks.update(task.id, { status: 'done' }, actor);
    svc.criteria.move(b.id, { beforeId: a.id }, actor);
    expect(svc.tasks.get(task.id)!.status).toBe('done');
    expect(() => svc.criteria.move('nope', {}, actor)).toThrow(NotFoundError);
    svc.tasks.delete(task.id, actor);
    expect(() => svc.criteria.move(a.id, {}, actor)).toThrow(NotFoundError);
  });

  it('removes for good with the text in the activity row', () => {
    const { task, actor } = setup();
    const [c] = svc.criteria.add(task.id, { texts: ['Gone'] }, actor) as [Criterion];
    svc.criteria.remove(c.id, actor);
    expect(svc.criteria.listOf(task.id)).toEqual([]);
    expect(criterionActivity(task.id).at(-1)).toEqual([
      'criterion.removed',
      { criterionId: c.id, text: 'Gone', done: false },
    ]);
    expect(() => svc.criteria.remove(c.id, actor)).toThrow(NotFoundError);
  });

  it('list items carry criteriaCounts ({0,0} without criteria)', () => {
    const { project, task, actor } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'U' });
    const [a] = svc.criteria.add(task.id, { texts: ['a', 'b', 'c'] }, actor) as [Criterion];
    svc.criteria.update(a.id, { done: true }, actor);
    expect(listItem(project.id, task.id)?.criteriaCounts).toEqual({ total: 3, done: 1 });
    expect(listItem(project.id, other.id)?.criteriaCounts).toEqual({ total: 0, done: 0 });
  });

  it('create / createMany take criteria (unticked, criteriaCount in task.created); clone copies them unticked', () => {
    const { project, actor } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'With', criteria: ['one', 'two'] }, actor);
    expect(t.criteria.map((c) => [c.text, c.done])).toEqual([
      ['one', false],
      ['two', false],
    ]);
    const created = svc.activity.listForTask(t.id, 10).find((a) => a.type === 'task.created');
    expect(created?.payload).toMatchObject({ criteriaCount: 2 });
    const plain = svc.tasks.create({ projectId: project.id, title: 'Without' }, actor);
    expect(svc.activity.listForTask(plain.id, 10).find((a) => a.type === 'task.created')?.payload).not.toHaveProperty(
      'criteriaCount',
    );

    const bulk = svc.tasks.createMany({ projectId: project.id, tasks: [{ title: 'B', criteria: ['x'] }] }, actor);
    const bulkId = bulk.tasks[0]?.id as string;
    expect(svc.criteria.listOf(bulkId).map((c) => c.text)).toEqual(['x']);

    svc.criteria.update(t.criteria[0]!.id, { done: true }, actor);
    const copy = svc.tasks.clone(t.id, {}, actor);
    expect(copy.criteria.map((c) => [c.text, c.done])).toEqual([
      ['one', false],
      ['two', false],
    ]);
  });
});

const req = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: 'localhost:4000', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('criteria REST', () => {
  it('POST /api/tasks/:id/criteria, PATCH and DELETE /api/criteria/:id', async () => {
    const { task } = setup();
    const res = await req(`/api/tasks/${task.id}/criteria`, 'POST', { texts: ['A', 'B'] });
    expect(res.status).toBe(201);
    const [a] = (await res.json()) as Criterion[];
    expect((await req(`/api/tasks/${task.id}/criteria`, 'POST', { texts: [] })).status).toBe(400);
    expect((await req(`/api/tasks/${task.id}/criteria`, 'POST', { texts: ['  '] })).status).toBe(400);
    expect((await req('/api/tasks/nope/criteria', 'POST', { texts: ['x'] })).status).toBe(404);
    const many = Array.from({ length: MAX_CRITERIA_PER_TASK - 1 }, (_, i) => `c${i}`);
    expect((await req(`/api/tasks/${task.id}/criteria`, 'POST', { texts: many })).status).toBe(409);

    const patched = await req(`/api/criteria/${a!.id}`, 'PATCH', { done: true });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as Criterion).done).toBe(true);
    expect((await req(`/api/criteria/${a!.id}`, 'PATCH', {})).status).toBe(400);
    expect((await req('/api/criteria/nope', 'PATCH', { done: true })).status).toBe(404);

    const detail = (await (await req(`/api/tasks/${task.id}`, 'GET')).json()) as TaskDetail;
    expect(detail.criteria.map((c) => [c.text, c.done])).toEqual([
      ['A', true],
      ['B', false],
    ]);

    const [c] = (await (await req(`/api/tasks/${task.id}/criteria`, 'POST', { texts: ['C'] })).json()) as Criterion[];
    const moved = await req(`/api/criteria/${c!.id}/move`, 'POST', { beforeId: a!.id });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as Criterion).id).toBe(c!.id);
    expect(svc.criteria.listOf(task.id).map((x) => x.text)).toEqual(['C', 'A', 'B']);
    expect((await req(`/api/criteria/${a!.id}/move`, 'POST', { beforeId: 5 })).status).toBe(400);
    expect((await req('/api/criteria/nope/move', 'POST', {})).status).toBe(404);

    expect((await req(`/api/criteria/${a!.id}`, 'DELETE')).status).toBe(204);
    expect((await req(`/api/criteria/${a!.id}`, 'DELETE')).status).toBe(404);
  });
});

describe('requireCriteria gate', () => {
  it('off (default): an agent finishes with unticked criteria', () => {
    const { project, task, actor } = setup();
    expect(project.requireCriteria).toBe(false);
    svc.criteria.add(task.id, { texts: ['a'] }, actor);
    expect(svc.tasks.update(task.id, { status: 'done' }, actor).status).toBe('done');
  });

  it('on: rejects an agent done / in_review while criteria are unticked; humans and ticked lists pass', () => {
    const { project, task, actor } = setup();
    svc.projects.update(project.id, { requireCriteria: true });
    expect(svc.projects.mustGet(project.id).requireCriteria).toBe(true);
    const [a, b] = svc.criteria.add(task.id, { texts: ['first', 'second'] }, actor) as [Criterion, Criterion];
    svc.criteria.update(a.id, { done: true }, actor);
    expect(() => svc.tasks.update(task.id, { status: 'done' }, actor)).toThrow(/1\/2 not ticked: second/);
    expect(svc.tasks.mustGet(task.id).status).not.toBe('done');
    svc.criteria.update(b.id, { done: true }, actor);
    expect(svc.tasks.update(task.id, { status: 'done' }, actor).status).toBe('done');

    const other = svc.tasks.create({ projectId: project.id, title: 'U', criteria: ['open'] });
    expect(svc.tasks.update(other.id, { status: 'done' }).status).toBe('done');
    expect(() =>
      svc.tasks.create({ projectId: project.id, title: 'V', status: 'done', criteria: ['x'] }, actor),
    ).toThrow(ConflictError);
    expect(
      svc.tasks.update(svc.tasks.create({ projectId: project.id, title: 'W' }).id, { status: 'done' }, actor).status,
    ).toBe('done');
  });

  it('PATCH /api/projects/:id toggles requireCriteria and register_agent reports it', async () => {
    const { project } = setup();
    const res = await req(`/api/projects/${project.id}`, 'PATCH', { requireCriteria: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { requireCriteria: boolean }).requireCriteria).toBe(true);
    const reg = await req('/api/agents/register', 'POST', { name: 'bob', project: 'demo' });
    expect(((await reg.json()) as { requireCriteria: boolean }).requireCriteria).toBe(true);
  });
});
