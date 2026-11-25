import { CreateAppTypeInput, MAX_APP_TYPES_PER_PROJECT, type ServerEvent, TaskFilterSchema } from '@awm/shared';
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
  return { agent, project, actor: { agentId: agent.id } };
};
const typeActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type.startsWith('app_type.'))
    .map((a) => [a.type, a.payload]);
const appTypeOf = (id: string) => svc.tasks.get(id)?.appType ?? null;

describe('app types service', () => {
  it('creates with the first unused colour, unique case-insensitively, lists with direct counts', () => {
    const { project, actor } = setup();
    const ui = svc.appTypes.create(project.id, { name: 'UI' }, actor);
    const server = svc.appTypes.create(project.id, { name: 'Server', color: 'blue' });
    expect([ui.color, server.color]).toEqual(['gray', 'blue']);
    expect(() => svc.appTypes.create(project.id, { name: 'ui' })).toThrow(
      new ConflictError('App type name already exists: ui'),
    );
    svc.tasks.create({ projectId: project.id, title: 'T', appType: 'ui' });
    svc.milestones.create(project.id, { name: 'M1', appTypeId: server.id });
    expect(svc.appTypes.list(project.id).map((t) => [t.name, t.taskCount, t.milestoneCount])).toEqual([
      ['Server', 0, 1],
      ['UI', 1, 0],
    ]);
    expect(typeActivity(project.id)).toContainEqual(['app_type.created', { name: 'UI', color: 'gray' }]);
    expect(events).toContainEqual({ type: 'app_type.changed', projectId: project.id });
    expect(CreateAppTypeInput.safeParse({ name: 'None' }).success).toBe(false);
  });

  it(`caps a project at ${MAX_APP_TYPES_PER_PROJECT} app types`, () => {
    const { project } = setup();
    for (let i = 0; i < MAX_APP_TYPES_PER_PROJECT; i++) svc.appTypes.create(project.id, { name: `t${i}` });
    expect(() => svc.appTypes.create(project.id, { name: 'one more' })).toThrow(ConflictError);
  });

  it('update diffs name / colour (no-op writes nothing); upsertByName keeps the colour; delete detaches', () => {
    const { project } = setup();
    const ui = svc.appTypes.create(project.id, { name: 'UI', color: 'red' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', appTypeId: ui.id });
    const m = svc.milestones.create(project.id, { name: 'M', appType: 'UI' });
    events.length = 0;
    expect(svc.appTypes.update(ui.id, { name: 'UI', color: 'red' })).toEqual(ui);
    expect(events).toEqual([]);
    svc.appTypes.update(ui.id, { name: 'Web' });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'app_type.changed', projectId: project.id },
        { type: 'task.changed', projectId: project.id },
      ]),
    );
    const { appType, created } = svc.appTypes.upsertByName({ projectId: project.id, name: 'web' });
    expect([appType.name, appType.color, created]).toEqual(['Web', 'red', false]);
    expect(svc.appTypes.upsertByName({ projectId: project.id, name: 'CLI' }).created).toBe(true);
    svc.appTypes.deleteByName(project.id, 'WEB');
    expect(svc.tasks.get(t.id)?.appTypeId).toBeNull();
    expect(svc.milestones.get(m.id)?.appTypeId).toBeNull();
    expect(typeActivity(project.id)[0]).toEqual([
      'app_type.deleted',
      { name: 'Web', appTypeId: ui.id, detachedTasks: 1, detachedMilestones: 1 },
    ]);
    expect(() => svc.appTypes.deleteByName(project.id, 'nope')).toThrow('App type not found: nope (available: CLI)');
  });

  it('unknown name / id and another project type fail on tasks', () => {
    const { project } = setup();
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    const foreign = svc.appTypes.create(other.id, { name: 'X' });
    expect(() => svc.tasks.create({ projectId: project.id, title: 'T', appType: 'nope' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'T', appTypeId: foreign.id })).toThrow(ConflictError);
  });
});

describe('effective app type', () => {
  it('resolves own > nearest epic > milestone, on read, without copying', () => {
    const { project } = setup();
    const ui = svc.appTypes.create(project.id, { name: 'UI' });
    const server = svc.appTypes.create(project.id, { name: 'Server' });
    const cli = svc.appTypes.create(project.id, { name: 'CLI' });
    const m = svc.milestones.create(project.id, { name: 'M', appType: 'Server' });
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic', appType: 'UI' });
    const mid = svc.tasks.create({ projectId: project.id, title: 'Mid', parentId: epic.id });
    const leaf = svc.tasks.create({ projectId: project.id, title: 'Leaf', parentId: mid.id, milestoneId: m.id });
    const inMs = svc.tasks.create({ projectId: project.id, title: 'InMs', milestoneId: m.id });
    const own = svc.tasks.create({ projectId: project.id, title: 'Own', milestoneId: m.id, appType: 'cli' });
    const plain = svc.tasks.create({ projectId: project.id, title: 'Plain' });
    const ref = (t: { id: string; name: string; color: string }, inheritedFrom: string | null) => ({
      id: t.id,
      name: t.name,
      color: t.color,
      inheritedFrom,
    });
    expect(appTypeOf(epic.id)).toEqual(ref(ui, null));
    expect(appTypeOf(leaf.id)).toEqual(ref(ui, 'epic')); // nested: the grand-parent's, before the milestone's
    expect(appTypeOf(inMs.id)).toEqual(ref(server, 'milestone'));
    expect(appTypeOf(own.id)).toEqual(ref(cli, null));
    expect(appTypeOf(plain.id)).toBeNull();
    expect(svc.tasks.get(leaf.id)?.appTypeId).toBeNull();

    // The nearer typed ancestor wins.
    svc.tasks.update(mid.id, { appType: 'cli' });
    expect(appTypeOf(leaf.id)).toEqual(ref(cli, 'epic'));
    // Clearing the epics falls back to the milestone; moving out of the milestone drops it.
    svc.tasks.update(mid.id, { appTypeId: null });
    svc.tasks.update(epic.id, { appType: null });
    expect(appTypeOf(leaf.id)).toEqual(ref(server, 'milestone'));
    svc.tasks.update(leaf.id, { milestoneId: null });
    expect(appTypeOf(leaf.id)).toBeNull();
    // Changing the milestone's type applies to its untyped tasks with no backfill.
    events.length = 0;
    svc.milestones.update(m.id, { appType: 'UI' });
    expect(appTypeOf(inMs.id)).toEqual(ref(ui, 'milestone'));
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id });
    // A trashed epic passes nothing down.
    svc.tasks.update(epic.id, { appType: 'Server' });
    expect(appTypeOf(leaf.id)).toEqual(ref(server, 'epic'));
    svc.tasks.delete(epic.id);
    svc.tasks.restore(leaf.id);
    expect(appTypeOf(leaf.id)).toBeNull();
  });

  it('task lists carry appType; the appType filter matches the effective type; update records the move', () => {
    const { project } = setup();
    const ui = svc.appTypes.create(project.id, { name: 'UI' });
    const server = svc.appTypes.create(project.id, { name: 'Server' });
    const m = svc.milestones.create(project.id, { name: 'M', appTypeId: server.id });
    const a = svc.tasks.create({ projectId: project.id, title: 'A', appType: 'UI' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B', parentId: a.id });
    const c = svc.tasks.create({ projectId: project.id, title: 'C', milestoneId: m.id });
    const d = svc.tasks.create({ projectId: project.id, title: 'D' });
    const titles = (q: Record<string, string>) =>
      svc.tasks.list(project.id, TaskFilterSchema.parse(q)).map((t) => t.title);
    expect(svc.tasks.list(project.id).map((t) => [t.title, t.appType?.name ?? null, t.appType?.inheritedFrom])).toEqual(
      [
        ['A', 'UI', null],
        ['B', 'UI', 'epic'],
        ['C', 'Server', 'milestone'],
        ['D', null, undefined],
      ],
    );
    expect(titles({ appType: ui.id })).toEqual(['A', 'B']);
    expect(titles({ appType: `${ui.id},${server.id}` })).toEqual(['A', 'B', 'C']);
    expect(titles({ appType: 'none' })).toEqual(['D']);
    svc.tasks.update(d.id, { appType: 'Server' });
    const row = svc.activity.listForProject(project.id, 5).find((x) => x.type === 'task.updated');
    expect(row?.payload).toMatchObject({ changed: ['appTypeId'], appTypeId: { from: null, to: server.id } });
    expect([b.id, c.id]).toHaveLength(2);
  });

  it('clone keeps the own type; a template type applies unless an explicit one is given', () => {
    const { project } = setup();
    svc.appTypes.create(project.id, { name: 'UI' });
    const server = svc.appTypes.create(project.id, { name: 'Server' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', appType: 'UI' });
    expect(svc.tasks.clone(t.id).appType?.name).toBe('UI');
    const tpl = svc.templates.create(project.id, { name: 'tpl', subtasks: ['s'], appType: 'server' });
    expect(tpl.appType).toBe('Server');
    expect(svc.tasks.create({ projectId: project.id, title: 'X', template: 'tpl' }).appTypeId).toBe(server.id);
    expect(svc.tasks.create({ projectId: project.id, title: 'Y', template: 'tpl', appType: 'UI' }).appType?.name).toBe(
      'UI',
    );
    expect(svc.templates.update(tpl.id, { appType: null }).appType).toBeNull();
  });
});
