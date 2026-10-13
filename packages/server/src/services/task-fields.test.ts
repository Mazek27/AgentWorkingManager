import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseFieldFilters, type CustomField, type FieldFilterClause } from '@awm/shared';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { project, actor: { agentId: agent.id } };
};

/** One field of each type; `Severity` and `Notes` are shown on cards / rows, the others only on the detail. */
const defineAll = (projectId: string) => {
  const f = svc.fields;
  return {
    notes: f.create(projectId, { name: 'Notes', type: 'text', inList: true }),
    points: f.create(projectId, { name: 'Points', type: 'number' }),
    due: f.create(projectId, { name: 'Due', type: 'date' }),
    severity: f.create(projectId, { name: 'Severity', type: 'choice', options: [{ name: 'low' }, { name: 'high' }], onCard: true }),
    area: f.create(projectId, { name: 'Area', type: 'multi_choice', options: [{ name: 'api' }, { name: 'web' }, { name: 'db' }] }),
    flag: f.create(projectId, { name: 'Flag', type: 'boolean' }),
  };
};
const opt = (field: CustomField, name: string) => field.options.find((o) => o.name === name)!.id;
const lastActivity = (taskId: string, type: string) => svc.activity.listForTask(taskId, 50).find((a) => a.type === type)!;
const filter = (raw: string): FieldFilterClause[] => {
  const parsed = parseFieldFilters(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.clauses;
};

describe('task field values: write', () => {
  it('create with values by id and by name (option names any case); `fields` wins per field; task.created payload', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create(
      {
        projectId: project.id,
        title: 'T',
        fieldValues: { [f.severity.id]: opt(f.severity, 'low'), [f.points.id]: 3 },
        fields: { severity: 'HIGH', area: ['web', 'api', 'web'], due: '2026-10-31', flag: true, notes: '  hello  ' },
      },
      actor,
    );
    expect(t.fields).toEqual({
      [f.severity.id]: opt(f.severity, 'high'),
      [f.points.id]: 3,
      [f.area.id]: [opt(f.area, 'api'), opt(f.area, 'web')],
      [f.due.id]: '2026-10-31',
      [f.flag.id]: true,
      [f.notes.id]: 'hello',
    });
    expect(lastActivity(t.id, 'task.created').payload.fields).toEqual({
      Notes: 'hello',
      Points: 3,
      Due: '2026-10-31',
      Severity: 'high',
      Area: ['api', 'web'],
      Flag: true,
    });
    // No values: no `fields` in the payload, `{}` on the task.
    const plain = svc.tasks.create({ projectId: project.id, title: 'P' });
    expect(plain.fields).toEqual({});
    expect(lastActivity(plain.id, 'task.created').payload.fields).toBeUndefined();
  });

  it('update MERGES: only named fields change, null / "" / [] clear; activity diff and undo data; no-op writes nothing', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low', points: 1, area: ['db'] } }, actor);
    const updated = svc.tasks.update(t.id, { fields: { Severity: 'high', points: null, area: [] } }, actor);
    expect(updated.fields).toEqual({ [f.severity.id]: opt(f.severity, 'high') });
    const row = lastActivity(t.id, 'task.updated');
    expect(row.payload.changed).toEqual(['fields']);
    expect(row.payload.fields).toEqual({
      Severity: { from: 'low', to: 'high' },
      Points: { from: 1, to: null },
      Area: { from: ['db'], to: null },
    });
    expect(row.payload.before).toEqual({
      fields: { [f.severity.id]: opt(f.severity, 'low'), [f.points.id]: 1, [f.area.id]: [opt(f.area, 'db')] },
    });
    expect(updated.updatedAt >= t.updatedAt).toBe(true);
    const n = svc.activity.listForTask(t.id, 50).length;
    svc.tasks.update(t.id, { fields: { severity: 'HIGH' }, fieldValues: { [f.points.id]: '' } }, actor);
    expect(svc.activity.listForTask(t.id, 50).length).toBe(n);
  });

  it('setFieldValue = update with one field by name', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T' }, actor);
    expect(svc.tasks.setFieldValue(t.id, 'severity', 'High', actor).fields).toEqual({ [f.severity.id]: opt(f.severity, 'high') });
    expect(svc.tasks.setFieldValue(t.id, 'Severity', null, actor).fields).toEqual({});
    expect(() => svc.tasks.setFieldValue(t.id, 'Nope', 1, actor)).toThrow(/Field not found: Nope \(available: Notes, Points/);
  });

  it('errors: unknown field / option 404, other project 409, archived 409, invalid value 400; nothing written', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.fields.create(other.id, { name: 'X', type: 'text' });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { points: 1 } }, actor);
    const attempt = (input: Parameters<typeof svc.tasks.update>[1]) => () => svc.tasks.update(t.id, input, actor);
    expect(attempt({ fields: { nope: 1 } })).toThrow(NotFoundError);
    expect(attempt({ fieldValues: { unknownFieldId1: 1 } })).toThrow(/Field not found: unknownFieldId1 \(available: /);
    expect(attempt({ fieldValues: { [foreign.id]: 'x' } })).toThrow(new ConflictError('Field X belongs to another project'));
    expect(attempt({ fields: { severity: 'medium' } })).toThrow(/Field Severity: unknown option "medium" \(options: low, high\)/);
    expect(attempt({ fields: { severity: 'medium' } })).toThrow(NotFoundError);
    // By id only option ids match (not names).
    expect(attempt({ fieldValues: { [f.severity.id]: 'low' } })).toThrow(NotFoundError);
    expect(attempt({ fields: { points: 'many' } })).toThrow(InvalidInputError);
    expect(attempt({ fields: { due: '2026-02-30' } })).toThrow(/Field Due \(date\): expected a date YYYY-MM-DD/);
    // A valid value next to an invalid one: nothing is written.
    expect(attempt({ fields: { points: 5, flag: 'yes' }, title: 'changed' })).toThrow(InvalidInputError);
    expect(svc.tasks.mustGet(t.id)).toMatchObject({ title: 'T', fields: { [f.points.id]: 1 } });
    svc.fields.update(f.flag.id, { archived: true });
    expect(attempt({ fields: { flag: true } })).toThrow(new ConflictError('Field Flag is archived'));
  });

  it('bulk patch merges values into every task (by id and by name)', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const a = svc.tasks.create({ projectId: project.id, title: 'A', fields: { points: 1 } }, actor);
    const b = svc.tasks.create({ projectId: project.id, title: 'B', fields: { severity: 'high' } }, actor);
    const res = svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { fields: { severity: 'low' } } }, actor);
    expect(res.changed).toEqual([a.id, b.id]);
    expect(svc.tasks.mustGet(a.id).fields).toEqual({ [f.points.id]: 1, [f.severity.id]: opt(f.severity, 'low') });
    expect(svc.tasks.mustGet(b.id).fields).toEqual({ [f.severity.id]: opt(f.severity, 'low') });
    expect(svc.tasks.bulkUpdate(project.id, { ids: [a.id, b.id], patch: { fieldValues: { [f.points.id]: 1 } } }, actor).changed).toEqual([b.id]);
  });

  it('clone copies every value (archived fields included), without the required check', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low', flag: false } }, actor);
    svc.fields.update(f.flag.id, { archived: true });
    svc.fields.create(project.id, { name: 'Owner', type: 'text', required: true });
    const copy = svc.tasks.clone(t.id, {}, actor);
    expect(copy.fields).toEqual({ [f.severity.id]: opt(f.severity, 'low') });
    expect(lastActivity(copy.id, 'task.created').payload).toMatchObject({ clonedFrom: t.id, fields: { Severity: 'low' } });
    svc.fields.update(f.flag.id, { archived: false });
    expect(svc.tasks.mustGet(copy.id).fields).toEqual({ [f.severity.id]: opt(f.severity, 'low'), [f.flag.id]: false });
  });
});

describe('task field values: required', () => {
  it('create / createMany 409 listing the missing fields (type and options); schedule runs and imports are exempt', () => {
    const { project, actor } = setup();
    svc.fields.create(project.id, { name: 'Severity', type: 'choice', options: [{ name: 'low' }, { name: 'high' }], required: true });
    svc.fields.create(project.id, { name: 'Due', type: 'date', required: true });
    svc.fields.create(project.id, { name: 'Old', type: 'text', required: true });
    svc.fields.update(svc.fields.getByName(project.id, 'Old')!.id, { archived: true });
    expect(() => svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low' } }, actor)).toThrow(
      new ConflictError('Required fields missing: Due (date)'),
    );
    expect(() => svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: null } }, actor)).toThrow(
      new ConflictError('Required fields missing: Severity (choice: low, high), Due (date)'),
    );
    expect(() =>
      svc.tasks.createMany(
        { projectId: project.id, tasks: [{ title: 'A', fields: { severity: 'low', due: '2026-01-01' } }, { title: 'B' }] },
        actor,
      ),
    ).toThrow(/^tasks\[1\] "B": Required fields missing: Severity/);
    expect(svc.tasks.list(project.id)).toHaveLength(0);
    const ok = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low', due: '2026-01-01' } }, actor);
    expect(Object.keys(ok.fields!)).toHaveLength(2);
    const scheduled = svc.tasks.create({ projectId: project.id, title: 'S' }, undefined, { schedule: { id: 's', name: 'n', run: 'auto' } });
    const imported = svc.tasks.create({ projectId: project.id, title: 'I' }, undefined, { externalRef: 'o/r#1' });
    expect([scheduled.fields, imported.fields]).toEqual([{}, {}]);
  });

  it('update / bulk: clearing a set required value is 409; other changes and fields made required later are fine', () => {
    const { project, actor } = setup();
    const sev = svc.fields.create(project.id, { name: 'Severity', type: 'choice', options: [{ name: 'low' }] });
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low' } }, actor);
    const bare = svc.tasks.create({ projectId: project.id, title: 'Bare' }, actor);
    svc.fields.update(sev.id, { required: true });
    expect(svc.tasks.update(bare.id, { title: 'Bare 2' }, actor).title).toBe('Bare 2');
    expect(() => svc.tasks.update(t.id, { fields: { severity: null } }, actor)).toThrow(
      new ConflictError('Field Severity is required; it cannot be cleared'),
    );
    expect(() => svc.tasks.bulkUpdate(project.id, { ids: [bare.id, t.id], patch: { fieldValues: { [sev.id]: null } } }, actor)).toThrow(
      ConflictError,
    );
    expect(svc.tasks.mustGet(t.id).fields).toEqual({ [sev.id]: sev.options[0]!.id });
  });
});

describe('task field values: read, filter, q', () => {
  it('lists carry only onCard / inList live fields, the detail every live field', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'low', points: 2, notes: 'n' } }, actor);
    const [listed] = svc.tasks.list(project.id);
    expect(listed!.fields).toEqual({ [f.severity.id]: opt(f.severity, 'low'), [f.notes.id]: 'n' });
    expect(svc.tasks.page(project.id, { limit: 10 }).items[0]!.fields).toEqual(listed!.fields);
    expect(svc.tasks.mustGet(t.id).fields).toEqual({ ...listed!.fields, [f.points.id]: 2 });
    svc.fields.update(f.severity.id, { archived: true });
    expect(svc.tasks.list(project.id)[0]!.fields).toEqual({ [f.notes.id]: 'n' });
    expect(svc.tasks.mustGet(t.id).fields).toEqual({ [f.notes.id]: 'n', [f.points.id]: 2 });
  });

  it('filters every type: none / any / options / bool (false matches unset) / ranges; unknown field; invalid expr 400', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const mk = (title: string, fields: Record<string, unknown>) => svc.tasks.create({ projectId: project.id, title, fields }, actor);
    mk('a', { severity: 'low', area: ['api', 'web'], points: 1, due: '2026-01-10', flag: true });
    mk('b', { severity: 'high', area: ['db'], points: 5, due: '2026-03-01', flag: false });
    mk('c', {});
    const titles = (raw: string) =>
      svc.tasks
        .list(project.id, { fields: filter(raw) })
        .map((t) => t.title)
        .join('');
    expect(titles(`${f.severity.id}:none`)).toBe('c');
    expect(titles(`${f.severity.id}:any`)).toBe('ab');
    expect(titles(`${f.severity.id}:${opt(f.severity, 'high')}`)).toBe('b');
    expect(titles(`${f.severity.id}:${opt(f.severity, 'high')},${opt(f.severity, 'low')}`)).toBe('ab');
    expect(titles(`${f.area.id}:${opt(f.area, 'web')},${opt(f.area, 'db')}`)).toBe('ab');
    expect(titles(`${f.area.id}:${opt(f.area, 'web')}`)).toBe('a');
    expect(titles(`${f.flag.id}:true`)).toBe('a');
    expect(titles(`${f.flag.id}:false`)).toBe('bc');
    expect(titles(`${f.points.id}:2..`)).toBe('b');
    expect(titles(`${f.points.id}:..1`)).toBe('a');
    expect(titles(`${f.points.id}:1..5`)).toBe('ab');
    expect(titles(`${f.due.id}:2026-02-01..2026-03-01`)).toBe('b');
    expect(titles(`${f.due.id}:..2026-01-10`)).toBe('a');
    // ANDed with each other and the other filters.
    expect(titles(`${f.severity.id}:any;${f.flag.id}:false`)).toBe('b');
    expect(svc.tasks.list(project.id, { q: 'a', fields: filter(`${f.severity.id}:any`) }).map((t) => t.title)).toEqual(['a']);
    expect(titles('unknownFieldId1:any')).toBe('');
    expect(svc.tasks.page(project.id, { limit: 10, fields: filter(`${f.severity.id}:none`) }).total).toBe(1);
    for (const bad of [`${f.points.id}:true`, `${f.flag.id}:1..2`, `${f.points.id}:a..b`, `${f.due.id}:2026-13-01..`, `${f.notes.id}:x`]) {
      expect(() => svc.tasks.list(project.id, { fields: filter(bad) }), bad).toThrow(InvalidInputError);
    }
  });

  it('q matches values of live text fields only', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    svc.tasks.create({ projectId: project.id, title: 'T', fields: { notes: 'needle_50%' } }, actor);
    svc.tasks.create({ projectId: project.id, title: 'U' }, actor);
    expect(svc.tasks.list(project.id, { q: 'NEEDLE_50%' }).map((t) => t.title)).toEqual(['T']);
    expect(svc.tasks.list(project.id, { q: 'needle-50' })).toHaveLength(0);
    svc.fields.update(f.notes.id, { archived: true });
    expect(svc.tasks.list(project.id, { q: 'needle' })).toHaveLength(0);
  });

  it('search finds text values (kind field) until the field is archived', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { notes: 'zebracorn' } }, actor);
    const hits = () => svc.search.search({ q: 'zebracorn', limit: 10 }).results;
    expect(hits()).toMatchObject([{ kind: 'field', id: `${f.notes.id}:${t.id}`, taskId: t.id }]);
    svc.tasks.update(t.id, { fields: { notes: 'other' } }, actor);
    expect(hits()).toHaveLength(0);
    svc.tasks.update(t.id, { fields: { notes: 'zebracorn' } }, actor);
    svc.fields.update(f.notes.id, { archived: true });
    expect(hits()).toHaveLength(0);
  });

  it('changelog entries carry live field values in portable form', () => {
    const { project, actor } = setup();
    const f = defineAll(project.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'T', fields: { severity: 'high', area: ['db', 'api'], points: 2, flag: false } }, actor);
    svc.tasks.create({ projectId: project.id, title: 'U', status: 'done' }, actor);
    svc.tasks.update(t.id, { status: 'done' }, actor);
    svc.fields.update(f.points.id, { archived: true });
    const entries = svc.changelog.build(project.id).entries;
    expect(entries.find((e) => e.taskId === t.id)!.fields).toEqual({ Severity: 'high', Area: ['api', 'db'], Flag: false });
    expect(entries.find((e) => e.title === 'U')!.fields).toBeUndefined();
  });
});
