import { type CustomField, MAX_FIELDS_PER_PROJECT, type ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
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
const types = () => events.map((e) => e.type);
const fieldActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 50)
    .filter((a) => a.type.startsWith('field.'))
    .map((a) => [a.type, a.payload]);
const choice = (name: string, ...opts: string[]) => ({
  name,
  type: 'choice' as const,
  options: opts.map((o) => ({ name: o })),
});
/** Raw value row (the task value service lands in a later step). */
const setValue = (taskId: string, fieldId: string, v: { text?: string; json?: string[] }) =>
  sqlite
    .prepare(
      'INSERT INTO task_field_values (task_id, field_id, value_text, value_json, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(taskId, fieldId, v.text ?? null, v.json ? JSON.stringify(v.json) : null, '2026-01-01T00:00:00.000Z');
const valueRows = (fieldId: string) =>
  sqlite
    .prepare('SELECT task_id, value_text, value_json FROM task_field_values WHERE field_id = ? ORDER BY task_id')
    .all(fieldId) as { task_id: string; value_text: string | null; value_json: string | null }[];

describe('fields service', () => {
  it('create: defaults, option ids and colours, position, activity and event', () => {
    const { project, actor } = setup();
    const a = svc.fields.create(project.id, { name: 'Notes', type: 'text' }, actor);
    const b = svc.fields.create(
      project.id,
      { ...choice('Severity', 'low', 'high'), onCard: true, required: true },
      actor,
    );
    expect([a.position, b.position]).toEqual([1, 2]);
    expect(a).toMatchObject({
      options: [],
      onCard: false,
      inList: false,
      filterable: false,
      required: false,
      archivedAt: null,
    });
    expect(b.options.map((o) => o.name)).toEqual(['low', 'high']);
    expect(new Set(b.options.map((o) => o.id)).size).toBe(2);
    expect(new Set(b.options.map((o) => o.color)).size).toBe(2);
    expect(b).toMatchObject({ onCard: true, required: true });
    expect(types().filter((t) => t === 'field.changed')).toHaveLength(2);
    const act = fieldActivity(project.id);
    expect(act.map((x) => x[0])).toEqual(['field.created', 'field.created']);
    expect(act.find((x) => (x[1] as { name: string }).name === 'Severity')![1]).toEqual({
      fieldId: b.id,
      name: 'Severity',
      type: 'choice',
    });
  });

  it('create: duplicate name (any case) and the cap are conflicts', () => {
    const { project } = setup();
    svc.fields.create(project.id, { name: 'Area', type: 'text' });
    expect(() => svc.fields.create(project.id, { name: 'AREA', type: 'number' })).toThrow(ConflictError);
    for (let i = 1; i < MAX_FIELDS_PER_PROJECT; i++) svc.fields.create(project.id, { name: `F${i}`, type: 'text' });
    expect(() => svc.fields.create(project.id, { name: 'Extra', type: 'text' })).toThrow(/Too many fields/);
    expect(() => svc.fields.create('nope', { name: 'X', type: 'text' })).toThrow(NotFoundError);
  });

  it('getByName is case-insensitive; mustGetByName lists the available names', () => {
    const { project } = setup();
    svc.fields.create(project.id, { name: 'Area', type: 'text' });
    expect(svc.fields.getByName(project.id, 'aREa')?.name).toBe('Area');
    expect(() => svc.fields.mustGetByName(project.id, 'zzz')).toThrow(/available: Area/);
  });

  it('update: a no-op writes nothing; rename and flags are recorded', () => {
    const { project, actor } = setup();
    const f = svc.fields.create(project.id, { name: 'Area', type: 'text' }, actor);
    events.length = 0;
    const before = fieldActivity(project.id).length;
    expect(svc.fields.update(f.id, { name: 'Area', onCard: false, position: 1 }, actor)).toEqual(f);
    expect(events).toEqual([]);
    expect(fieldActivity(project.id)).toHaveLength(before);
    const u = svc.fields.update(f.id, { name: 'Zone', inList: true }, actor);
    expect(u).toMatchObject({ name: 'Zone', inList: true });
    expect(fieldActivity(project.id)[0]).toEqual([
      'field.updated',
      { fieldId: f.id, name: 'Zone', changed: ['name', 'inList'] },
    ]);
    expect(types()).toContain('field.changed');
    expect(types()).not.toContain('task.changed');
    svc.fields.create(project.id, { name: 'Other', type: 'text' });
    expect(() => svc.fields.update(f.id, { name: 'other' })).toThrow(ConflictError);
  });

  it('update: options keep / rename / add; removal clears values and reports detachedTasks', () => {
    const { project, actor } = setup();
    const single = svc.fields.create(project.id, choice('Sev', 'low', 'mid', 'high'), actor);
    const multi = svc.fields.create(
      project.id,
      { name: 'Areas', type: 'multi_choice', options: [{ name: 'a' }, { name: 'b' }] },
      actor,
    );
    const low = single.options[0]!;
    const high = single.options[2]!;
    const a = multi.options[0]!;
    const b = multi.options[1]!;
    const t1 = svc.tasks.create({ projectId: project.id, title: 'T1' });
    const t2 = svc.tasks.create({ projectId: project.id, title: 'T2' });
    const t3 = svc.tasks.create({ projectId: project.id, title: 'T3' });
    setValue(t1.id, single.id, { text: high.id });
    setValue(t2.id, single.id, { text: low.id });
    setValue(t1.id, multi.id, { json: [a.id, b.id] });
    setValue(t2.id, multi.id, { json: [b.id] });
    setValue(t3.id, multi.id, { json: [a.id] });
    svc.tasks.delete(t3.id);
    events.length = 0;

    const u = svc.fields.update(single.id, { options: [{ id: low.id, name: 'LOW' }, { name: 'urgent' }] }, actor);
    expect(u.options.map((o) => o.name)).toEqual(['LOW', 'urgent']);
    expect(u.options[0]!.id).toBe(low.id);
    expect(valueRows(single.id).map((r) => r.task_id)).toEqual([t2.id]);
    expect(fieldActivity(project.id)[0]).toEqual([
      'field.updated',
      // Undo data for time travel: the replaced stored value of every task that lost one.
      {
        fieldId: single.id,
        name: 'Sev',
        changed: ['options'],
        removedOptions: ['mid', 'high'],
        detachedTasks: 1,
        before: { values: { [t1.id]: high.id } },
      },
    ]);
    expect(types()).toEqual(expect.arrayContaining(['field.changed', 'task.changed']));

    svc.fields.update(multi.id, { options: [{ id: a.id, name: 'a' }] }, actor);
    expect(fieldActivity(project.id)[0]![1]).toMatchObject({
      fieldId: multi.id,
      before: { values: { [t1.id]: [a.id, b.id], [t2.id]: [b.id] } },
    });
    const rows = valueRows(multi.id);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(JSON.parse(r.value_json!)).toEqual([a.id]);
    const swapped = svc.fields.update(multi.id, { options: [{ name: 'c' }] }, actor);
    expect(valueRows(multi.id)).toEqual([]);
    expect(swapped.options.map((o) => o.name)).toEqual(['c']);
    expect(() => svc.fields.update(multi.id, { options: [{ id: 'bogus', name: 'x' }] })).toThrow(NotFoundError);
    const text = svc.fields.create(project.id, { name: 'Txt', type: 'text' });
    expect(() => svc.fields.update(text.id, { options: [{ name: 'x' }] })).toThrow(ConflictError);
  });

  it('list: counts live tasks per field and option; archived only with includeArchived', () => {
    const { project, actor } = setup();
    const sev = svc.fields.create(project.id, choice('Sev', 'low', 'high'), actor);
    const txt = svc.fields.create(project.id, { name: 'Txt', type: 'text' }, actor);
    const t1 = svc.tasks.create({ projectId: project.id, title: 'T1' });
    const t2 = svc.tasks.create({ projectId: project.id, title: 'T2' });
    setValue(t1.id, sev.id, { text: sev.options[0]!.id });
    setValue(t2.id, sev.id, { text: sev.options[0]!.id });
    setValue(t2.id, txt.id, { text: 'hello' });
    svc.tasks.delete(t2.id);
    const rows = svc.fields.list(project.id);
    expect(rows.map((r) => [r.name, r.taskCount])).toEqual([
      ['Sev', 1],
      ['Txt', 0],
    ]);
    expect(rows[0]!.optionCounts).toEqual({ [sev.options[0]!.id]: 1 });
    expect(rows[1]!.optionCounts).toEqual({});
    svc.fields.update(txt.id, { archived: true }, actor);
    expect(svc.fields.list(project.id).map((r) => r.name)).toEqual(['Sev']);
    expect(svc.fields.list(project.id, { includeArchived: true }).map((r) => r.name)).toEqual(['Sev', 'Txt']);
    expect(svc.fields.liveOf(project.id).map((r) => r.name)).toEqual(['Sev']);
  });

  it('archive / unarchive keeps values and emits task.changed when values exist', () => {
    const { project, actor } = setup();
    const f = svc.fields.create(project.id, { name: 'Txt', type: 'text' }, actor);
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    setValue(t.id, f.id, { text: 'hi' });
    events.length = 0;
    const a = svc.fields.update(f.id, { archived: true }, actor);
    expect(a.archivedAt).not.toBeNull();
    expect(types()).toEqual(expect.arrayContaining(['field.changed', 'task.changed']));
    expect(fieldActivity(project.id)[0]).toEqual([
      'field.updated',
      { fieldId: f.id, name: 'Txt', changed: ['archived'], archived: true },
    ]);
    expect(valueRows(f.id)).toHaveLength(1);
    expect(svc.fields.update(f.id, { archived: false }, actor).archivedAt).toBeNull();
    expect(fieldActivity(project.id)[0]![1]).toMatchObject({ archived: false });
  });

  it('position moves and renumbers 1..n', () => {
    const { project } = setup();
    const [, , c] = ['A', 'B', 'C'].map((n) => svc.fields.create(project.id, { name: n, type: 'text' })) as [
      CustomField,
      CustomField,
      CustomField,
    ];
    svc.fields.update(c.id, { position: 1 });
    expect(svc.fields.list(project.id).map((f) => [f.name, f.position])).toEqual([
      ['C', 1],
      ['A', 2],
      ['B', 3],
    ]);
    svc.fields.update(c.id, { position: 99 });
    expect(svc.fields.list(project.id).map((f) => [f.name, f.position])).toEqual([
      ['A', 1],
      ['B', 2],
      ['C', 3],
    ]);
    expect(fieldActivity(project.id)[0]![1]).toMatchObject({ changed: ['position'] });
  });

  it('delete: refused unless archived; cascades values; records valueCount', () => {
    const { project, actor } = setup();
    const f = svc.fields.create(project.id, { name: 'Txt', type: 'text' }, actor);
    const g = svc.fields.create(project.id, { name: 'Other', type: 'text' }, actor);
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    setValue(t.id, f.id, { text: 'hi' });
    expect(() => svc.fields.delete(f.id, actor)).toThrow(/Archive the field first/);
    svc.fields.update(f.id, { archived: true }, actor);
    events.length = 0;
    svc.fields.delete(f.id, actor);
    expect(svc.fields.get(f.id)).toBeNull();
    expect(valueRows(f.id)).toEqual([]);
    expect(svc.fields.get(g.id)!.position).toBe(1);
    expect(types()).toEqual(expect.arrayContaining(['field.changed', 'task.changed']));
    expect(fieldActivity(project.id)[0]).toEqual([
      'field.deleted',
      { fieldId: f.id, name: 'Txt', type: 'text', valueCount: 1 },
    ]);
    expect(() => svc.fields.delete(f.id)).toThrow(NotFoundError);
  });

  it('defineByName: creates, adds options only, rejects type changes and missing type', () => {
    const { project, actor } = setup();
    const made = svc.fields.defineByName(
      { projectId: project.id, name: 'Sev', type: 'choice', options: ['low', 'high'], required: true },
      actor,
    );
    expect(made.created).toBe(true);
    expect(made.field).toMatchObject({ required: true });
    const again = svc.fields.defineByName(
      { projectId: project.id, name: 'sev', options: ['HIGH', 'crit'], onCard: true },
      actor,
    );
    expect(again.created).toBe(false);
    expect(again.field.options.map((o) => o.name)).toEqual(['low', 'high', 'crit']);
    expect(again.field.options[0]!.id).toBe(made.field.options[0]!.id);
    expect(again.field).toMatchObject({ onCard: true, required: true });
    expect(() => svc.fields.defineByName({ projectId: project.id, name: 'Sev', type: 'text' })).toThrow(
      /cannot change/,
    );
    expect(() => svc.fields.defineByName({ projectId: project.id, name: 'New' })).toThrow(/type is required/);
    expect(() => svc.fields.defineByName({ projectId: project.id, name: 'C2', type: 'choice' })).toThrow(ConflictError);
    expect(() => svc.fields.defineByName({ projectId: project.id, name: 'T2', type: 'text', options: ['x'] })).toThrow(
      ConflictError,
    );
    const archived = svc.fields.defineByName({ projectId: project.id, name: 'Sev', archived: true });
    expect(archived.field.archivedAt).not.toBeNull();
  });

  it('filterClausesByName: names and option names to clauses, with type errors', () => {
    const { project, actor } = setup();
    const area = svc.fields.create(project.id, choice('Area', 'web', 'api'), actor);
    const tags = svc.fields.create(
      project.id,
      { name: 'Tags', type: 'multi_choice', options: [{ name: 'a' }, { name: 'b' }] },
      actor,
    );
    const done = svc.fields.create(project.id, { name: 'Done', type: 'boolean' }, actor);
    const pts = svc.fields.create(project.id, { name: 'Points', type: 'number' }, actor);
    const due = svc.fields.create(project.id, { name: 'Due', type: 'date' }, actor);
    const note = svc.fields.create(project.id, { name: 'Note', type: 'text' }, actor);
    const ids = (f: CustomField) => f.options.map((o) => o.id);
    const by = (m: Parameters<typeof svc.fields.filterClausesByName>[1]) =>
      svc.fields.filterClausesByName(project.id, m);
    expect(by({ area: ['WEB', 'api'], TAGS: 'B', done: 'False', Points: 3, due: '2026-01-01', Note: 'ANY' })).toEqual([
      { fieldId: area.id, op: 'in', values: ids(area) },
      { fieldId: tags.id, op: 'in', values: [ids(tags)[1]] },
      { fieldId: done.id, op: 'bool', bool: false },
      { fieldId: pts.id, op: 'range', min: '3', max: '3' },
      { fieldId: due.id, op: 'range', min: '2026-01-01', max: '2026-01-01' },
      { fieldId: note.id, op: 'any' },
    ]);
    expect(by({ Points: '..5', Due: '2026-01-01..' })).toEqual([
      { fieldId: pts.id, op: 'range', max: '5' },
      { fieldId: due.id, op: 'range', min: '2026-01-01' },
    ]);
    expect(by({ Done: true, Area: 'None' })).toEqual([
      { fieldId: done.id, op: 'bool', bool: true },
      { fieldId: area.id, op: 'none' },
    ]);
    expect(() => by({ Nope: 'any' })).toThrow(/Field not found: Nope \(available: Area/);
    expect(() => by({ Area: 'zzz' })).toThrow(/Field Area: unknown option "zzz" \(options: web, api\)/);
    expect(() => by({ Area: 'zzz' })).toThrow(NotFoundError);
    expect(() => by({ Note: 'x' })).toThrow(InvalidInputError);
    expect(() => by({ Done: 'maybe' })).toThrow(/Done \(boolean\)/);
    expect(() => by({ Points: 'abc' })).toThrow(InvalidInputError);
    expect(() => by({ Points: '..' })).toThrow(/Points/);
    expect(() => by({ Due: '2026-13-99..' })).toThrow(/not a date/);
    expect(() => by({ Points: true })).toThrow(/Points \(number\)/);
    svc.fields.update(area.id, { archived: true }, actor);
    expect(by({ Area: 'web' })).toHaveLength(1);
  });
});
