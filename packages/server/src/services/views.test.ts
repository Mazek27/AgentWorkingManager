import { MAX_VIEWS_PER_PROJECT, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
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
  events.length = 0;
  return { project, actor: { agentId: agent.id } };
};
const viewActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type.startsWith('view.'))
    .map((a) => [a.type, a.taskId, a.payload]);
const changed = () => events.filter((e) => e.type === 'view.changed');

describe('views service', () => {
  it('creates views listed by name; names unique case-insensitively; activity + view.changed', () => {
    const { project, actor } = setup();
    const b = svc.views.create(
      project.id,
      { name: 'bugs', tab: 'list', query: { priority: 'p0,p1', sort: 'priority' } },
      actor,
    );
    expect(b).toMatchObject({
      projectId: project.id,
      name: 'bugs',
      tab: 'list',
      query: { priority: 'p0,p1', sort: 'priority' },
      isDefault: false,
    });
    svc.views.create(project.id, { name: 'Alpha', tab: 'board', query: {} });
    expect(svc.views.list(project.id).map((v) => v.name)).toEqual(['Alpha', 'bugs']);
    expect(() => svc.views.create(project.id, { name: 'BUGS', tab: 'board', query: {} })).toThrow(
      new ConflictError('View name already exists: BUGS'),
    );
    expect(changed()).toEqual([
      { type: 'view.changed', projectId: project.id },
      { type: 'view.changed', projectId: project.id },
    ]);
    expect(viewActivity(project.id)).toContainEqual([
      'view.created',
      null,
      { name: 'bugs', tab: 'list', isDefault: false },
    ]);
    expect(() => svc.views.list('nope')).toThrow(NotFoundError);
    expect(() => svc.views.create('nope', { name: 'x', tab: 'board', query: {} })).toThrow(NotFoundError);
  });

  it('caps views per project', () => {
    const { project } = setup();
    for (let i = 0; i < MAX_VIEWS_PER_PROJECT; i++)
      svc.views.create(project.id, { name: `v${i}`, tab: 'board', query: {} });
    expect(() => svc.views.create(project.id, { name: 'one more', tab: 'board', query: {} })).toThrow(
      new ConflictError(`Too many views in the project (max ${MAX_VIEWS_PER_PROJECT})`),
    );
  });

  it('keeps at most one default per project (create and update clear the old one)', () => {
    const { project } = setup();
    const a = svc.views.create(project.id, { name: 'a', tab: 'board', query: {}, isDefault: true });
    const b = svc.views.create(project.id, { name: 'b', tab: 'board', query: {}, isDefault: true });
    const defaults = () =>
      svc.views
        .list(project.id)
        .filter((v) => v.isDefault)
        .map((v) => v.name);
    expect(defaults()).toEqual(['b']);
    svc.views.update(project.id, a.id, { isDefault: true });
    expect(defaults()).toEqual(['a']);
    svc.views.update(project.id, a.id, { isDefault: false });
    expect(defaults()).toEqual([]);
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    svc.views.create(other.id, { name: 'a', tab: 'list', query: {}, isDefault: true });
    svc.views.update(project.id, b.id, { isDefault: true });
    expect(defaults()).toEqual(['b']);
    expect(svc.views.list(other.id).map((v) => v.isDefault)).toEqual([true]);
  });

  it('updates name / tab / query / isDefault with a diff; a no-op writes nothing', () => {
    const { project, actor } = setup();
    const v = svc.views.create(project.id, { name: 'a', tab: 'board', query: { q: 'x', agent: 'me' } });
    const taken = svc.views.create(project.id, { name: 'b', tab: 'board', query: {} });
    events.length = 0;
    const before = viewActivity(project.id).length;
    const same = svc.views.update(
      project.id,
      v.id,
      { name: 'a', tab: 'board', query: { agent: 'me', q: 'x' }, isDefault: false },
      actor,
    );
    expect(same).toEqual(v);
    expect(events).toEqual([]);
    expect(viewActivity(project.id)).toHaveLength(before);

    const up = svc.views.update(
      project.id,
      v.id,
      { name: 'A2', tab: 'list', query: { q: 'y' }, isDefault: true },
      actor,
    );
    expect(up).toMatchObject({ name: 'A2', tab: 'list', query: { q: 'y' }, isDefault: true });
    expect(viewActivity(project.id)).toContainEqual([
      'view.updated',
      null,
      { name: 'A2', changed: ['name', 'tab', 'query', 'isDefault'] },
    ]);
    expect(changed()).toHaveLength(1);
    expect(() => svc.views.update(project.id, v.id, { name: taken.name.toUpperCase() })).toThrow(ConflictError);
    // renaming to its own name in another case is allowed
    expect(svc.views.update(project.id, v.id, { name: 'a2' }).name).toBe('a2');
  });

  it("deletes with activity; another project's or unknown view is NotFound", () => {
    const { project, actor } = setup();
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    const v = svc.views.create(project.id, { name: 'a', tab: 'board', query: {} });
    expect(() => svc.views.update(other.id, v.id, { name: 'z' })).toThrow(NotFoundError);
    expect(() => svc.views.delete(other.id, v.id)).toThrow(NotFoundError);
    expect(() => svc.views.delete(project.id, 'nope')).toThrow(NotFoundError);
    events.length = 0;
    svc.views.delete(project.id, v.id, actor);
    expect(svc.views.list(project.id)).toEqual([]);
    expect(changed()).toHaveLength(1);
    expect(viewActivity(project.id)).toContainEqual(['view.deleted', null, { name: 'a' }]);
  });
});
