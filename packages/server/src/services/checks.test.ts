import type { DodCheck, FlakyTest, ServerEvent, TaskCheck } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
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
  const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: [{ title: 'S' }] });
  events.length = 0;
  return { agent, project, task, actor: { agentId: agent.id } };
};

const vitestRun = {
  kind: 'test' as const,
  status: 'failed' as const,
  command: 'pnpm --filter @awm/server exec vitest related --run src/x.ts',
  durationMs: 1234,
  total: 10,
  failures: [{ file: 'src/a.test.ts', name: 'a > breaks', message: 'expected 1 to be 2' }],
  retriedPass: [
    { file: 'src/b.test.ts', name: 'b > timing' },
    { file: 'src/b.test.ts', name: 'b > timing' },
  ],
};

describe('checks service', () => {
  it('stores a reported vitest run with failures and retried passes, records the activity and emits task.changed', () => {
    const { agent, project, task, actor } = setup();
    const subtaskId = task.subtasks[0]!.id;
    const { check, flaky } = svc.checks.report(task.id, { ...vitestRun, subtaskId }, actor);
    expect(check).toMatchObject({
      taskId: task.id,
      subtaskId,
      agentId: agent.id,
      kind: 'test',
      status: 'failed',
      durationMs: 1234,
      total: 10,
      failures: vitestRun.failures,
      retriedPass: vitestRun.retriedPass,
    });
    // The duplicate retried pass counts once.
    expect(flaky.map((f) => [f.file, f.name, f.count, f.taskIds])).toEqual([
      ['src/b.test.ts', 'b > timing', 1, [task.id]],
    ]);
    expect(svc.checks.list(task.id).map((c) => c.id)).toEqual([check.id]);
    expect(svc.tasks.mustGet(task.id).checks?.map((c) => c.id)).toEqual([check.id]);
    const act = svc.activity.listForTask(task.id, 10).find((a) => a.type === 'task.check_reported');
    expect(act?.subtaskId).toBe(subtaskId);
    expect(act?.payload).toEqual({
      checkId: check.id,
      kind: 'test',
      status: 'failed',
      failures: 1,
      retriedPass: 2,
      subtaskId,
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'task.changed', projectId: project.id, taskId: task.id }),
    );
  });

  it('a retried pass increments the flaky_tests entry; taskIds are de-duplicated; list is by count', () => {
    const { project, task, actor } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'U' });
    const pass = { kind: 'test' as const, status: 'passed' as const, command: 'vitest' };
    svc.checks.report(task.id, { ...pass, retriedPass: [{ file: 'f.ts', name: 'x' }] }, actor);
    svc.checks.report(task.id, { ...pass, retriedPass: [{ file: 'f.ts', name: 'x' }] }, actor);
    const { flaky } = svc.checks.report(
      other.id,
      {
        ...pass,
        retriedPass: [
          { file: 'f.ts', name: 'x' },
          { file: 'g.ts', name: 'y' },
        ],
      },
      actor,
    );
    const x = flaky.find((f) => f.name === 'x')!;
    expect(x.count).toBe(3);
    expect(x.taskIds).toEqual([task.id, other.id]);
    expect(x.firstSeen <= x.lastSeen).toBe(true);
    expect(svc.checks.listFlaky(project.id).map((f) => [f.name, f.count])).toEqual([
      ['x', 3],
      ['y', 1],
    ]);
    expect(svc.checks.listFlaky(project.id, { limit: 1 })).toHaveLength(1);
    // Newest first.
    expect(svc.checks.list(task.id)).toHaveLength(2);
  });

  it('rejects a subtask of another task, an unknown task and a deleted task without writing anything', () => {
    const { project, task, actor } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'U', subtasks: [{ title: 'S2' }] });
    const input = {
      kind: 'lint' as const,
      status: 'passed' as const,
      command: 'pnpm lint',
      retriedPass: [{ file: 'f', name: 'n' }],
    };
    expect(() => svc.checks.report(task.id, { ...input, subtaskId: other.subtasks[0]!.id }, actor)).toThrow(
      NotFoundError,
    );
    expect(() => svc.checks.report('nope', input, actor)).toThrow(NotFoundError);
    svc.tasks.delete(task.id, actor);
    expect(() => svc.checks.report(task.id, input, actor)).toThrow(NotFoundError);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM task_checks').get()).toEqual({ n: 0 });
    expect(svc.checks.listFlaky(project.id)).toEqual([]);
  });
});

describe('DoD auto-confirm from reported checks', () => {
  const dodSetup = () => {
    const s = setup();
    const project = svc.projects.update(s.project.id, {
      definitionOfDone: ['Typecheck and related tests green', 'Docs updated'],
    });
    const [greenItem, docsItem] = project.definitionOfDone;
    return { ...s, greenItem: greenItem!, docsItem: docsItem! };
  };
  const report = (
    taskId: string,
    kind: 'test' | 'typecheck',
    status: 'passed' | 'failed',
    actor: { agentId: string },
  ) => svc.checks.report(taskId, { kind, status, command: kind }, actor);
  const confirmedIds = (check: DodCheck | null) => check?.items.filter((i) => i.confirmed).map((i) => i.id) ?? [];

  it('confirms the tests-green item when the newest test and typecheck checks passed', () => {
    const { task, actor, greenItem, docsItem } = dodSetup();
    report(task.id, 'test', 'failed', actor);
    report(task.id, 'test', 'passed', actor);
    report(task.id, 'typecheck', 'passed', actor);
    svc.tasks.update(task.id, { status: 'done', dodConfirmed: [docsItem.id] }, actor);
    const detail = svc.tasks.mustGet(task.id);
    expect(confirmedIds(detail.dodCheck).sort()).toEqual([greenItem.id, docsItem.id].sort());
    const changed = svc.activity.listForTask(task.id, 20).find((a) => a.type === 'task.status_changed');
    expect(changed?.payload.dodAutoConfirmed).toEqual([greenItem.id]);
  });

  it('never confirms when a check is missing or the newest one failed', () => {
    const { project, actor, greenItem } = dodSetup();
    const missing = svc.tasks.create({ projectId: project.id, title: 'missing typecheck' });
    report(missing.id, 'test', 'passed', actor);
    svc.tasks.update(missing.id, { status: 'done' }, actor);
    expect(confirmedIds(svc.tasks.mustGet(missing.id).dodCheck)).toEqual([]);

    const failed = svc.tasks.create({ projectId: project.id, title: 'failed test' });
    report(failed.id, 'test', 'passed', actor);
    report(failed.id, 'typecheck', 'passed', actor);
    report(failed.id, 'test', 'failed', actor);
    svc.tasks.update(failed.id, { status: 'done' }, actor);
    expect(confirmedIds(svc.tasks.mustGet(failed.id).dodCheck)).not.toContain(greenItem.id);
    const changed = svc.activity.listForTask(failed.id, 20).find((a) => a.type === 'task.status_changed');
    expect(changed?.payload.dodAutoConfirmed).toBeUndefined();
  });
});

describe('checks REST', () => {
  it('POST /api/tasks/:id/checks (agent header) -> 201; GET lists; project flaky-tests; 404 / 400', async () => {
    const { agent, project, task } = setup();
    const res = await app.request(`/api/tasks/${task.id}/checks`, {
      method: 'POST',
      headers: { host: 'localhost:4000', 'content-type': 'application/json', 'x-awm-agent-id': agent.id },
      body: JSON.stringify(vitestRun),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { check: TaskCheck; flaky: FlakyTest[] };
    expect(body.check.agentId).toBe(agent.id);
    expect(body.flaky).toHaveLength(1);

    const list = await app.request(`/api/tasks/${task.id}/checks`, { headers: { host: 'localhost:4000' } });
    expect(list.status).toBe(200);
    expect(((await list.json()) as TaskCheck[]).map((c) => c.id)).toEqual([body.check.id]);

    const flaky = await app.request(`/api/projects/${project.id}/flaky-tests?limit=10`, {
      headers: { host: 'localhost:4000' },
    });
    expect(flaky.status).toBe(200);
    expect(((await flaky.json()) as FlakyTest[]).map((f) => f.name)).toEqual(['b > timing']);

    const bad = await app.request(`/api/tasks/${task.id}/checks`, {
      method: 'POST',
      headers: { host: 'localhost:4000', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'nope', status: 'passed', command: 'x' }),
    });
    expect(bad.status).toBe(400);
    const missing = await app.request('/api/tasks/nope/checks', {
      method: 'POST',
      headers: { host: 'localhost:4000', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'lint', status: 'passed', command: 'x' }),
    });
    expect(missing.status).toBe(404);
  });
});
