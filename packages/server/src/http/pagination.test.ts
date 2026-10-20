import {
  type Activity,
  type MilestonesPage,
  MilestonesPageSchema,
  TaskCardPageSchema,
  TaskCardSchema,
  type TaskDetail,
  TaskGraphPageSchema,
  type TaskIndex,
  TaskIndexSchema,
  type TaskPage,
  TaskPageSchema,
  type TaskWithCounts,
} from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

// REST pagination (CONTRACT "Pagination"): /tasks/page, /tasks/index, activity `before`, task activity,
// `activityLimit`, /milestones/page.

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

afterEach(() => {
  close();
  vi.useRealTimers();
});

const get = (url: string) => app.request(url, { headers: { host: 'localhost:4000' } });

async function getJson<T>(url: string): Promise<T> {
  const res = await get(url);
  expect(res.status, url).toBe(200);
  return (await res.json()) as T;
}

const project = (name = 'demo') => services.projects.create({ name });

const makeTasks = (projectId: string, titles: string[]) =>
  titles.map((title) => services.tasks.create({ projectId, title }));

/** Every page of `/tasks/page` (following nextCursor), validated against TaskPageSchema. */
async function allPages(projectId: string, qs: string, limit: number) {
  const pages: TaskPage[] = [];
  let cursor: string | null = null;
  do {
    const sep = qs ? `${qs}&` : '?';
    const page: TaskPage = TaskPageSchema.parse(
      await getJson(`/api/projects/${projectId}/tasks/page${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`),
    );
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor && pages.length < 50);
  return pages;
}

const titlesOf = (pages: TaskPage[]) => pages.flatMap((p) => p.items.map((t) => t.title));
const listTitles = async (projectId: string, qs = '') =>
  (await getJson<TaskWithCounts[]>(`/api/projects/${projectId}/tasks${qs}`)).map((t) => t.title);

describe('GET /tasks/page sort=due and due filter', () => {
  it('pages by due date (undated last), filters overdue with today, 400 on a bad due value', async () => {
    const p = project();
    services.tasks.create({ projectId: p.id, title: 'none' });
    services.tasks.create({ projectId: p.id, title: 'late', dueDate: '2026-01-02' });
    services.tasks.create({ projectId: p.id, title: 'later', dueDate: '2099-01-01' });
    services.tasks.create({ projectId: p.id, title: 'early', dueDate: '2026-01-01' });
    expect(titlesOf(await allPages(p.id, '?sort=due', 1))).toEqual(['early', 'late', 'later', 'none']);
    expect(titlesOf(await allPages(p.id, '?sort=due&due=overdue&today=2026-06-01', 1))).toEqual(['early', 'late']);
    expect(await listTitles(p.id, '?due=none')).toEqual(['none']);
    expect((await get(`/api/projects/${p.id}/tasks/page?due=foo`)).status).toBe(400);
    expect((await get(`/api/projects/${p.id}/tasks?due=foo`)).status).toBe(400);
    expect((await get(`/api/projects/${p.id}/tasks?due=overdue&today=2026-02-30`)).status).toBe(400);
  });
});

describe('GET /tasks/page sort=field:<id> and the index fields', () => {
  it('pages by a field value (no value last), 400 on a bad field or a cursor of another field; index carries choice / boolean values', async () => {
    const p = project();
    const sev = services.fields.create(p.id, {
      name: 'Sev',
      type: 'choice',
      options: [{ name: 'low' }, { name: 'high' }],
    });
    const pts = services.fields.create(p.id, { name: 'Pts', type: 'number' });
    const area = services.fields.create(p.id, { name: 'Area', type: 'multi_choice', options: [{ name: 'api' }] });
    const mk = (title: string, fields: Record<string, unknown>) =>
      services.tasks.create({ projectId: p.id, title, fields });
    const a = mk('a', { sev: 'high', pts: 3 });
    mk('b', {});
    mk('c', { sev: 'low', pts: 1 });
    mk('d', { sev: 'high' });
    expect(titlesOf(await allPages(p.id, `?sort=field:${sev.id}`, 1))).toEqual(['c', 'a', 'd', 'b']);
    expect(titlesOf(await allPages(p.id, `?sort=field:${pts.id}`, 2))).toEqual(['c', 'a', 'b', 'd']);
    const first = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?sort=field:${sev.id}&limit=1`));
    const bad = async (qs: string, error: string) => {
      const res = await get(`/api/projects/${p.id}/tasks/page${qs}`);
      expect(res.status, qs).toBe(400);
      expect(((await res.json()) as { error: string }).error, qs).toContain(error);
    };
    await bad('?sort=field:nope', 'Invalid sort: unknown field nope');
    await bad('?sort=field:', 'Validation failed');
    await bad(`?sort=field:${area.id}`, 'Invalid sort: field Area (multi_choice) cannot be sorted');
    await bad(`?sort=field:${pts.id}&cursor=${first.nextCursor}`, 'Invalid cursor');
    await bad(`?sort=due&cursor=${first.nextCursor}`, 'Invalid cursor');
    services.fields.update(pts.id, { archived: true });
    await bad(`?sort=field:${pts.id}`, 'Invalid sort: field Pts is archived');

    const index: TaskIndex = TaskIndexSchema.parse(await getJson(`/api/projects/${p.id}/tasks/index`));
    expect(index.tasks.map((t) => [t.title, t.fields])).toEqual([
      ['a', { [sev.id]: sev.options[1]!.id }],
      ['b', {}],
      ['c', { [sev.id]: sev.options[0]!.id }],
      ['d', { [sev.id]: sev.options[1]!.id }],
    ]);
    expect(index.tasks[0]!.id).toBe(a.id);
  });
});

describe('GET /api/projects/:id/tasks/page', () => {
  it('pages through the list in /tasks order without duplicates or gaps', async () => {
    const p = project();
    makeTasks(p.id, ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    const pages = await allPages(p.id, '', 3);
    expect(pages.map((pg) => pg.items.length)).toEqual([3, 3, 1]);
    expect(pages.map((pg) => pg.total)).toEqual([7, 7, 7]);
    expect(pages.at(-1)!.nextCursor).toBeNull();
    expect(titlesOf(pages)).toEqual(await listTitles(p.id));
    // An exact multiple of the limit: the last full page has no nextCursor (no empty trailing page).
    const exact = await allPages(p.id, '', 7);
    expect(exact).toHaveLength(1);
    expect(exact[0]!.nextCursor).toBeNull();
    // Items carry the full list enrichment.
    const first = pages[0]!.items[0]!;
    expect(first).toMatchObject({
      subtaskCounts: { total: 0 },
      blockedBy: [],
      isReady: true,
      orphaned: false,
      openQuestions: 0,
    });
  });

  it('keeps /tasks order when createdAt ties (id breaks them) and after a reorder', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
    const p = project();
    const ts = makeTasks(p.id, ['A', 'B', 'C', 'D', 'E']);
    services.tasks.move(ts[4]!.id, { beforeId: ts[0]!.id });
    services.tasks.move(ts[1]!.id, {});
    const expected = await listTitles(p.id);
    expect(expected).toEqual(['E', 'A', 'C', 'D', 'B']);
    for (const limit of [1, 2, 4])
      expect(titlesOf(await allPages(p.id, '', limit)), `limit ${limit}`).toEqual(expected);
  });

  it('the cursor survives inserts, edits and deleting the cursor row itself', async () => {
    const p = project();
    const ts = makeTasks(p.id, ['A', 'B', 'C', 'D', 'E']);
    const first = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?limit=2`));
    expect(first.items.map((t) => t.title)).toEqual(['A', 'B']);
    services.tasks.create({ projectId: p.id, title: 'F' });
    services.tasks.update(ts[0]!.id, { title: 'A2', status: 'in_progress' });
    services.tasks.delete(ts[1]!.id); // the row the cursor points after
    const rest: TaskPage[] = [];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?limit=2&cursor=${cursor}`));
      rest.push(page);
      cursor = page.nextCursor;
    }
    expect(titlesOf(rest)).toEqual(['C', 'D', 'E', 'F']);
    expect(rest[0]!.total).toBe(5);
  });

  it('applies the task list filters; total counts all matches', async () => {
    const p = project();
    const { agent } = services.agents.register({ name: 'alice', project: 'demo' });
    services.tasks.create({ projectId: p.id, title: 'Login page', agentId: agent.id });
    services.tasks.create({ projectId: p.id, title: 'Logout', status: 'blocked' });
    services.tasks.create({ projectId: p.id, title: 'Login API', status: 'blocked' });
    services.tasks.create({ projectId: p.id, title: 'Docs', status: 'done' });
    const done = services.tasks.create({ projectId: p.id, title: 'Old login', status: 'done' });
    services.tasks.update(done.id, { archived: true });

    for (const qs of [
      '?q=login',
      '?status=blocked',
      `?agent=${agent.id}`,
      '?agent=none&q=log',
      '?q=login&includeArchived=true',
      '?status=done',
    ]) {
      const pages = await allPages(p.id, qs, 1);
      expect(titlesOf(pages), qs).toEqual(await listTitles(p.id, qs));
      expect(pages[0]!.total, qs).toBe((await listTitles(p.id, qs)).length);
    }
    const none = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?q=nothing`));
    expect(none).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  it('orphaned / needsInput filter in SQL, so pages stay full and total is exact', async () => {
    const p = project('qp');
    const { agent } = services.agents.register({ name: 'gone', project: 'qp' });
    const { agent: live } = services.agents.register({ name: 'live', project: 'qp' });
    const a = services.tasks.create({ projectId: p.id, title: 'orphan 1', agentId: agent.id });
    services.tasks.create({ projectId: p.id, title: 'plain' });
    services.tasks.create({ projectId: p.id, title: 'orphan 2', agentId: agent.id });
    services.tasks.create({ projectId: p.id, title: 'done by gone', agentId: agent.id, status: 'done' });
    const q = services.tasks.create({ projectId: p.id, title: 'asks', agentId: live.id });
    services.tasks.create({ projectId: p.id, title: 'orphan 3', agentId: agent.id });
    services.questions.ask(a.id, { question: 'ok?' }, { agentId: agent.id });
    services.questions.ask(q.id, { question: 'go?' }, { agentId: live.id });
    const answered = services.questions.ask(q.id, { question: 'old' }, { agentId: live.id });
    services.questions.answer(answered.id, { answer: 'x' });
    services.agents.sweepStale(1, Date.now() + 60_000);
    services.agents.touch(live.id);

    const orphaned = await allPages(p.id, '?orphaned=true', 2);
    expect(titlesOf(orphaned)).toEqual(['orphan 1', 'orphan 2', 'orphan 3']);
    expect(orphaned.map((pg) => pg.items.length)).toEqual([2, 1]);
    expect(orphaned[0]!.total).toBe(3);
    expect(orphaned[0]!.items.every((t) => t.orphaned)).toBe(true);
    // Same set as the client-side filter over the full list.
    const full = await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks`);
    expect(titlesOf(orphaned)).toEqual(full.filter((t) => t.orphaned).map((t) => t.title));

    const needsInput = await allPages(p.id, '?needsInput=1', 1);
    expect(titlesOf(needsInput)).toEqual(full.filter((t) => t.openQuestions > 0).map((t) => t.title));
    expect(titlesOf(needsInput)).toEqual(['orphan 1', 'asks']);
    expect(needsInput[0]!.total).toBe(2);

    const both = await allPages(p.id, '?orphaned=true&needsInput=true&q=orphan', 5);
    expect(titlesOf(both)).toEqual(['orphan 1']);
    expect((await allPages(p.id, '?orphaned=false', 50))[0]!.total).toBe(6);
  });

  it('deleted=true pages the trash newest deleted first (rowid breaks deletedAt ties)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
    const p = project();
    const ts = makeTasks(p.id, ['A', 'B', 'C', 'D', 'E']);
    services.tasks.delete(ts[0]!.id);
    services.tasks.delete(ts[2]!.id);
    vi.setSystemTime(new Date('2026-05-02T00:00:00.000Z'));
    services.tasks.delete(ts[1]!.id);
    services.tasks.delete(ts[4]!.id);
    const expected = await listTitles(p.id, '?deleted=true');
    expect(expected).toEqual(['E', 'B', 'C', 'A']);
    const pages = await allPages(p.id, '?deleted=true', 1);
    expect(titlesOf(pages)).toEqual(expected);
    expect(pages[0]!.total).toBe(4);
  });

  it('400 for a bad cursor or limit, 404 for an unknown project', async () => {
    const p = project();
    makeTasks(p.id, ['A', 'B', 'C']);
    const board = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?limit=1`));
    services.tasks.delete(board.items[0]!.id);
    services.tasks.delete((await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks`))[0]!.id);
    const trash = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?deleted=true&limit=1`));
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const qs of [
      '?cursor=abc',
      `?cursor=${b64({ k: 'board', p: 'x' })}`,
      `?cursor=${b64([1, 2])}`,
      `?cursor=${trash.nextCursor}`, // a trash cursor on the board order
      `?deleted=true&cursor=${board.nextCursor}`,
      '?limit=0',
      '?limit=201',
      '?limit=1.5',
      '?orphaned=maybe',
      '?updatedFrom=2026-02-01T00:00:00Z&updatedTo=2026-01-01T00:00:00Z',
    ]) {
      const res = await get(`/api/projects/${p.id}/tasks/page${qs}`);
      expect(res.status, qs).toBe(400);
      expect(((await res.json()) as { error: string }).error, qs).toBeTruthy();
    }
    expect((await get('/api/projects/nope/tasks/page')).status).toBe(404);
    // Empty params are absent; the default limit is 50.
    const all = TaskPageSchema.parse(await getJson(`/api/projects/${p.id}/tasks/page?limit=&cursor=&orphaned=`));
    expect(all.items).toHaveLength(1);
  });

  it('keeps GET /tasks (full list) unchanged next to /tasks/page and /tasks/index', async () => {
    const p = project();
    makeTasks(p.id, ['A', 'B']);
    const list = await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks`);
    expect(list.map((t) => t.title)).toEqual(['A', 'B']);
  });
});

describe('GET /api/projects/:id/tasks/index', () => {
  it('lists id/title/status/archivedAt in board order with counts; archived only with includeArchived', async () => {
    const p = project('ix');
    const { agent } = services.agents.register({ name: 'gone', project: 'ix' });
    const a = services.tasks.create({ projectId: p.id, title: 'A', agentId: agent.id });
    services.tasks.create({ projectId: p.id, title: 'B', status: 'blocked' });
    services.tasks.create({ projectId: p.id, title: 'C', status: 'done' });
    const arch = services.tasks.create({ projectId: p.id, title: 'D', status: 'done' });
    services.tasks.update(arch.id, { archived: true });
    const del = services.tasks.create({ projectId: p.id, title: 'E' });
    services.tasks.delete(del.id);
    const lz = services.labels.create(p.id, { name: 'zeta' });
    const la = services.labels.create(p.id, { name: 'alpha' });
    const ms = services.milestones.create(p.id, { name: 'M1' });
    const sp = services.sprints.create(p.id, { name: 'S1' });
    const b = services.tasks.list(p.id).find((t) => t.title === 'B')!;
    const c = services.tasks.list(p.id).find((t) => t.title === 'C')!;
    services.tasks.update(b.id, { labelIds: [lz.id, la.id] });
    services.tasks.update(c.id, { milestoneId: ms.id, sprintId: sp.id });
    services.questions.ask(a.id, { question: '?' }, { agentId: agent.id });
    services.agents.sweepStale(1, Date.now() + 60_000);

    const index: TaskIndex = TaskIndexSchema.parse(await getJson(`/api/projects/${p.id}/tasks/index`));
    expect(index.tasks.map((t) => t.title)).toEqual(['A', 'B', 'C']);
    expect(index.tasks[0]).toEqual({
      id: a.id,
      key: a.key,
      title: 'A',
      status: 'todo',
      archivedAt: null,
      priority: 'p2',
      assignedAgentId: agent.id,
      parentId: null,
      milestoneId: null,
      sprintId: null,
      labelIds: [],
      fields: {},
    });
    expect(index.tasks[0]!.key).toMatch(/^[A-Z0-9]+-\d+$/);
    expect(index.tasks[1]).toMatchObject({ title: 'B', milestoneId: null, labelIds: [la.id, lz.id] });
    expect(index.tasks[2]).toMatchObject({ title: 'C', milestoneId: ms.id, sprintId: sp.id, labelIds: [] });
    expect(index.counts).toEqual({
      all: 3,
      todo: 1,
      in_progress: 0,
      in_review: 0,
      blocked: 1,
      done: 1,
      orphaned: 1,
      needsInput: 1,
      archived: 0,
    });

    const withArchived = TaskIndexSchema.parse(await getJson(`/api/projects/${p.id}/tasks/index?includeArchived=true`));
    expect(withArchived.tasks.map((t) => t.title)).toEqual(['A', 'B', 'C', 'D']);
    expect(withArchived.tasks[3]!.archivedAt).toEqual(expect.any(String));
    expect(withArchived.counts).toEqual({
      all: 4,
      todo: 1,
      in_progress: 0,
      in_review: 0,
      blocked: 1,
      done: 2,
      orphaned: 1,
      needsInput: 1,
      archived: 1,
    });

    expect((await get('/api/projects/nope/tasks/index')).status).toBe(404);
    expect((await get(`/api/projects/${p.id}/tasks/index?includeArchived=bogus`)).status).toBe(400);
  });
});

describe('activity cursors', () => {
  it('GET /api/projects/:id/activity?before= pages strictly older entries; 400 for an unknown / foreign id', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z')); // same createdAt everywhere: rowid breaks the ties
    const p = project();
    const other = project('other');
    const t = services.tasks.create({ projectId: p.id, title: 'T', subtasks: ['s1'] });
    services.tasks.update(t.id, { title: 'T2' });
    services.tasks.addNote(t.id, { text: 'n' });
    vi.setSystemTime(new Date('2026-05-02T00:00:00.000Z'));
    services.tasks.update(t.id, { status: 'done' });
    const foreign = services.tasks.create({ projectId: other.id, title: 'X' });

    const full = await getJson<Activity[]>(`/api/projects/${p.id}/activity?limit=500`);
    expect(full.length).toBeGreaterThanOrEqual(4);
    const seen: Activity[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await getJson<Activity[]>(
        `/api/projects/${p.id}/activity?limit=2${before ? `&before=${before}` : ''}`,
      );
      seen.push(...page);
      if (page.length < 2) break;
      before = page.at(-1)!.id;
    }
    expect(seen.map((a) => a.id)).toEqual(full.map((a) => a.id));

    const foreignAct = (await getJson<TaskDetail>(`/api/tasks/${foreign.id}`)).activity[0]!;
    for (const id of ['nope', foreignAct.id]) {
      const res = await get(`/api/projects/${p.id}/activity?before=${id}`);
      expect(res.status, id).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('before');
    }
    expect((await get(`/api/projects/${p.id}/activity?limit=501`)).status).toBe(400);
    expect((await get('/api/projects/nope/activity')).status).toBe(404);
    // The oldest entry has nothing before it.
    expect(await getJson<Activity[]>(`/api/projects/${p.id}/activity?before=${full.at(-1)!.id}`)).toEqual([]);
  });

  it('GET /api/tasks/:id/activity = TaskDetail.activity, paged with before; 404 unknown / deleted', async () => {
    const p = project();
    const t = services.tasks.create({ projectId: p.id, title: 'T', subtasks: ['s1', 's2'] });
    const other = services.tasks.create({ projectId: p.id, title: 'O' });
    const detail = await getJson<TaskDetail>(`/api/tasks/${t.id}`);
    services.subtasks.update(detail.subtasks[0]!.id, { status: 'done' });
    services.tasks.update(t.id, { title: 'T2' });
    services.tasks.addNote(t.id, { text: 'n' });

    const expected = (await getJson<TaskDetail>(`/api/tasks/${t.id}`)).activity;
    expect(expected.some((a) => a.subtaskId)).toBe(true);
    expect(await getJson<Activity[]>(`/api/tasks/${t.id}/activity`)).toEqual(expected);
    const first = await getJson<Activity[]>(`/api/tasks/${t.id}/activity?limit=2`);
    const second = await getJson<Activity[]>(`/api/tasks/${t.id}/activity?limit=200&before=${first.at(-1)!.id}`);
    expect([...first, ...second]).toEqual(expected);

    const otherAct = (await getJson<TaskDetail>(`/api/tasks/${other.id}`)).activity[0]!;
    expect((await get(`/api/tasks/${t.id}/activity?before=${otherAct.id}`)).status).toBe(400);
    expect((await get(`/api/tasks/${t.id}/activity?limit=201`)).status).toBe(400);
    expect((await get('/api/tasks/nope/activity')).status).toBe(404);
    services.tasks.delete(t.id);
    expect((await get(`/api/tasks/${t.id}/activity`)).status).toBe(404);
    const trashed = await getJson<Activity[]>(`/api/tasks/${t.id}/activity?includeDeleted=true&limit=1`);
    expect(trashed[0]!.type).toBe('task.deleted');
  });

  it('GET /api/tasks/:id?activityLimit= caps activity (0 = none, default 50, max 50)', async () => {
    const p = project();
    const t = services.tasks.create({ projectId: p.id, title: 'T' });
    for (let i = 0; i < 55; i++) services.tasks.addNote(t.id, { text: `n${i}` });
    expect((await getJson<TaskDetail>(`/api/tasks/${t.id}`)).activity).toHaveLength(50);
    expect((await getJson<TaskDetail>(`/api/tasks/${t.id}?activityLimit=`)).activity).toHaveLength(50);
    expect((await getJson<TaskDetail>(`/api/tasks/${t.id}?activityLimit=0`)).activity).toEqual([]);
    const two = (await getJson<TaskDetail>(`/api/tasks/${t.id}?activityLimit=2`)).activity;
    expect(two).toEqual(await getJson<Activity[]>(`/api/tasks/${t.id}/activity?limit=2`));
    for (const v of ['51', '-1', 'x']) expect((await get(`/api/tasks/${t.id}?activityLimit=${v}`)).status, v).toBe(400);
  });
});

describe('GET /api/projects/:id/milestones/page', () => {
  it('pages /milestones (same order without completed ones, task counts) with limit / offset and total', async () => {
    const p = project();
    const names = ['m10', 'Beta', 'alpha', 'Gamma', 'm1', 'delta', 'Zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda'];
    for (const name of names) services.milestones.create(p.id, { name });
    const beta = services.milestones.mustGetByName(p.id, 'beta');
    const t = services.tasks.create({ projectId: p.id, title: 'T', milestoneId: beta.id });
    services.tasks.create({ projectId: p.id, title: 'U', milestoneId: beta.id, status: 'done' });
    services.tasks.update(t.id, { status: 'blocked' });

    const all = await getJson<MilestonesPage['items']>(`/api/projects/${p.id}/milestones`);
    const first: MilestonesPage = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page`));
    expect(first.total).toBe(12);
    const plain = (items: MilestonesPage['items']) => items.map(({ forecast: _f, ...m }) => m);
    expect(plain(first.items)).toEqual(all.slice(0, 10));
    const last = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page?limit=10&offset=10`));
    expect(plain(last.items)).toEqual(all.slice(10));
    const mid = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page?limit=3&offset=1`));
    expect(mid.items.map((m) => m.name)).toEqual(all.slice(1, 4).map((m) => m.name));
    expect(all.find((m) => m.id === beta.id)!.taskCounts).toEqual({
      total: 2,
      todo: 0,
      in_progress: 0,
      in_review: 0,
      done: 1,
      blocked: 1,
    });
    const past = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page?offset=100`));
    expect(past).toEqual({ items: [], total: 12 });

    for (const qs of ['?limit=0', '?limit=101', '?offset=-1', '?offset=x']) {
      expect((await get(`/api/projects/${p.id}/milestones/page${qs}`)).status, qs).toBe(400);
    }
    expect((await get('/api/projects/nope/milestones/page')).status).toBe(404);
  });

  it('lists completed milestones (all tasks done) last, by name within each group', async () => {
    const p = project();
    for (const name of ['alpha', 'Beta', 'gamma', 'delta']) services.milestones.create(p.id, { name });
    const id = (name: string) => services.milestones.mustGetByName(p.id, name).id;
    services.tasks.create({ projectId: p.id, title: 'A', milestoneId: id('alpha'), status: 'done' });
    services.tasks.create({ projectId: p.id, title: 'B', milestoneId: id('Beta'), status: 'done' });
    services.tasks.create({ projectId: p.id, title: 'G', milestoneId: id('gamma'), status: 'done' });
    services.tasks.create({ projectId: p.id, title: 'G2', milestoneId: id('gamma') });

    const page = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page`));
    expect(page.items.map((m) => m.name)).toEqual(['delta', 'gamma', 'alpha', 'Beta']);
    const second = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page?limit=2&offset=2`));
    expect(second).toMatchObject({ total: 4, items: [{ name: 'alpha' }, { name: 'Beta' }] });
  });

  it('carries the forecast summary of due-dated milestones with open work, null otherwise', async () => {
    const p = project();
    const open = services.milestones.create(p.id, { name: 'open', dueDate: '2099-01-01' });
    const finished = services.milestones.create(p.id, { name: 'finished', dueDate: '2099-01-01' });
    services.milestones.create(p.id, { name: 'undated' });
    services.tasks.create({ projectId: p.id, title: 'A', milestoneId: open.id });
    services.tasks.create({ projectId: p.id, title: 'B', milestoneId: finished.id, status: 'done' });
    const page = MilestonesPageSchema.parse(await getJson(`/api/projects/${p.id}/milestones/page`));
    const by = Object.fromEntries(page.items.map((m) => [m.name, m.forecast]));
    expect(by.open).toMatchObject({ uncertain: true });
    expect(by.open).toEqual(services.milestones.forecastSummaries(p.id).get('open'));
    expect(by.finished).toBeNull();
    expect(by.undated).toBeNull();
  });
});

describe('task list views (view=card | graph)', () => {
  const GRAPH_KEYS = [
    'blockedBy',
    'hasHandoff',
    'id',
    'key',
    'milestoneId',
    'openQuestions',
    'orphaned',
    'parentId',
    'position',
    'priority',
    'projectId',
    'status',
    'title',
  ];
  const AGENT_KEYS = ['id', 'lastSeenAt', 'name', 'staleAt'];

  function seed() {
    const p = project('views');
    const { agent } = services.agents.register({ name: 'alice', project: 'views' });
    for (const t of ['A', 'B', 'C'])
      services.tasks.create({ projectId: p.id, title: t, description: `desc ${t}`, agentId: agent.id });
    services.tasks.create({ projectId: p.id, title: 'D', description: 'desc D' });
    return p;
  }

  it('default and empty view return the full items', async () => {
    const p = seed();
    const full = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page`);
    expect(full.items[0]!.description).toBe('desc A');
    expect(Object.keys(full.items[0]!.assignedAgent!)).toContain('projectId');
    expect(await getJson(`/api/projects/${p.id}/tasks/page?view=`)).toEqual(full);
    expect(await getJson(`/api/projects/${p.id}/tasks?view=`)).toEqual(await getJson(`/api/projects/${p.id}/tasks`));
    expect(await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks`)).toEqual(full.items);
  });

  it('view=card drops description and cuts assignedAgent', async () => {
    const p = seed();
    const full = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page`);
    const page = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?view=card`);
    TaskCardPageSchema.parse(page);
    expect(page.total).toBe(full.total);
    page.items.forEach((t, i) => {
      const f = full.items[i]!;
      expect('description' in t).toBe(false);
      expect(Object.keys(t).sort()).toEqual(
        Object.keys(f)
          .filter((k) => k !== 'description')
          .sort(),
      );
      expect(t.subtaskModels).toEqual(f.subtaskModels);
      if (t.assignedAgent) expect(Object.keys(t.assignedAgent).sort()).toEqual(AGENT_KEYS);
      expect(TaskCardSchema.parse(t)).toEqual(t);
    });
    expect(page.items[3]!.assignedAgent).toBeNull();
    const list = await getJson<unknown[]>(`/api/projects/${p.id}/tasks?view=card`);
    expect(list).toEqual(page.items);
  });

  it('view=graph returns exactly the graph node keys', async () => {
    const p = seed();
    const page = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?view=graph`);
    TaskGraphPageSchema.parse(page);
    expect(page.items).toHaveLength(4);
    for (const t of page.items) expect(Object.keys(t).sort()).toEqual(GRAPH_KEYS);
    const list = await getJson<unknown[]>(`/api/projects/${p.id}/tasks?view=graph`);
    expect(list).toEqual(page.items);
  });

  it('view=graph (own lean query) and view=card carry the same values as the full items', async () => {
    const p = seed();
    const [a, b, c, d] = services.tasks.list(p.id);
    const epic = services.tasks.create({ projectId: p.id, title: 'E' });
    services.tasks.update(b!.id, { blockedBy: [a!.id, c!.id], parentId: epic.id });
    services.tasks.update(d!.id, { milestoneId: services.milestones.create(p.id, { name: 'M' }).id });
    const gone = services.tasks.create({ projectId: p.id, title: 'X' });
    services.questions.ask(c!.id, { question: '?' }, { agentId: a!.assignedAgentId! });
    services.agents.sweepStale(1, Date.now() + 60_000);
    services.tasks.delete(gone.id);

    const full = await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks`);
    const pick = (t: TaskWithCounts) => ({
      id: t.id,
      projectId: t.projectId,
      key: t.key,
      title: t.title,
      status: t.status,
      priority: t.priority,
      position: t.position,
      blockedBy: t.blockedBy,
      milestoneId: t.milestoneId,
      parentId: t.parentId,
      openQuestions: t.openQuestions,
      orphaned: t.orphaned,
      hasHandoff: t.hasHandoff,
    });
    const graph = await getJson<unknown[]>(`/api/projects/${p.id}/tasks?view=graph`);
    expect(graph).toEqual(full.map(pick));
    const byTitle = Object.fromEntries((graph as ReturnType<typeof pick>[]).map((t) => [t.title, t]));
    expect(byTitle.B).toMatchObject({ blockedBy: [a!.id, c!.id], parentId: epic.id, orphaned: true });
    expect(byTitle.C).toMatchObject({ openQuestions: 1 });
    expect(byTitle.D).toMatchObject({ orphaned: false, milestoneId: expect.any(String) });

    const card = await getJson<TaskWithCounts[]>(`/api/projects/${p.id}/tasks?view=card`);
    expect(card).toEqual(
      full.map(({ description: _d, assignedAgent: ag, ...rest }) => ({
        ...rest,
        assignedAgent: ag ? { id: ag.id, name: ag.name, lastSeenAt: ag.lastSeenAt, staleAt: ag.staleAt } : null,
      })),
    );

    const trash = await getJson<unknown[]>(`/api/projects/${p.id}/tasks?deleted=true&view=graph`);
    expect(trash).toEqual([expect.objectContaining({ id: gone.id, title: 'X' })]);
    const trashPage = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?deleted=true&view=card`);
    expect(trashPage.items.map((t) => t.id)).toEqual([gone.id]);
  });

  it('view=graph carries hasHandoff (true once the task has a handoff summary)', async () => {
    const p = seed();
    const first = (await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page`)).items[0]!;
    services.tasks.update(first.id, { status: 'done', summary: { changed: 'x', files: [], remaining: '' } }, {});
    const page = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?view=graph`);
    expect(page.items.map((t) => [t.title, t.hasHandoff])).toEqual([
      ['A', true],
      ['B', false],
      ['C', false],
      ['D', false],
    ]);
  });

  it('rejects an unknown view with 400', async () => {
    const p = seed();
    expect((await get(`/api/projects/${p.id}/tasks?view=bogus`)).status).toBe(400);
    expect((await get(`/api/projects/${p.id}/tasks/page?view=bogus`)).status).toBe(400);
  });

  it('paginates with view=card and the cursor is view independent', async () => {
    const p = seed();
    const first = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?view=card&limit=2`);
    expect(first.items.map((t) => t.title)).toEqual(['A', 'B']);
    expect(first.nextCursor).toBeTruthy();
    const next = await getJson<TaskPage>(
      `/api/projects/${p.id}/tasks/page?view=card&limit=2&cursor=${first.nextCursor}`,
    );
    expect(next.items.map((t) => t.title)).toEqual(['C', 'D']);
    const plain = await getJson<TaskPage>(`/api/projects/${p.id}/tasks/page?limit=2&cursor=${first.nextCursor}`);
    expect(plain.items.map((t) => t.title)).toEqual(['C', 'D']);
    expect(next.total).toBe(4);
  });
});
