import { type ExportEnvelope, ExportEnvelopeSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { parseCsv, unguardCell } from './csv.js';
import { createServices, type Services } from './index.js';
import { buildExportTask, EXPORT_CSV_COLUMNS, EXPORT_PAGE_SIZE, exportCsvRow } from './project-export.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus());
});
afterEach(() => sqlite.close());

/**
 * A CSV cell read the way the importer reads it: nanoid ids may start with `-`, which the formula guard prefixes
 * with `'`, so comparing raw cells to ids failed whenever a random id started with `-` (AWM-341).
 */
const col = (row: string[], name: (typeof EXPORT_CSV_COLUMNS)[number]) =>
  unguardCell(row[EXPORT_CSV_COLUMNS.indexOf(name)] ?? '');

const json = (projectId: string, opts: Parameters<Services['projectExport']['render']>[2] = {}): ExportEnvelope =>
  ExportEnvelopeSchema.parse(JSON.parse(svc.projectExport.render(projectId, 'json', opts)));

function seedBoard() {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  svc.labels.create(project.id, { name: 'bug' });
  svc.labels.create(project.id, { name: 'ui' });
  const m = svc.milestones.create(project.id, { name: 'v1', description: 'first', dueDate: '2026-12-01' });
  const a = svc.tasks.create({
    projectId: project.id,
    title: 'A open',
    labels: ['bug', 'ui'],
    milestoneId: m.id,
    estimate: 'M',
  });
  const b = svc.tasks.create({ projectId: project.id, title: 'B done', status: 'done', blockedBy: [a.id] });
  const c = svc.tasks.create({ projectId: project.id, title: 'C archived', status: 'done' });
  svc.tasks.update(c.id, { archived: true });
  const d = svc.tasks.create({ projectId: project.id, title: 'D trashed' });
  svc.tasks.delete(d.id);
  return { agent, project, a, b, c, d, m };
}

describe('projectExport', () => {
  it('exports the envelope with counts, labels, milestones and generator', () => {
    const { project, a } = seedBoard();
    svc.subtasks.add(a.id, { titles: ['one', 'two'] });
    const env = json(project.id);
    expect(env).toMatchObject({
      format: 'awm-export',
      version: 1,
      generator: { name: 'awm' },
      project: { id: project.id, name: 'demo' },
      scope: 'all',
      includeArchived: true,
      counts: { tasks: 3, subtasks: 2 },
      labels: [{ name: 'bug' }, { name: 'ui' }],
      milestones: [{ name: 'v1', description: 'first', dueDate: '2026-12-01' }],
    });
    expect(env.generator?.protocolVersion).toBeGreaterThan(0);
    expect(env.tasks.map((t) => t.title).sort()).toEqual(['A open', 'B done', 'C archived']);
  });

  it('applies scope and the archived flag; the trash is never exported', () => {
    const { project } = seedBoard();
    const titles = (o: Parameters<Services['projectExport']['render']>[2]) =>
      json(project.id, o)
        .tasks.map((t) => t.title)
        .sort();
    expect(titles({ scope: 'open' })).toEqual(['A open']);
    expect(titles({ scope: 'done' })).toEqual(['B done', 'C archived']);
    expect(titles({ includeArchived: false })).toEqual(['A open', 'B done']);
    expect(json(project.id, { includeArchived: false }).includeArchived).toBe(false);
    expect(json(project.id).tasks.find((t) => t.title === 'C archived')?.archived).toBe(true);
  });

  it('drops blockedBy edges that leave the scope and keeps the ones inside', () => {
    const { project, a, b } = seedBoard();
    expect(json(project.id).tasks.find((t) => t.ref === b.id)?.blockedBy).toEqual([a.id]);
    expect(json(project.id, { scope: 'done' }).tasks.find((t) => t.ref === b.id)?.blockedBy).toEqual([]);
  });

  it('exports labels, milestone, estimate, subtasks, notes, note entries, links, handoff and completedAt', () => {
    const { project, a, agent } = seedBoard();
    const subs = svc.subtasks.add(a.id, { titles: [{ title: 'one', estimate: 'S', model: 'sonnet' }, 'two'] });
    svc.subtasks.update(subs[0]!.id, { status: 'done', notes: 'sub notes', files: ['src/x.ts'], commits: ['abcdef1'] });
    svc.tasks.addNote(a.id, { text: 'task entry' }, { agentId: agent.id });
    svc.tasks.addNote(a.id, { text: 'sub entry', subtaskId: subs[1]!.id }, { agentId: agent.id });
    svc.tasks.update(
      a.id,
      {
        status: 'done',
        summary: { changed: 'did it', remaining: 'nothing' },
        files: ['a.ts'],
        prs: ['https://github.com/o/r/pull/1'],
      },
      { agentId: agent.id },
    );
    const t = json(project.id).tasks.find((x) => x.ref === a.id)!;
    expect(t).toMatchObject({
      title: 'A open',
      priority: 'p2',
      estimate: 'M',
      archived: false,
      labels: ['bug', 'ui'],
      milestone: 'v1',
      summary: { changed: 'did it', remaining: 'nothing' },
      links: { files: ['a.ts'], prs: ['https://github.com/o/r/pull/1'] },
    });
    expect(t.completedAt).toEqual(expect.any(String));
    expect(t.subtasks).toEqual([
      {
        title: 'one',
        status: 'done',
        estimate: 'S',
        model: 'sonnet',
        notes: 'sub notes',
        files: ['src/x.ts'],
        commits: ['abcdef1'],
      },
      expect.objectContaining({ title: 'two', status: 'todo', estimate: null, model: null }),
    ]);
    const entries = t.noteEntries!;
    expect(entries.find((e) => e.body === 'task entry')).toMatchObject({ author: 'alice' });
    expect(entries.find((e) => e.body === 'task entry')?.subtaskIndex).toBeUndefined();
    expect(entries.find((e) => e.body === 'sub entry')?.subtaskIndex).toBe(1);
  });

  it('leaves out trashed subtasks and their entries; counts match', () => {
    const { project, a } = seedBoard();
    const subs = svc.subtasks.add(a.id, { titles: ['keep', 'gone'] });
    svc.tasks.addNote(a.id, { text: 'gone entry', subtaskId: subs[1]!.id });
    svc.subtasks.delete(subs[1]!.id);
    const env = json(project.id);
    expect(env.counts?.subtasks).toBe(1);
    const t = env.tasks.find((x) => x.ref === a.id)!;
    expect(t.subtasks?.map((s) => s.title)).toEqual(['keep']);
    expect(t.noteEntries?.some((e) => e.body === 'gone entry')).toBe(false);
  });

  it('exports comments oldest first, without deleted ones; [] when none', () => {
    const { agent, project, a, b } = seedBoard();
    const actor = { agentId: agent.id };
    const c1 = svc.comments.add(a.id, { body: 'first' }, actor).comment;
    const gone = svc.comments.add(a.id, { body: 'gone' }, actor).comment;
    svc.comments.add(a.id, { body: 'last' }, actor);
    svc.comments.remove(gone.id, actor);
    const env = json(project.id);
    const t = env.tasks.find((x) => x.ref === a.id)!;
    expect(t.comments?.map((c) => c.body)).toEqual(['first', 'last']);
    expect(t.comments?.[0]).toEqual({ body: 'first', author: 'alice', createdAt: c1.createdAt });
    expect(env.tasks.find((x) => x.ref === b.id)?.comments).toEqual([]);
  });

  it('documents only with the flag', () => {
    const { project, a } = seedBoard();
    svc.documents.attach(a.id, { name: 'spec.md', content: 'v1' });
    svc.documents.attach(a.id, { name: 'spec.md', content: 'v2' });
    expect('documents' in json(project.id).tasks.find((x) => x.ref === a.id)!).toBe(false);
    const withDocs = json(project.id, { documents: true }).tasks;
    expect(withDocs.find((x) => x.ref === a.id)?.documents).toEqual([{ name: 'spec.md', content: 'v2' }]);
    expect(withDocs.find((x) => x.title === 'B done')?.documents).toEqual([]);
  });

  it('has a stable key order', () => {
    const { project } = seedBoard();
    const text = svc.projectExport.render(project.id, 'json');
    const parsed = JSON.parse(text) as Record<string, unknown> & { tasks: Array<Record<string, unknown>> };
    expect(Object.keys(parsed)).toEqual([
      'format',
      'version',
      'exportedAt',
      'generator',
      'project',
      'scope',
      'includeArchived',
      'counts',
      'labels',
      'milestones',
      'relations',
      'tasks',
    ]);
    expect(Object.keys(parsed.tasks[0]!)).toEqual([
      'ref',
      'key',
      'title',
      'description',
      'status',
      'priority',
      'estimate',
      'archived',
      'labels',
      'milestone',
      'blockedBy',
      'parentRef',
      'dueDate',
      'position',
      'createdAt',
      'updatedAt',
      'completedAt',
      'assignee',
      'notes',
      'noteEntries',
      'comments',
      'summary',
      'links',
      'externalRef',
      'subtasks',
      'criteria',
    ]);
    const norm = (s: string) => s.replace(/"exportedAt": "[^"]+"/, '');
    expect(norm(svc.projectExport.render(project.id, 'json'))).toBe(norm(text));
  });

  it('exports key, parentRef (null out of scope), dueDate and relations among exported tasks', () => {
    const { project } = svc.agents.register({ name: 'bob', project: 'rel' });
    const epic = svc.tasks.create({ projectId: project.id, title: 'Epic', status: 'done' });
    const kid = svc.tasks.create({ projectId: project.id, title: 'Kid', parentId: epic.id, dueDate: '2026-11-05' });
    const dup = svc.tasks.create({ projectId: project.id, title: 'Dup' });
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', status: 'done' });
    svc.relations.link(dup.id, { kind: 'duplicates', targets: [kid.id] });
    svc.relations.link(kid.id, { kind: 'relates', targets: [other.id] });
    const all = json(project.id);
    expect(all.project?.key).toMatch(/^[A-Z0-9]+$/);
    const kidAll = all.tasks.find((t) => t.ref === kid.id)!;
    expect(kidAll).toMatchObject({ parentRef: epic.id, dueDate: '2026-11-05' });
    expect(kidAll.key).toBe(`${all.project!.key}-${kidAll.key!.split('-').pop()}`);
    expect(all.tasks.find((t) => t.ref === epic.id)).toMatchObject({ parentRef: null, dueDate: null });
    expect(all.relations).toEqual([
      { from: dup.id, to: kid.id, kind: 'duplicates' },
      { from: kid.id, to: other.id, kind: 'relates' },
    ]);
    const open = json(project.id, { scope: 'open' });
    expect(open.tasks.find((t) => t.ref === kid.id)!.parentRef).toBeNull();
    expect(open.relations).toEqual([{ from: dup.id, to: kid.id, kind: 'duplicates' }]);
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    const rk = rows.find((r) => col(r, 'ref') === kid.id)!;
    expect(col(rk, 'parent')).toBe(epic.id);
    expect(col(rk, 'due_date')).toBe('2026-11-05');
    expect(col(rk, 'key')).toBe(kidAll.key);
  });

  it('CSV appends key, parent, due_date and criteria after the 22 base columns', () => {
    expect(EXPORT_CSV_COLUMNS.slice(21)).toEqual(['external_ref', 'key', 'parent', 'due_date', 'criteria']);
    expect(EXPORT_CSV_COLUMNS).toHaveLength(26);
  });

  it('exports acceptance criteria in position order (JSON) and as a `[x] text; [ ] text` cell (CSV)', () => {
    const { project, a, b } = seedBoard();
    const cs = svc.criteria.add(a.id, { texts: ['first', 'has ; semi', 'third'] });
    svc.criteria.update(cs[0]!.id, { done: true });
    svc.criteria.update(cs[2]!.id, { done: true });
    const env = json(project.id);
    expect(env.tasks.find((t) => t.ref === a.id)!.criteria).toEqual([
      { text: 'first', done: true },
      { text: 'has ; semi', done: false },
      { text: 'third', done: true },
    ]);
    expect(env.tasks.find((t) => t.ref === b.id)!.criteria).toEqual([]);
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    const ci = EXPORT_CSV_COLUMNS.indexOf('criteria');
    expect(rows[0]![ci]).toBe('criteria');
    expect(col(rows.find((r) => col(r, 'ref') === a.id)!, 'criteria')).toBe('[x] first; [ ] has \\; semi; [x] third');
    expect(col(rows.find((r) => col(r, 'ref') === b.id)!, 'criteria')).toBe('');
    // old files without the key still parse
    expect(
      ExportEnvelopeSchema.parse({
        format: 'awm-export',
        version: 1,
        tasks: [{ ref: 'x', title: 't', status: 'todo' }],
      }).tasks[0]!.criteria,
    ).toBeUndefined();
  });

  it('yields several chunks that join into valid JSON, also for an empty project', () => {
    const { project } = seedBoard();
    expect([...svc.projectExport.chunks(project.id, 'json')].length).toBeGreaterThan(2);
    const empty = svc.projects.create({ name: 'empty' });
    const env = json(empty.id);
    expect(env.tasks).toEqual([]);
    expect(env.counts).toEqual({ tasks: 0, subtasks: 0 });
    expect(parseCsv(svc.projectExport.render(empty.id, 'csv'))).toHaveLength(1);
  });

  it('unknown project is a NotFoundError before any chunk', () => {
    expect(() => svc.projectExport.refs('nope')).toThrow(NotFoundError);
    expect(() => svc.projectExport.chunks('nope', 'json').next()).toThrow(NotFoundError);
  });

  it('CSV has the base columns, one row per task and parses back', () => {
    const { project, a, b } = seedBoard();
    const subs = svc.subtasks.add(a.id, { titles: ['one', 'two', 'three', 'four'] });
    svc.subtasks.update(subs[1]!.id, { status: 'in_progress' });
    svc.subtasks.update(subs[2]!.id, { status: 'done' });
    svc.subtasks.update(subs[3]!.id, { status: 'blocked' });
    svc.tasks.update(a.id, { description: 'line1\nline2, "quoted"', files: ['a;b.ts', 'c.ts'] });
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    expect(rows[0]).toEqual([...EXPORT_CSV_COLUMNS]);
    expect(rows).toHaveLength(4);
    const ra = rows.find((r) => col(r, 'ref') === a.id)!;
    expect(col(ra, 'title')).toBe('A open');
    expect(col(ra, 'description')).toBe('line1\nline2, "quoted"');
    expect(col(ra, 'labels')).toBe('bug; ui');
    expect(col(ra, 'milestone')).toBe('v1');
    expect(col(ra, 'estimate')).toBe('M');
    expect(col(ra, 'archived')).toBe('false');
    expect(col(ra, 'subtasks')).toBe('[ ] one\n[~] two\n[x] three\n[!] four');
    expect(col(ra, 'files')).toBe('a\\;b.ts; c.ts');
    expect(col(rows.find((r) => col(r, 'ref') === b.id)!, 'blocked_by')).toBe(a.id);
  });

  it('guards spreadsheet formulas in text cells', () => {
    const { project } = seedBoard();
    svc.tasks.create({ projectId: project.id, title: '=SUM(A1)', description: '@cmd' });
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    const row = rows.find((r) => r[1] === "'=SUM(A1)")!;
    expect(row[2]).toBe("'@cmd");
  });

  it('pages across the 200-task boundary without losing, duplicating or reordering tasks', () => {
    const { project } = svc.agents.register({ name: 'bulk', project: 'big' });
    const total = EXPORT_PAGE_SIZE * 2 + 5;
    for (let i = 0; i < total; i += 1) svc.tasks.create({ projectId: project.id, title: `T${i}` });
    const env = json(project.id);
    expect(env.tasks).toHaveLength(total);
    expect(new Set(env.tasks.map((t) => t.ref)).size).toBe(total);
    const sorted = [...env.tasks].sort((x, y) => x.position! - y.position! || (x.ref < y.ref ? -1 : 1));
    expect(env.tasks.map((t) => t.ref)).toEqual(sorted.map((t) => t.ref));
    expect(parseCsv(svc.projectExport.render(project.id, 'csv'))).toHaveLength(total + 1);
  });

  it('exports a subtask-heavy task', () => {
    const { project } = svc.agents.register({ name: 'sub', project: 'heavy' });
    const t = svc.tasks.create({ projectId: project.id, title: 'many' });
    svc.subtasks.add(t.id, { titles: Array.from({ length: 100 }, (_, i) => `s${i}`) });
    const env = json(project.id);
    expect(env.counts?.subtasks).toBe(100);
    expect(env.tasks[0]!.subtasks).toHaveLength(100);
    expect(env.tasks[0]!.subtasks![99]!.title).toBe('s99');
  });

  it('exports custom field definitions and values (archived fields too); omits both keys without fields', () => {
    const { project, a, b } = seedBoard();
    const plain = json(project.id);
    expect(Object.keys(plain)).not.toContain('customFields');
    expect(plain.tasks.every((t) => !('fields' in t))).toBe(true);

    svc.fields.create(project.id, { name: 'Note', type: 'text', onCard: true });
    svc.fields.create(project.id, {
      name: 'Severity',
      type: 'choice',
      options: [{ name: 'low', color: 'green' }, { name: 'high' }],
    });
    svc.fields.create(project.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'api' }] });
    svc.fields.create(project.id, { name: 'Hot', type: 'boolean' });
    svc.fields.create(project.id, { name: 'Old', type: 'number' });
    svc.tasks.update(a.id, { fields: { Note: '=SUM(1)', Severity: 'high', Areas: ['api', 'ui'], Hot: true, Old: 3 } });
    svc.tasks.update(b.id, { fields: { Severity: 'low' } });
    svc.fields.update(svc.fields.getByName(project.id, 'Old')!.id, { archived: true });

    const text = svc.projectExport.render(project.id, 'json');
    const keys = Object.keys(JSON.parse(text));
    expect(keys.indexOf('customFields')).toBe(keys.indexOf('relations') + 1);
    expect(keys[keys.length - 1]).toBe('tasks');
    const env = json(project.id);
    const flags = { required: false, inList: false, filterable: false };
    expect(env.customFields).toEqual([
      { name: 'Note', type: 'text', options: [], ...flags, onCard: true, archived: false },
      {
        name: 'Severity',
        type: 'choice',
        options: [
          { name: 'low', color: 'green' },
          { name: 'high', color: expect.any(String) },
        ],
        ...flags,
        onCard: false,
        archived: false,
      },
      {
        name: 'Areas',
        type: 'multi_choice',
        options: [
          { name: 'ui', color: expect.any(String) },
          { name: 'api', color: expect.any(String) },
        ],
        ...flags,
        onCard: false,
        archived: false,
      },
      { name: 'Hot', type: 'boolean', options: [], ...flags, onCard: false, archived: false },
      { name: 'Old', type: 'number', options: [], ...flags, onCard: false, archived: true },
    ]);
    const byTitle = (t: string) => env.tasks.find((x) => x.title === t)!;
    expect(byTitle('A open').fields).toEqual({
      Note: '=SUM(1)',
      Severity: 'high',
      Areas: ['ui', 'api'],
      Hot: true,
      Old: 3,
    });
    expect(byTitle('B done').fields).toEqual({ Severity: 'low' });
    expect(byTitle('C archived').fields).toEqual({});
    const taskKeys = Object.keys(JSON.parse(text).tasks[0]);
    expect(taskKeys[taskKeys.length - 1]).toBe('fields');
  });

  /** Three sprints (completed / active / planned, created out of date order) and tasks in two of them. */
  function seedSprints(projectId: string, a: { id: string }, b: { id: string }) {
    const old = svc.sprints.create(projectId, {
      name: 'Sprint 1',
      goal: 'Old goal',
      startDate: '2026-01-01',
      endDate: '2026-01-14',
    });
    const now = svc.sprints.create(projectId, { name: 'Sprint 2', startDate: '2026-02-01', endDate: '2026-02-14' });
    svc.sprints.create(projectId, { name: 'Sprint 3', goal: '=cmd', startDate: '2026-03-01', endDate: '2026-03-14' });
    svc.tasks.update(b.id, { sprintId: old.id });
    svc.sprints.start(old.id);
    svc.sprints.complete(old.id, { openTasks: 'keep' });
    svc.sprints.start(now.id);
    svc.tasks.update(a.id, { sprintId: now.id });
  }

  it('exports sprints (all states, by start date) and each task sprint name; omits both keys without sprints', () => {
    const { project, a, b } = seedBoard();
    const plain = json(project.id);
    expect(Object.keys(plain)).not.toContain('sprints');
    expect(plain.tasks.every((t) => !('sprint' in t))).toBe(true);
    expect(parseCsv(svc.projectExport.render(project.id, 'csv'))[0]).toEqual([...EXPORT_CSV_COLUMNS]);

    seedSprints(project.id, a, b);
    const text = svc.projectExport.render(project.id, 'json');
    const keys = Object.keys(JSON.parse(text));
    expect(keys.indexOf('sprints')).toBe(keys.indexOf('relations') + 1);
    expect(keys[keys.length - 1]).toBe('tasks');
    const env = json(project.id);
    expect(env.sprints).toEqual([
      { name: 'Sprint 1', goal: 'Old goal', startDate: '2026-01-01', endDate: '2026-01-14', state: 'completed' },
      { name: 'Sprint 2', goal: null, startDate: '2026-02-01', endDate: '2026-02-14', state: 'active' },
      { name: 'Sprint 3', goal: '=cmd', startDate: '2026-03-01', endDate: '2026-03-14', state: 'planned' },
    ]);
    const byTitle = (t: string) => env.tasks.find((x) => x.title === t)!;
    expect(byTitle('A open').sprint).toBe('Sprint 2');
    expect(byTitle('B done').sprint).toBe('Sprint 1');
    expect(byTitle('C archived').sprint).toBeNull();
    const taskKeys = Object.keys(JSON.parse(text).tasks[0]);
    expect(taskKeys[taskKeys.length - 1]).toBe('sprint');
  });

  it('appends one sprint CSV column after the base columns and before the field: columns', () => {
    const { project, a, b } = seedBoard();
    svc.fields.create(project.id, { name: 'Note', type: 'text' });
    seedSprints(project.id, a, b);
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    expect(rows[0]!.slice(EXPORT_CSV_COLUMNS.length)).toEqual(['sprint', 'field:Note']);
    const sprintOf = (title: string) => rows.find((r) => r[1] === title)![EXPORT_CSV_COLUMNS.length];
    expect(sprintOf('A open')).toBe('Sprint 2');
    expect(sprintOf('B done')).toBe('Sprint 1');
    expect(sprintOf('C archived')).toBe('');
    expect(rows.every((r) => r.length === EXPORT_CSV_COLUMNS.length + 2)).toBe(true);
  });

  it('appends one field:<name> CSV column per definition after the base columns', () => {
    const { project, a } = seedBoard();
    svc.fields.create(project.id, { name: 'Note', type: 'text' });
    svc.fields.create(project.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'a;b' }] });
    svc.fields.create(project.id, { name: 'Hot', type: 'boolean' });
    svc.fields.create(project.id, { name: 'Size', type: 'number' });
    svc.tasks.update(a.id, { fields: { Note: '=1+1', Areas: ['ui', 'a;b'], Hot: false, Size: 2.5 } });
    const rows = parseCsv(svc.projectExport.render(project.id, 'csv'));
    expect(rows[0]!.slice(EXPORT_CSV_COLUMNS.length)).toEqual(['field:Note', 'field:Areas', 'field:Hot', 'field:Size']);
    const row = rows.find((r) => r[1] === 'A open')!;
    expect(row.slice(EXPORT_CSV_COLUMNS.length)).toEqual(["'=1+1", 'ui; a\\;b', 'false', '2.5']);
    const other = rows.find((r) => r[1] === 'B done')!;
    expect(other.slice(EXPORT_CSV_COLUMNS.length)).toEqual(['', '', '', '']);
    expect(rows.every((r) => r.length === EXPORT_CSV_COLUMNS.length + 4)).toBe(true);
  });

  it('buildExportTask and exportCsvRow are pure and usable on their own', () => {
    const t = buildExportTask({
      id: 'r1',
      title: 'x',
      description: null,
      status: 'todo',
      priority: 'p1',
      estimate: 45,
      archivedAt: null,
      labels: [],
      milestone: null,
      blockedBy: [],
      position: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
      assignee: null,
      notes: null,
      noteEntries: [],
      comments: [],
      summary: null,
      files: [],
      commits: [],
      prs: [],
      externalRef: null,
      subtasks: [],
    });
    expect(t.ref).toBe('r1');
    expect(exportCsvRow(t)).toHaveLength(EXPORT_CSV_COLUMNS.length);
    expect(exportCsvRow(t)[EXPORT_CSV_COLUMNS.indexOf('estimate')]).toBe('45');
  });

  it('guards id cells starting with - and the importer reads them back', () => {
    const t = buildExportTask({
      id: '-r1',
      title: 'x',
      description: null,
      status: 'todo',
      priority: 'p2',
      estimate: null,
      archivedAt: null,
      labels: [],
      milestone: null,
      blockedBy: ['-r0'],
      position: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
      assignee: null,
      notes: null,
      noteEntries: [],
      comments: [],
      summary: null,
      files: [],
      commits: [],
      prs: [],
      externalRef: null,
      subtasks: [],
    });
    const row = exportCsvRow(t);
    expect(row[EXPORT_CSV_COLUMNS.indexOf('ref')]).toBe("'-r1");
    expect(col(row, 'ref')).toBe('-r1');
    expect(col(row, 'blocked_by')).toBe('-r0');
  });
});
