import {
  CreateLabelInput,
  MAX_LABELS_PER_PROJECT,
  type ServerEvent,
  SetLabelInput,
  TaskFilterSchema,
  TaskPageQuerySchema,
  UpdateLabelInput,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { firstUnusedColor } from './labels.js';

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
const names = (list: { name: string }[]) => list.map((l) => l.name);
const labelActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type.startsWith('label.'))
    .map((a) => [a.type, a.payload]);
const backdate = (taskId: string) =>
  sqlite.prepare("UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(taskId);

describe('labels service', () => {
  it('creates labels with the first unused colour, unique case-insensitively, listed by name with live task counts', () => {
    const { project, actor } = setup();
    const bug = svc.labels.create(project.id, { name: 'bug' }, actor);
    const docs = svc.labels.create(project.id, { name: 'Docs', color: 'blue' });
    const api = svc.labels.create(project.id, { name: 'api' });
    expect([bug.color, docs.color, api.color]).toEqual(['gray', 'blue', 'red']);
    expect(() => svc.labels.create(project.id, { name: 'BUG' })).toThrow(
      new ConflictError('Label name already exists: BUG'),
    );
    const t = svc.tasks.create({ projectId: project.id, title: 'T', labels: ['BUG', 'api'] });
    const trashed = svc.tasks.create({ projectId: project.id, title: 'U', labels: ['bug'] });
    svc.tasks.delete(trashed.id);
    expect(svc.labels.list(project.id).map((l) => [l.name, l.taskCount])).toEqual([
      ['api', 1],
      ['bug', 1],
      ['Docs', 0],
    ]);
    expect(t.labels.map((l) => l.name)).toEqual(['api', 'bug']);
    expect(labelActivity(project.id).at(-1)).toEqual(['label.created', { name: 'bug', color: 'gray' }]);
    expect(events).toContainEqual({ type: 'label.changed', projectId: project.id });
    expect(svc.activity.listForProject(project.id, 50).find((a) => a.type === 'label.created')?.agentName).toBeNull();
    expect(() => svc.labels.list('nope')).toThrow(NotFoundError);
  });

  it('firstUnusedColor walks the palette and falls back to gray', () => {
    expect(firstUnusedColor([])).toBe('gray');
    expect(firstUnusedColor(['gray', 'red'])).toBe('orange');
    expect(
      firstUnusedColor([
        'gray',
        'red',
        'orange',
        'amber',
        'yellow',
        'lime',
        'green',
        'teal',
        'cyan',
        'blue',
        'violet',
        'pink',
      ]),
    ).toBe('gray');
  });

  it(`caps a project at ${MAX_LABELS_PER_PROJECT} labels`, () => {
    const { project } = setup();
    for (let i = 0; i < MAX_LABELS_PER_PROJECT; i++) svc.labels.create(project.id, { name: `l${i}` });
    expect(() => svc.labels.create(project.id, { name: 'one more' })).toThrow(
      new ConflictError(`Too many labels in the project (max ${MAX_LABELS_PER_PROJECT})`),
    );
    expect(() => svc.labels.upsertByName({ projectId: project.id, name: 'one more' })).toThrow(ConflictError);
  });

  it('update diffs name/colour, emits task.changed only when tasks carry the label; no-op writes nothing', () => {
    const { project, actor } = setup();
    const bug = svc.labels.create(project.id, { name: 'bug' });
    svc.labels.create(project.id, { name: 'docs' });
    events.length = 0;
    expect(svc.labels.update(bug.id, { name: 'bug', color: 'gray' }, actor)).toEqual(bug);
    expect(events).toEqual([]);
    svc.labels.update(bug.id, { color: 'red' }, actor);
    expect(events.map((e) => e.type)).not.toContain('task.changed');
    svc.tasks.create({ projectId: project.id, title: 'T', labels: ['bug'] });
    events.length = 0;
    const renamed = svc.labels.update(bug.id, { name: 'Defect' }, actor);
    expect(renamed).toMatchObject({ name: 'Defect', color: 'red' });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'label.changed', projectId: project.id },
        { type: 'task.changed', projectId: project.id },
      ]),
    );
    expect(labelActivity(project.id).slice(0, 2)).toEqual([
      ['label.updated', { name: 'Defect', changed: ['name'] }],
      ['label.updated', { name: 'bug', changed: ['color'] }],
    ]);
    expect(() => svc.labels.update(bug.id, { name: 'DOCS' })).toThrow(
      new ConflictError('Label name already exists: DOCS'),
    );
    expect(() => svc.labels.update('nope', { name: 'x' })).toThrow(NotFoundError);
  });

  it('upsertByName keeps the colour when omitted; delete detaches tasks and counts them', () => {
    const { project, actor } = setup();
    const created = svc.labels.upsertByName({ projectId: project.id, name: 'bug', color: 'pink' }, actor);
    expect(created).toMatchObject({ label: { name: 'bug', color: 'pink' }, created: true });
    expect(svc.labels.upsertByName({ projectId: project.id, name: 'BUG' }, actor)).toMatchObject({
      label: { name: 'bug', color: 'pink' },
      created: false,
    });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', labels: ['bug'] });
    const gone = svc.tasks.create({ projectId: project.id, title: 'U', labels: ['bug'] });
    svc.tasks.delete(gone.id);
    events.length = 0;
    expect(svc.labels.deleteByName(project.id, 'Bug', actor).name).toBe('bug');
    // Undo data (time travel): the label id and every task that lost it, the trashed one included.
    expect(labelActivity(project.id)[0]).toEqual([
      'label.deleted',
      { name: 'bug', detachedTasks: 1, labelId: created.label.id, taskIds: expect.arrayContaining([t.id, gone.id]) },
    ]);
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'label.changed', projectId: project.id },
        { type: 'task.changed', projectId: project.id },
      ]),
    );
    expect(svc.tasks.get(t.id)!.labels).toEqual([]);
    expect(sqlite.prepare('SELECT COUNT(*) FROM task_labels').pluck().get()).toBe(0);
    expect(() => svc.labels.deleteByName(project.id, 'bug')).toThrow('Label not found: bug (none defined)');
  });

  it('a trashed task keeps its labels and gets them back on restore', () => {
    const { project } = setup();
    svc.labels.create(project.id, { name: 'bug' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', labels: ['bug'] });
    svc.tasks.delete(t.id);
    expect(svc.tasks.trash(project.id).tasks[0]!.labels.map((l) => l.name)).toEqual(['bug']);
    expect(svc.tasks.restore(t.id).labels.map((l) => l.name)).toEqual(['bug']);
  });
});

describe('task labels', () => {
  it('create takes names (case-insensitive, deduped) or ids; names win; task.created lists the names', () => {
    const { project, actor } = setup();
    const bug = svc.labels.create(project.id, { name: 'bug' });
    const ui = svc.labels.create(project.id, { name: 'UI' });
    const a = svc.tasks.create(
      { projectId: project.id, title: 'A', labels: ['ui', 'BUG', 'bug'], labelIds: [ui.id] },
      actor,
    );
    expect(a.labels).toEqual([
      { id: bug.id, name: 'bug', color: bug.color },
      { id: ui.id, name: 'UI', color: ui.color },
    ]);
    expect(a.activity.find((x) => x.type === 'task.created')?.payload).toMatchObject({ labels: ['UI', 'bug'] });
    const b = svc.tasks.create({ projectId: project.id, title: 'B', labelIds: [ui.id] });
    expect(b.labels.map((l) => l.name)).toEqual(['UI']);
    const c = svc.tasks.create({ projectId: project.id, title: 'C' });
    expect(c.labels).toEqual([]);
    expect(c.activity.find((x) => x.type === 'task.created')?.payload).not.toHaveProperty('labels');
  });

  it('unknown name / id / other project fail before anything is written', () => {
    const { project } = setup();
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.labels.create(other.id, { name: 'foreign' });
    const create = (input: Record<string, unknown>) => () =>
      svc.tasks.create({ projectId: project.id, title: 'X', ...input });
    expect(create({ labels: ['nope'] })).toThrow('Label not found: nope (none defined)');
    svc.labels.create(project.id, { name: 'bug' });
    svc.labels.create(project.id, { name: 'api' });
    expect(create({ labels: ['bug', 'nope'] })).toThrow('Label not found: nope (available: api, bug)');
    expect(create({ labelIds: ['nope'] })).toThrow(new NotFoundError('Label', 'nope'));
    expect(create({ labelIds: [foreign.id] })).toThrow(new ConflictError('Label foreign belongs to another project'));
    expect(svc.tasks.list(project.id)).toEqual([]);
  });

  it('update replaces the set, [] clears, an equal set is a no-op; the diff goes into task.updated', () => {
    const { project, actor } = setup();
    const [bug, ui, api] = ['bug', 'UI', 'api'].map((name) => svc.labels.create(project.id, { name }));
    const t = svc.tasks.create({ projectId: project.id, title: 'T', labels: ['bug', 'ui'] });
    backdate(t.id);
    const updated = svc.tasks.update(t.id, { labels: ['API', 'bug'], title: 'T2' }, actor);
    expect(updated.labels.map((l) => l.id)).toEqual([api!.id, bug!.id]);
    expect(updated.updatedAt > '2000-01-01T00:00:00.000Z').toBe(true);
    // `before` = the undo data (time travel): the replaced title and label ids (sorted).
    expect(updated.activity.find((x) => x.type === 'task.updated')?.payload).toEqual({
      changed: ['title', 'labels'],
      labels: { added: ['api'], removed: ['UI'] },
      before: { title: 'T', labels: [bug!.id, ui!.id].sort() },
    });
    backdate(t.id);
    const before = svc.activity.listForTask(t.id, 100).length;
    events.length = 0;
    expect(svc.tasks.update(t.id, { labelIds: [bug!.id, api!.id] }).updatedAt).toBe('2000-01-01T00:00:00.000Z');
    expect(svc.activity.listForTask(t.id, 100)).toHaveLength(before);
    expect(events).toEqual([]);
    const cleared = svc.tasks.update(t.id, { labels: [] });
    expect(cleared.labels).toEqual([]);
    expect(cleared.activity.find((x) => x.type === 'task.updated')?.payload).toEqual({
      changed: ['labels'],
      labels: { added: [], removed: ['api', 'bug'] },
      before: { labels: [api!.id, bug!.id].sort() },
    });
    expect(() => svc.tasks.update(t.id, { labels: ['nope'] })).toThrow(
      'Label not found: nope (available: api, bug, UI)',
    );
    expect(svc.tasks.update(t.id, { labelIds: [ui!.id] }).labels.map((l) => l.name)).toEqual(['UI']);
  });

  it('createMany applies labels per item', () => {
    const { project } = setup();
    svc.labels.create(project.id, { name: 'bug' });
    const { tasks } = svc.tasks.createMany({
      projectId: project.id,
      tasks: [{ title: 'A', labels: ['bug'] }, { title: 'B' }],
    });
    expect(tasks.map((t) => svc.tasks.get(t.id)!.labels.map((l) => l.name))).toEqual([['bug'], []]);
  });
});

describe('template labels', () => {
  it('returns template labels sorted by name', () => {
    const { project } = setup();
    for (const name of ['ui', 'Bug', 'api']) svc.labels.create(project.id, { name });
    const tpl = svc.templates.create(project.id, {
      name: 'feature',
      subtasks: ['Build'],
      labels: ['ui', 'bug', 'api'],
    });
    expect(tpl.labels).toEqual(['api', 'Bug', 'ui']);
    expect(svc.templates.list(project.id)[0]!.labels).toEqual(['api', 'Bug', 'ui']);
  });

  it('validates names on save, exposes names, applies them on create (union, dedupe) and survives renames', () => {
    const { project, actor } = setup();
    expect(() => svc.templates.create(project.id, { name: 'bugfix', subtasks: ['Fix'], labels: ['bug'] })).toThrow(
      'Label not found: bug (none defined)',
    );
    const bug = svc.labels.create(project.id, { name: 'bug' });
    svc.labels.create(project.id, { name: 'urgent' });
    const tpl = svc.templates.create(project.id, { name: 'bugfix', subtasks: ['Fix'], labels: ['BUG', 'bug'] }, actor);
    expect(tpl.labels).toEqual(['bug']);
    expect(tpl).not.toHaveProperty('labelIds');
    const t = svc.tasks.create({ projectId: project.id, title: 'T', template: 'bugfix', labels: ['urgent', 'bug'] });
    expect(t.labels.map((l) => l.name)).toEqual(['bug', 'urgent']);
    expect(t.activity.find((x) => x.type === 'task.created')?.payload).toMatchObject({ labels: ['urgent', 'bug'] });
    svc.labels.update(bug.id, { name: 'Defect' });
    expect(svc.templates.list(project.id)[0]!.labels).toEqual(['Defect']);
    expect(
      svc.tasks.create({ projectId: project.id, title: 'U', template: 'bugfix' }).labels.map((l) => l.name),
    ).toEqual(['Defect']);
  });

  it('update replaces template labels (changed includes labels); deleted labels are skipped silently', () => {
    const { project } = setup();
    svc.labels.create(project.id, { name: 'bug' });
    const ui = svc.labels.create(project.id, { name: 'ui' });
    const tpl = svc.templates.create(project.id, { name: 'feature', subtasks: ['Build'], labels: ['bug'] });
    expect(svc.templates.update(tpl.id, { labels: ['bug'] }).labels).toEqual(['bug']);
    const updated = svc.templates.update(tpl.id, { labels: ['ui', 'bug'] });
    expect(updated.labels).toEqual(['bug', 'ui']);
    const acts = svc.activity.listForProject(project.id, 50).filter((a) => a.type === 'template.updated');
    expect(acts.map((a) => a.payload)).toEqual([{ name: 'feature', changed: ['labels'] }]);
    svc.labels.delete(ui.id);
    expect(svc.templates.mustGet(tpl.id).labels).toEqual(['bug']);
    expect(
      svc.tasks.create({ projectId: project.id, title: 'T', template: 'feature' }).labels.map((l) => l.name),
    ).toEqual(['bug']);
    expect(svc.templates.update(tpl.id, { labels: [] }).labels).toEqual([]);
    expect(
      svc.templates.upsertByName({ projectId: project.id, name: 'FEATURE', subtasks: ['Build'], labels: ['bug'] })
        .template.labels,
    ).toEqual(['bug']);
    expect(
      svc.templates.upsertByName({ projectId: project.id, name: 'feature', subtasks: ['Build'] }).template.labels,
    ).toEqual(['bug']);
  });

  it('a union over the per-task cap is a conflict', () => {
    const { project } = setup();
    const all = Array.from(
      { length: 11 },
      (_, i) => svc.labels.create(project.id, { name: `l${String(i).padStart(2, '0')}` }).name,
    );
    svc.templates.create(project.id, { name: 'many', subtasks: ['x'], labels: all.slice(0, 10) });
    expect(() => svc.tasks.create({ projectId: project.id, title: 'T', template: 'many', labels: [all[10]!] })).toThrow(
      new ConflictError('Too many labels (max 10)'),
    );
    expect(
      svc.tasks.create({ projectId: project.id, title: 'T', template: 'many', labels: [all[0]!] }).labels,
    ).toHaveLength(10);
  });
});

describe('reserved label name', () => {
  it('rejects none (any case) on create, rename and set_label input', () => {
    expect(CreateLabelInput.safeParse({ name: 'None' }).success).toBe(false);
    expect(CreateLabelInput.safeParse({ name: ' none ' }).success).toBe(false);
    expect(CreateLabelInput.safeParse({ name: 'nonexistent' }).success).toBe(true);
    expect(UpdateLabelInput.safeParse({ name: 'NONE' }).success).toBe(false);
    expect(UpdateLabelInput.safeParse({ color: 'red' }).success).toBe(true);
    expect(SetLabelInput.safeParse({ projectId: 'p', name: 'none' }).success).toBe(false);
  });
});

describe('label filter', () => {
  const seed = () => {
    const { project } = setup();
    const bug = svc.labels.create(project.id, { name: 'bug' });
    const ui = svc.labels.create(project.id, { name: 'ui' });
    svc.tasks.create({ projectId: project.id, title: 'A', labels: ['bug'], priority: 'p0' });
    svc.tasks.create({ projectId: project.id, title: 'B', labels: ['ui', 'bug'], status: 'done' });
    svc.tasks.create({ projectId: project.id, title: 'C', labels: ['ui'], priority: 'p0' });
    svc.tasks.create({ projectId: project.id, title: 'D' });
    return { project, bug, ui };
  };
  const titles = (projectId: string, query: Record<string, unknown>) =>
    svc.tasks.list(projectId, TaskFilterSchema.parse(query)).map((t) => t.title);

  it('matches none, one id or any of several ids; combines with status and priority', () => {
    const { project, bug, ui } = seed();
    expect(titles(project.id, { label: 'none' })).toEqual(['D']);
    expect(titles(project.id, { label: bug.id })).toEqual(['A', 'B']);
    expect(titles(project.id, { label: `${bug.id},${ui.id}` })).toEqual(['A', 'B', 'C']);
    expect(titles(project.id, { label: 'unknown-id' })).toEqual([]);
    expect(titles(project.id, { label: ui.id, status: 'done' })).toEqual(['B']);
    expect(titles(project.id, { label: `${bug.id},${ui.id}`, priority: 'p0' })).toEqual(['A', 'C']);
    expect(titles(project.id, { label: 'none', priority: 'p0' })).toEqual([]);
    expect(TaskFilterSchema.safeParse({ label: `none,${bug.id}` }).success).toBe(false);
    const page = svc.tasks.page(project.id, TaskPageQuerySchema.parse({ label: ui.id, sort: 'priority' }));
    expect([page.items.map((t) => t.title), page.total]).toEqual([['C', 'B'], 2]);
  });

  it('task lists carry labels sorted by name case-insensitively', () => {
    const { project } = setup();
    for (const name of ['beta', 'Alpha', 'gamma']) svc.labels.create(project.id, { name });
    svc.tasks.create({ projectId: project.id, title: 'T', labels: ['gamma', 'beta', 'alpha'] });
    expect(names(svc.tasks.list(project.id)[0]!.labels)).toEqual(['Alpha', 'beta', 'gamma']);
  });
});
