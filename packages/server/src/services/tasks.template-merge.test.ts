import { MAX_CRITERIA_PER_TASK } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus(), { schedules: { clock: () => new Date('2026-10-09T10:00:00.000Z') } });
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  svc.templates.create(project.id, {
    name: 'bug',
    subtasks: ['Reproduce', 'Fix'],
    taskDescription: '## Repro steps',
    criteria: ['Regression test added', 'Changelog updated'],
    priority: 'p1',
    estimate: 'M',
  });
  return { project, actor: { agentId: agent.id } };
};
const textsOf = (taskId: string) => svc.tasks.mustGet(taskId).criteria.map((c) => c.text);
const createdPayload = (taskId: string) =>
  svc.activity.listForTask(taskId, 50).find((a) => a.type === 'task.created')?.payload;
const taskCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
const criteriaCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM task_criteria').get() as { n: number }).n;

describe('template description, priority and estimate', () => {
  it('fills the fields the input leaves out', () => {
    const { project, actor } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'Crash', template: 'bug' }, actor);
    expect(t).toMatchObject({ description: '## Repro steps', priority: 'p1', estimate: 'M' });
    expect(t.subtasks.map((s) => s.title)).toEqual(['Reproduce', 'Fix']);
    expect(createdPayload(t.id)).toMatchObject({ priority: 'p1', estimate: 'M', template: 'bug', criteriaCount: 2 });
  });

  it("the task's own values win (an empty description counts as given, no append)", () => {
    const { project, actor } = setup();
    const own = svc.tasks.create(
      { projectId: project.id, title: 'A', template: 'bug', description: 'Mine', priority: 'p3', estimate: 30 },
      actor,
    );
    expect(own).toMatchObject({ description: 'Mine', priority: 'p3', estimate: 30 });
    expect(createdPayload(own.id)).toMatchObject({ priority: 'p3', estimate: 30 });
    const empty = svc.tasks.create({ projectId: project.id, title: 'B', template: 'bug', description: '' }, actor);
    expect(empty.description).toBe('');
  });

  it('template steps copy their estimate and model into the subtasks, after the explicit ones', () => {
    const { project, actor } = setup();
    svc.templates.create(project.id, {
      name: 'rich',
      subtasks: [{ title: 'Design', estimate: 'S', model: 'opus' }, 'Ship', { title: 'Test', model: 'haiku' }],
    });
    const t = svc.tasks.create(
      {
        projectId: project.id,
        title: 'R',
        template: 'rich',
        subtasks: [{ title: 'Own', estimate: 15, model: 'sonnet' }],
      },
      actor,
    );
    expect(t.subtasks.map(({ title, estimate, model }) => ({ title, estimate, model }))).toEqual([
      { title: 'Own', estimate: 15, model: 'sonnet' },
      { title: 'Design', estimate: 'S', model: 'opus' },
      { title: 'Ship', estimate: null, model: null },
      { title: 'Test', estimate: null, model: 'haiku' },
    ]);
  });

  it('a template without the fields keeps the defaults', () => {
    const { project, actor } = setup();
    svc.templates.create(project.id, { name: 'plain', subtasks: ['Do'] });
    const t = svc.tasks.create({ projectId: project.id, title: 'P', template: 'plain' }, actor);
    expect(t).toMatchObject({ description: null, priority: 'p2', estimate: null });
    expect(t.criteria).toEqual([]);
    expect(createdPayload(t.id)).not.toHaveProperty('estimate');
    expect(createdPayload(t.id)).not.toHaveProperty('criteriaCount');
  });
});

describe('template criteria', () => {
  it('appends the template criteria after the explicit ones, unticked; criteriaCount counts both', () => {
    const { project, actor } = setup();
    const t = svc.tasks.create(
      { projectId: project.id, title: 'C', template: 'bug', criteria: ['Works on mobile'] },
      actor,
    );
    expect(t.criteria.map((c) => [c.text, c.done, c.position])).toEqual([
      ['Works on mobile', false, 1],
      ['Regression test added', false, 2],
      ['Changelog updated', false, 3],
    ]);
    expect(createdPayload(t.id)).toMatchObject({ criteriaCount: 3 });
  });

  it('skips template criteria already given (trimmed, case-insensitive, first spelling kept); explicit duplicates stay', () => {
    const { project, actor } = setup();
    const t = svc.tasks.create(
      { projectId: project.id, title: 'D', template: 'bug', criteria: ['REGRESSION TEST ADDED', 'Same', 'Same'] },
      actor,
    );
    expect(textsOf(t.id)).toEqual(['REGRESSION TEST ADDED', 'Same', 'Same', 'Changelog updated']);
    svc.templates.create(project.id, { name: 'dup', subtasks: [], criteria: ['Docs', 'docs'] });
    const u = svc.tasks.create({ projectId: project.id, title: 'E', template: 'dup', criteria: ['x'] }, actor);
    expect(textsOf(u.id)).toEqual(['x', 'Docs']);
  });

  it('rejects more than MAX_CRITERIA_PER_TASK including the template criteria, writing nothing', () => {
    const { project, actor } = setup();
    const before = { tasks: taskCount(), criteria: criteriaCount() };
    const many = Array.from({ length: MAX_CRITERIA_PER_TASK - 1 }, (_, i) => `c${i}`);
    const create = () =>
      svc.tasks.create({ projectId: project.id, title: 'F', template: 'bug', criteria: many }, actor);
    expect(create).toThrow(ConflictError);
    expect(create).toThrow(`Too many acceptance criteria (max ${MAX_CRITERIA_PER_TASK}) including the template's`);
    expect({ tasks: taskCount(), criteria: criteriaCount() }).toEqual(before);
    // A duplicate of a template criterion does not count twice.
    const ok = svc.tasks.create(
      { projectId: project.id, title: 'G', template: 'bug', criteria: [...many.slice(1), 'changelog updated'] },
      actor,
    );
    expect(textsOf(ok.id)).toHaveLength(MAX_CRITERIA_PER_TASK);
  });

  it('the requireCriteria gate sees the template criteria', () => {
    const { project, actor } = setup();
    svc.projects.update(project.id, { requireCriteria: true });
    const before = taskCount();
    expect(() =>
      svc.tasks.create({ projectId: project.id, title: 'H', template: 'bug', status: 'done' }, actor),
    ).toThrow(/requires acceptance criteria: 2\/2 not ticked/);
    expect(() =>
      svc.tasks.createMany(
        { projectId: project.id, tasks: [{ title: 'I', template: 'bug', status: 'in_review' }] },
        actor,
      ),
    ).toThrow(ConflictError);
    expect(taskCount()).toBe(before);
    // A human (no agent actor) passes, as before.
    expect(svc.tasks.create({ projectId: project.id, title: 'J', template: 'bug', status: 'done' }).status).toBe(
      'done',
    );
  });
});

describe('template merge on other create paths', () => {
  it('bulk create merges every field per item; the cap rolls back the whole batch', () => {
    const { project, actor } = setup();
    const { tasks } = svc.tasks.createMany(
      {
        projectId: project.id,
        tasks: [
          { title: 'A', template: 'bug' },
          { title: 'B', template: 'bug', description: 'Own', priority: 'p0', criteria: ['Own one'] },
        ],
      },
      actor,
    );
    const [a, b] = tasks.map((t) => svc.tasks.mustGet(t.id));
    expect(a).toMatchObject({ description: '## Repro steps', priority: 'p1', estimate: 'M' });
    expect(a!.criteria.map((c) => c.text)).toEqual(['Regression test added', 'Changelog updated']);
    expect(b).toMatchObject({ description: 'Own', priority: 'p0', estimate: 'M' });
    expect(b!.criteria.map((c) => c.text)).toEqual(['Own one', 'Regression test added', 'Changelog updated']);

    const before = { tasks: taskCount(), criteria: criteriaCount() };
    const many = Array.from({ length: MAX_CRITERIA_PER_TASK }, (_, i) => `c${i}`);
    expect(() =>
      svc.tasks.createMany(
        { projectId: project.id, tasks: [{ title: 'ok' }, { title: 'over', template: 'bug', criteria: many }] },
        actor,
      ),
    ).toThrow(ConflictError);
    expect({ tasks: taskCount(), criteria: criteriaCount() }).toEqual(before);
  });

  it("a schedule run inherits the template's fields; the schedule's description still wins", () => {
    const { project, actor } = setup();
    svc.schedules.create(project.id, { name: 'Weekly', cron: '@daily', title: 'Triage', template: 'bug' }, actor);
    const run = svc.schedules.runNowByName(project.id, 'Weekly', actor);
    expect(svc.tasks.mustGet(run.taskId)).toMatchObject({
      description: '## Repro steps',
      priority: 'p1',
      estimate: 'M',
    });
    expect(textsOf(run.taskId)).toEqual(['Regression test added', 'Changelog updated']);

    svc.schedules.create(
      project.id,
      { name: 'Own', cron: '@daily', title: 'Own', description: 'Schedule text', template: 'bug' },
      actor,
    );
    const own = svc.schedules.runNowByName(project.id, 'Own', actor);
    expect(svc.tasks.mustGet(own.taskId).description).toBe('Schedule text');
  });

  it('clone copies the original and adds nothing from its template', () => {
    const { project, actor } = setup();
    const t = svc.tasks.create(
      { projectId: project.id, title: 'Orig', template: 'bug', description: 'Mine', priority: 'p3', criteria: ['Own'] },
      actor,
    );
    svc.tasks.update(t.id, { estimate: null }, actor);
    const copy = svc.tasks.clone(t.id, {}, actor);
    expect(copy).toMatchObject({ description: 'Mine', priority: 'p3', estimate: null });
    expect(copy.criteria.map((c) => c.text)).toEqual(['Own', 'Regression test added', 'Changelog updated']);
    expect(copy.subtasks.map((s) => s.title)).toEqual(['Reproduce', 'Fix']);
    expect(createdPayload(copy.id)).not.toHaveProperty('template');
  });
});

describe('template params and verification on create', () => {
  const setupRelease = () => {
    const ctx = setup();
    svc.templates.create(ctx.project.id, {
      name: 'release',
      subtasks: [{ title: 'Tag {{version}} on {{ branch }}', model: 'opus' }, 'Publish {{version}}'],
      taskDescription: 'Ship {{version}}',
      criteria: ['Changelog lists {{version}}'],
      params: [
        { name: 'version', description: 'Release version', required: true },
        { name: 'branch', default: 'main', required: false },
      ],
      verification: ['{{version}} on the board', 'Health ok'],
    });
    return ctx;
  };

  it('substitutes {{name}} in steps, description and criteria; verification steps come last', () => {
    const { project, actor } = setupRelease();
    const t = svc.tasks.create(
      {
        projectId: project.id,
        title: 'Release',
        template: 'release',
        templateParams: { version: '2.0' },
        subtasks: ['Own step'],
        criteria: ['Own criterion'],
      },
      actor,
    );
    expect(t.description).toBe('Ship 2.0');
    expect(textsOf(t.id)).toEqual(['Own criterion', 'Changelog lists 2.0']);
    expect(t.subtasks.map(({ title, estimate, model }) => ({ title, estimate, model }))).toEqual([
      { title: 'Own step', estimate: null, model: null },
      { title: 'Tag 2.0 on main', estimate: null, model: 'opus' },
      { title: 'Publish 2.0', estimate: null, model: null },
      { title: 'Verify: 2.0 on the board', estimate: null, model: null },
      { title: 'Verify: Health ok', estimate: null, model: null },
    ]);
    expect(createdPayload(t.id)).toMatchObject({ subtaskCount: 5, template: 'release' });
  });

  it('a missing required param fails (listing the params) and writes nothing; create_tasks too', () => {
    const { project, actor } = setupRelease();
    const before = taskCount();
    const msg =
      'Template "release" is missing required parameter(s): version. Parameters: version (required) - Release version; branch (default "main")';
    expect(() => svc.tasks.create({ projectId: project.id, title: 'R', template: 'release' }, actor)).toThrow(msg);
    expect(() =>
      svc.tasks.createMany(
        {
          projectId: project.id,
          tasks: [
            { title: 'ok', template: 'release', templateParams: { version: '1' } },
            { title: 'bad', template: 'release' },
          ],
        },
        actor,
      ),
    ).toThrow(InvalidInputError);
    expect(taskCount()).toBe(before);
    const bulk = svc.tasks.createMany(
      { projectId: project.id, tasks: [{ title: 'ok', template: 'release', templateParams: { version: '3' } }] },
      actor,
    );
    expect(bulk.tasks).toHaveLength(1);
    expect(taskCount()).toBe(before + 1);
  });

  it('templateParams without a template is an InvalidInputError', () => {
    const { project, actor } = setupRelease();
    expect(() =>
      svc.tasks.create({ projectId: project.id, title: 'X', templateParams: { version: '1' } }, actor),
    ).toThrow('templateParams needs template');
  });

  it('a schedule on a template with a required param records the failure like other run errors', () => {
    const { project } = setupRelease();
    const s = svc.schedules.create(project.id, { name: 'rel', cron: '0 8 * * *', title: 'R', template: 'release' });
    const { created, failed } = svc.schedules.runDue(new Date('2026-10-10T10:00:00.000Z'));
    expect(created).toEqual([]);
    expect(failed).toMatchObject([{ scheduleId: s.id }]);
    expect(svc.schedules.mustGet(s.id)).toMatchObject({ consecutiveFailures: 1 });
    expect(svc.schedules.mustGet(s.id).lastError).toContain('missing required parameter(s): version');
  });
});
