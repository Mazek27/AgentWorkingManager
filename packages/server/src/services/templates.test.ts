import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { project, actor: { agentId: agent.id } };
};
const tplActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type.startsWith('template.'))
    .map((a) => [a.type, a.payload]);

describe('template task fields', () => {
  it('create stores all fields; defaults are null / []', () => {
    const { project, actor } = setup();
    const full = svc.templates.create(
      project.id,
      { name: 'full', subtasks: ['a'], taskDescription: 'Body', criteria: ['c1', 'c2'], priority: 'p1', estimate: 'M' },
      actor,
    );
    expect(full).toMatchObject({ taskDescription: 'Body', criteria: ['c1', 'c2'], priority: 'p1', estimate: 'M' });
    const bare = svc.templates.create(project.id, { name: 'bare', subtasks: ['a'] }, actor);
    expect(bare).toMatchObject({ taskDescription: null, criteria: [], priority: null, estimate: null });
    expect(svc.templates.mustGet(full.id)).toEqual(full);
    expect(svc.templates.list(project.id).find((t) => t.name === 'full')).toMatchObject({ criteria: ['c1', 'c2'] });
  });

  it('update sets each field and lists it in changed; numeric estimate works', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(project.id, { name: 't', subtasks: ['a'] }, actor);
    const u = svc.templates.update(
      t.id,
      { taskDescription: 'D', criteria: ['x'], priority: 'p0', estimate: 90 },
      actor,
    );
    expect(u).toMatchObject({ taskDescription: 'D', criteria: ['x'], priority: 'p0', estimate: 90 });
    const last = tplActivity(project.id)[0]!;
    expect(last[0]).toBe('template.updated');
    expect(last[1]).toEqual({ name: 't', changed: ['taskDescription', 'criteria', 'priority', 'estimate'] });
  });

  it('null clears taskDescription / priority / estimate; criteria [] clears; omitted keeps', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(
      project.id,
      { name: 't', subtasks: ['a'], taskDescription: 'D', criteria: ['x', 'y'], priority: 'p2', estimate: 'S' },
      actor,
    );
    expect(svc.templates.update(t.id, { description: 'only this' }, actor)).toMatchObject({
      taskDescription: 'D',
      criteria: ['x', 'y'],
      priority: 'p2',
      estimate: 'S',
    });
    const cleared = svc.templates.update(
      t.id,
      { taskDescription: null, criteria: [], priority: null, estimate: null },
      actor,
    );
    expect(cleared).toMatchObject({ taskDescription: null, criteria: [], priority: null, estimate: null });
  });

  it('criteria replace is order-sensitive', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(project.id, { name: 't', subtasks: ['a'], criteria: ['x', 'y'] }, actor);
    expect(svc.templates.update(t.id, { criteria: ['y', 'x'] }, actor).criteria).toEqual(['y', 'x']);
  });

  it('a no-op update records no activity and emits nothing', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(
      project.id,
      { name: 't', subtasks: ['a'], taskDescription: 'D', criteria: ['x'], priority: 'p1', estimate: 'M' },
      actor,
    );
    const before = tplActivity(project.id).length;
    events.length = 0;
    svc.templates.update(t.id, { taskDescription: 'D', criteria: ['x'], priority: 'p1', estimate: 'M' }, actor);
    expect(tplActivity(project.id)).toHaveLength(before);
    expect(events.filter((e) => e.type === 'template.changed')).toEqual([]);
  });

  it('upsertByName: omitted keeps, null clears, new template treats null as unset', () => {
    const { project, actor } = setup();
    const made = svc.templates.upsertByName(
      {
        projectId: project.id,
        name: 'u',
        subtasks: ['a'],
        taskDescription: null,
        priority: null,
        estimate: 'L',
        criteria: ['c'],
      },
      actor,
    );
    expect(made.created).toBe(true);
    expect(made.template).toMatchObject({ taskDescription: null, priority: null, estimate: 'L', criteria: ['c'] });
    svc.templates.update(made.template.id, { taskDescription: 'D', priority: 'p3' }, actor);

    const kept = svc.templates.upsertByName({ projectId: project.id, name: 'U', subtasks: ['b'] }, actor);
    expect(kept.created).toBe(false);
    expect(kept.template).toMatchObject({
      subtasks: ['b'],
      taskDescription: 'D',
      priority: 'p3',
      estimate: 'L',
      criteria: ['c'],
    });

    const cleared = svc.templates.upsertByName(
      {
        projectId: project.id,
        name: 'u',
        subtasks: ['b'],
        taskDescription: null,
        priority: null,
        estimate: null,
        criteria: [],
      },
      actor,
    );
    expect(cleared.template).toMatchObject({ taskDescription: null, priority: null, estimate: null, criteria: [] });
  });
});

describe('template steps (estimate and model)', () => {
  it('rich steps round-trip; string steps get null estimate / model; subtasks = titles', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(
      project.id,
      {
        name: 's',
        subtasks: ['Plan', { title: 'Build', estimate: 'M', model: 'sonnet' }, { title: 'Check', estimate: 30 }],
      },
      actor,
    );
    const steps = [
      { title: 'Plan', estimate: null, model: null },
      { title: 'Build', estimate: 'M', model: 'sonnet' },
      { title: 'Check', estimate: 30, model: null },
    ];
    expect(t.subtasks).toEqual(['Plan', 'Build', 'Check']);
    expect(t.steps).toEqual(steps);
    expect(svc.templates.mustGet(t.id)).toEqual(t);
    const row = sqlite.prepare('SELECT steps FROM task_templates WHERE id = ?').get(t.id) as { steps: string };
    expect(JSON.parse(row.steps)).toEqual(steps);
    // A stored step round-trips as input (null estimate / model accepted): no change.
    const before = tplActivity(project.id).length;
    svc.templates.update(t.id, { subtasks: t.steps }, actor);
    expect(tplActivity(project.id)).toHaveLength(before);
  });

  it('a model-only (or estimate-only) update is a change; activity lists subtasks', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(project.id, { name: 's', subtasks: ['a', 'b'] }, actor);
    events.length = 0;
    const u = svc.templates.update(t.id, { subtasks: ['a', { title: 'b', model: 'opus' }] }, actor);
    expect(u.steps[1]).toEqual({ title: 'b', estimate: null, model: 'opus' });
    expect(tplActivity(project.id)[0]).toEqual(['template.updated', { name: 's', changed: ['subtasks'] }]);
    expect(events.filter((e) => e.type === 'template.changed')).toHaveLength(1);
    const e = svc.templates.update(t.id, { subtasks: ['a', { title: 'b', model: 'opus', estimate: 'S' }] }, actor);
    expect(e.steps[1]).toEqual({ title: 'b', estimate: 'S', model: 'opus' });
    // Back to plain strings clears them.
    expect(svc.templates.update(t.id, { subtasks: ['a', 'b'] }, actor).steps[1]).toEqual({
      title: 'b',
      estimate: null,
      model: null,
    });
  });

  it('create and update write the steps column (the titles are derived)', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(project.id, { name: 's', subtasks: ['A', { title: 'B', model: 'opus' }] }, actor);
    const col = () =>
      (sqlite.prepare('SELECT steps FROM task_templates WHERE id = ?').get(t.id) as { steps: string }).steps;
    expect(JSON.parse(col())).toEqual([
      { title: 'A', estimate: null, model: null },
      { title: 'B', estimate: null, model: 'opus' },
    ]);
    expect(tplActivity(project.id).at(-1)).toEqual(['template.created', { name: 's', stepCount: 2 }]);
    const u = svc.templates.update(t.id, { subtasks: [{ title: 'C', estimate: 'S' }] }, actor);
    expect(JSON.parse(col())).toEqual([{ title: 'C', estimate: 'S', model: null }]);
    expect(u.subtasks).toEqual(['C']);
  });

  it('a template created without steps stores an empty array', () => {
    const { project, actor } = setup();
    const t = svc.templates.create(project.id, { name: 'e', subtasks: [] }, actor);
    expect(t.steps).toEqual([]);
    expect(t.subtasks).toEqual([]);
    expect((sqlite.prepare('SELECT steps FROM task_templates WHERE id = ?').get(t.id) as { steps: string }).steps).toBe(
      '[]',
    );
  });

  it('upsertByName stores rich steps', () => {
    const { project, actor } = setup();
    const { template } = svc.templates.upsertByName(
      { projectId: project.id, name: 'u', subtasks: [{ title: 'x', estimate: 'XL', model: 'haiku' }] },
      actor,
    );
    expect(template.steps).toEqual([{ title: 'x', estimate: 'XL', model: 'haiku' }]);
  });
});

describe('template params and verification', () => {
  it('roundtrips params and verification through create, update, list', () => {
    const { project, actor } = setup();
    const params = [
      { name: 'service', description: 'Service name', default: null, required: true },
      { name: 'env', default: 'prod', required: false },
    ];
    const t = svc.templates.create(
      project.id,
      { name: 'deploy', subtasks: ['Deploy {{service}}'], params, verification: ['Health check ok'] },
      actor,
    );
    expect(t.params).toEqual(params);
    expect(t.verification).toEqual(['Health check ok']);
    expect(svc.templates.list(project.id)[0]).toMatchObject({ params, verification: ['Health check ok'] });
    const bare = svc.templates.create(project.id, { name: 'bare', subtasks: ['a'] }, actor);
    expect(bare).toMatchObject({ params: [], verification: [] });
    const upd = svc.templates.update(t.id, { params: [], verification: ['x', 'y'] }, actor);
    expect(upd).toMatchObject({ params: [], verification: ['x', 'y'] });
  });
});
