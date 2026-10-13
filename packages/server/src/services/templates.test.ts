import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@awm/shared';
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
    const u = svc.templates.update(t.id, { taskDescription: 'D', criteria: ['x'], priority: 'p0', estimate: 90 }, actor);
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
    const cleared = svc.templates.update(t.id, { taskDescription: null, criteria: [], priority: null, estimate: null }, actor);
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
      { projectId: project.id, name: 'u', subtasks: ['a'], taskDescription: null, priority: null, estimate: 'L', criteria: ['c'] },
      actor,
    );
    expect(made.created).toBe(true);
    expect(made.template).toMatchObject({ taskDescription: null, priority: null, estimate: 'L', criteria: ['c'] });
    svc.templates.update(made.template.id, { taskDescription: 'D', priority: 'p3' }, actor);

    const kept = svc.templates.upsertByName({ projectId: project.id, name: 'U', subtasks: ['b'] }, actor);
    expect(kept.created).toBe(false);
    expect(kept.template).toMatchObject({ subtasks: ['b'], taskDescription: 'D', priority: 'p3', estimate: 'L', criteria: ['c'] });

    const cleared = svc.templates.upsertByName(
      { projectId: project.id, name: 'u', subtasks: ['b'], taskDescription: null, priority: null, estimate: null, criteria: [] },
      actor,
    );
    expect(cleared.template).toMatchObject({ taskDescription: null, priority: null, estimate: null, criteria: [] });
  });
});
