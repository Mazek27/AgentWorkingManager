import { readFileSync } from 'node:fs';
import type { ImportOptions, ImportRequest } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { InvalidInputError } from '../errors.js';
import { EventBus } from '../events.js';
import { stringifyCsv } from './csv.js';
import { createServices, type Services } from './index.js';
import { parseCsvImport } from './project-import/csv-import.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/import/${name}.csv`, import.meta.url), 'utf8');
const parse = (content: string, options: ImportOptions = {}) => parseCsvImport(content, options);
const byTitle = (draft: ReturnType<typeof parse>, title: string) => draft.tasks.find((t) => t.title === title)!;

describe('csv import: presets', () => {
  it('detects and imports the AWM export format (guard stripped, lists split with escapes)', () => {
    const d = parse(fixture('awm'));
    expect(d.detected.preset).toBe('awm');
    expect(d.errors).toEqual([]);
    expect(d.tasks).toHaveLength(3);
    const a = byTitle(d, 'Set up the build');
    expect(a).toMatchObject({
      ref: 'aaa111',
      description: 'Wire the CI, then ship',
      status: 'done',
      priority: 'p1',
      estimate: 'M',
      labels: ['backend', 'ci'],
      milestone: 'v1.0',
      archived: true,
      dueDate: '2026-10-01',
      parentRef: null,
      notes: 'Done on Monday',
      original: { createdAt: '2026-09-01T08:00:00.000Z', externalRef: 'GH-12' },
    });
    expect(a.subtasks.map((s) => [s.title, s.status])).toEqual([
      ['Add workflow', 'done'],
      ['Cache dependencies', 'todo'],
    ]);
    const b = byTitle(d, '=Fix the login bug');
    expect(b).toMatchObject({
      status: 'in_progress',
      priority: 'p0',
      estimate: 120,
      blockedBy: ['aaa111'],
      parentRef: 'aaa111',
      dueDate: '2026-10-15',
    });
    expect(b.labels).toEqual(['backend; auth', 'urgent']);
    expect(b.subtasks.map((s) => s.status)).toEqual(['in_progress', 'blocked', 'done']);
    const c = byTitle(d, 'Write the docs');
    expect(c.notes).toBe('-draft only');
    expect(c.blockedBy).toEqual(['aaa111', 'bbb222']);
    // key is ignored silently; assignee etc. are listed as unmapped columns
    expect(d.ignoredFields).toEqual({});
    expect(d.columns.find((x) => x.header === 'key')?.field).toBe('key');
    expect(d.columns.find((x) => x.header === 'assignee')?.field).toBeNull();
  });

  it('detects Jira: repeated Labels merge, seconds estimates, priorities, due date, parent', () => {
    const d = parse(fixture('jira'));
    expect(d.detected.preset).toBe('jira');
    expect(d.rows).toBe(4);
    expect(d.skipped).toBe(1);
    expect(d.warnings).toContainEqual({ row: 5, message: 'Empty title: row skipped' });
    const login = byTitle(d, 'Login page crashes');
    expect(login).toMatchObject({
      ref: 'PROJ-1',
      status: 'in_progress',
      priority: 'p0',
      estimate: 120,
      dueDate: '2026-10-20',
    });
    expect(login.labels).toEqual(['auth', 'urgent']);
    expect(login.description).toBe('Steps:\n1. Open the page');
    expect(login.original.createdAt).toBeTruthy();
    expect(byTitle(d, 'Add dark mode')).toMatchObject({
      priority: 'p2',
      estimate: 1440,
      parentRef: 'PROJ-1',
      labels: ['ui'],
    });
    expect(byTitle(d, 'Release notes')).toMatchObject({ status: 'done', priority: 'p3' });
    expect(d.ignoredFields).toEqual({});
    expect(d.columns.filter((c) => c.field === 'labels').map((c) => c.index)).toEqual([10, 11, 12]);
    expect(d.columns.find((c) => c.header === 'Assignee')?.field).toBeNull();
  });

  it('detects Asana: Completed At makes done, parent resolved by title, tags split', () => {
    const d = parse(fixture('asana'));
    expect(d.detected.preset).toBe('asana');
    const plan = byTitle(d, 'Plan the launch');
    expect(plan).toMatchObject({
      ref: '1201',
      status: 'todo',
      labels: ['marketing', 'launch'],
      dueDate: '2026-11-01',
      description: 'Kick-off list',
    });
    const venue = byTitle(d, 'Book the venue');
    expect(venue).toMatchObject({ status: 'done', parentRef: '1201' });
    expect(venue.original.completedAt).toBe('2026-09-10T12:00:00.000Z');
    expect(byTitle(d, 'Send invitations').parentRef).toBe('1201');
    // Backlog maps to todo, Doing to in_progress (overridden by the completion), Someday is unknown
    expect(d.statusValues).toEqual([
      { value: 'Backlog', count: 1, mapsTo: 'todo' },
      { value: 'Doing', count: 1, mapsTo: 'in_progress' },
      { value: 'Someday', count: 1, mapsTo: null },
    ]);
    expect(d.warnings).toEqual([{ row: 4, message: 'Status "Someday" is not recognised: imported as todo' }]);
  });

  it('detects Trello CSV: list -> status, checklist lines -> subtasks', () => {
    const d = parse(fixture('trello'));
    expect(d.detected.preset).toBe('trello-csv');
    const logo = byTitle(d, 'Design the logo');
    expect(logo).toMatchObject({
      ref: 'c1',
      status: 'in_progress',
      labels: ['design', 'brand'],
      dueDate: '2026-12-01',
      original: { externalRef: 'https://trello.com/c/c1' },
    });
    expect(logo.subtasks.map((s) => [s.title, s.status])).toEqual([
      ['Sketch', 'done'],
      ['Colour', 'todo'],
      ['Review', 'todo'],
    ]);
    expect(d.statusValues.map((s) => [s.value, s.mapsTo])).toEqual([
      ['Doing', 'in_progress'],
      ['To Do', 'todo'],
      ['Archive', null],
    ]);
  });

  it('falls back to generic (semicolon delimiter sniffed) and needs a manual mapping', () => {
    const none = parse(fixture('generic'));
    expect(none.detected.preset).toBe('generic');
    expect(none.tasks).toEqual([]);
    expect(none.errors).toEqual([{ message: 'No column is mapped to the title: map one' }]);
    expect(none.columns.map((c) => c.header)).toEqual(['Item', 'Stage', 'Importance', 'Effort', 'Tags']);
    expect(none.columns[0]!.sample).toEqual(['Write the report', 'Plan the offsite']);

    const d = parse(fixture('generic'), {
      columns: ['title', 'status', 'priority', 'estimate', 'labels'],
      statusMap: { wip: 'in_progress', parked: 'blocked' },
      priorityMap: { meh: 'p3' },
    });
    expect(d.errors).toEqual([
      { row: 3, message: 'Invalid estimate "soon" (use S, M, L, XL, minutes, 30m, 2h or 1d)' },
    ]);
    expect(byTitle(d, 'Write the report')).toMatchObject({
      status: 'in_progress',
      priority: 'p0',
      estimate: 180,
      labels: ['a', 'b'],
    });
    expect(byTitle(d, 'Plan the offsite')).toMatchObject({ status: 'blocked', priority: 'p3', estimate: null });
    expect(d.statusValues).toEqual([
      { value: 'WIP', count: 1, mapsTo: 'in_progress' },
      { value: 'Parked', count: 1, mapsTo: 'blocked' },
    ]);
  });
});

describe('csv import: mapping and values', () => {
  it('options.columns overrides the detection (null ignores a column)', () => {
    const csv = 'Title,Notes\nOne,hello\n';
    const d = parse(csv, { columns: ['title', 'description'] });
    expect(byTitle(d, 'One').description).toBe('hello');
    expect(parse(csv, { columns: ['title', null] }).columns.map((c) => c.field)).toEqual(['title', null]);
  });

  it('headerless files need a mapping and number the rows from 1', () => {
    const csv = 'One,todo\nTwo,done\n';
    expect(parse(csv, { hasHeader: false }).errors[0]!.message).toMatch(/no header row/);
    const d = parse(csv, { hasHeader: false, columns: ['title', 'status'] });
    expect(d.tasks.map((t) => [t.row, t.title, t.status])).toEqual([
      [1, 'One', 'todo'],
      [2, 'Two', 'done'],
    ]);
    expect(d.columns.map((c) => c.header)).toEqual(['Column 1', 'Column 2']);
  });

  it('handles a BOM, CRLF, ragged rows and quoted newlines', () => {
    const csv = '﻿title,description,status\r\nA,"line1\r\nline2",done\r\nB\r\n\r\nC,x\r\n';
    const d = parse(csv);
    expect(d.tasks.map((t) => t.title)).toEqual(['A', 'B', 'C']);
    expect(d.tasks[0]).toMatchObject({ description: 'line1\r\nline2', status: 'done' });
    expect(d.tasks[1]).toMatchObject({ description: null, status: 'todo' });
  });

  it('reads estimate forms and archived / due date values, warning on the unreadable ones', () => {
    const csv = stringifyCsv([
      ['title', 'estimate', 'archived', 'due_date', 'priority'],
      ['a', 'xl', 'yes', '2026-12-24T10:00:00Z', 'Highest'],
      ['b', '1h 30m', 'maybe', '31/31/2026', 'whenever'],
      ['c', '45', '', '', ''],
    ]);
    const d = parse(csv);
    expect(d.errors).toEqual([]);
    expect(d.tasks.map((t) => t.estimate)).toEqual(['XL', 90, 45]);
    expect(d.tasks.map((t) => t.archived)).toEqual([true, false, false]);
    expect(d.tasks.map((t) => t.dueDate)).toEqual(['2026-12-24', null, null]);
    expect(d.tasks.map((t) => t.priority)).toEqual(['p0', 'p2', 'p2']);
    expect(d.warnings.map((w) => w.message)).toEqual([
      'Priority "whenever" is not recognised: imported as p2',
      'Archived "maybe" is not true / false: imported unarchived',
      'Due date "31/31/2026" is not a date: dropped',
    ]);
    expect(d.warnings.every((w) => w.row === 3)).toBe(true);
  });

  it('ignores the key column silently; field: columns carry raw cells', () => {
    const csv = 'title,key,sprint,criteria,field:Size\nA,X-1,S1,[ ] c,L\nB,X-2,,,\n';
    const d = parse(csv);
    expect(d.ignoredFields).toEqual({});
    expect(d.tasks.map((t) => t.sprint)).toEqual(['S1', null]);
    expect(d.tasks.map((t) => t.fields)).toEqual([{ Size: 'L' }, {}]);
  });

  it('keeps a duplicate-title decision to the service and only skips empty titles', () => {
    const d = parse('title\nA\nA\n\n,\n');
    expect(d.tasks.map((t) => t.title)).toEqual(['A', 'A']);
    expect(d.skipped).toBe(1);
  });

  it('rejects an empty file', () => {
    expect(() => parse('')).toThrow(InvalidInputError);
  });

  it('only strips the spreadsheet guard for the AWM preset', () => {
    const awm = parse("title,status\n'=A,todo\n");
    expect(awm.tasks[0]!.title).toBe('=A');
    const generic = parse("Item,Foo\n'=A,todo\n", { columns: ['title', null] });
    expect(generic.tasks[0]!.title).toBe("'=A");
  });
});

describe('csv import through the service', () => {
  let svc: Services;
  let sqlite: ReturnType<typeof openDb>['sqlite'];
  beforeEach(() => {
    const opened = openDb(':memory:');
    sqlite = opened.sqlite;
    svc = createServices(opened.db, new EventBus());
  });
  afterEach(() => sqlite.close());

  const run = (name: string, options: ImportOptions = {}, dryRun = false) => {
    const project = svc.projects.getOrCreateByName('target');
    const request: ImportRequest = { source: 'csv', content: fixture(name), dryRun, options };
    return svc.projectImport.run(project.id, request);
  };

  it.each(['awm', 'jira', 'asana', 'trello'])('imports the %s fixture', (name) => {
    const dry = run(name, {}, true);
    expect(dry.ok).toBe(true);
    expect(dry.columns?.length).toBeGreaterThan(3);
    expect(dry.statusValues).toBeDefined();
    const real = run(name);
    expect(real.ok).toBe(true);
    expect(real.created?.tasks).toBe(dry.counts.tasks);
  });

  it('imports the generic fixture with a manual mapping', () => {
    const result = run('generic', { columns: ['title', 'status', 'priority', null, 'labels'] });
    expect(result.ok).toBe(true);
    expect(result.created?.tasks).toBe(2);
  });

  it('wires parents, due dates and subtasks of the Jira fixture', () => {
    const result = run('jira');
    expect(result.counts.tasks).toBe(3);
    const env = JSON.parse(svc.projectExport.render(svc.projects.getOrCreateByName('target').id, 'json', {}));
    const dark = env.tasks.find((t: { title: string }) => t.title === 'Add dark mode');
    const login = env.tasks.find((t: { title: string }) => t.title === 'Login page crashes');
    expect(dark.parentRef).toBe(login.ref);
    expect(login.dueDate).toBe('2026-10-20');
  });
  it('round-trips the handoff, links and completion of an AWM CSV export', () => {
    const { agent, project } = svc.agents.register({ name: 'alice', project: 'source' });
    const t = svc.tasks.create({ projectId: project.id, title: 'Ship it' });
    svc.tasks.update(
      t.id,
      {
        status: 'done',
        summary: { changed: 'did it; really', remaining: 'nothing' },
        files: ['src/a.ts', 'src/b.ts'],
        commits: ['abcdef1'],
        prs: ['https://github.com/o/r/pull/1'],
      },
      { agentId: agent.id },
    );
    const csv = svc.projectExport.render(project.id, 'csv');
    const dest = svc.projects.getOrCreateByName('target');
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result).toMatchObject({ ok: true, detected: { preset: 'awm' } });
    expect(result.warnings).toEqual([]);
    const back = JSON.parse(svc.projectExport.render(dest.id, 'json', {})).tasks[0];
    expect(back).toMatchObject({
      title: 'Ship it',
      status: 'done',
      summary: { changed: 'did it; really', remaining: 'nothing' },
      links: { files: ['src/a.ts', 'src/b.ts'], commits: ['abcdef1'], prs: ['https://github.com/o/r/pull/1'] },
    });
    expect(back.completedAt).toEqual(expect.any(String));
  });

  it('imports field: columns by type, warns once for a field without definition and drops bad cells', () => {
    const dest = svc.projects.getOrCreateByName('target');
    svc.fields.create(dest.id, { name: 'Severity', type: 'choice', options: [{ name: 'low' }, { name: 'high' }] });
    svc.fields.create(dest.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'api' }] });
    svc.fields.create(dest.id, { name: 'Hot', type: 'boolean' });
    svc.fields.create(dest.id, { name: 'Size', type: 'number' });
    const csv =
      'title,field:Severity,field:Areas,field:Hot,field:Size,field:Ghost\nA,High,"ui; api",yes,3,x\nB,urgent,"api, nope",maybe,big,y\n';
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result.ok).toBe(true);
    const messages = result.warnings.map((w) => w.message);
    expect(messages.filter((m) => m.includes('"Ghost"'))).toEqual([
      'Custom field "Ghost" is not defined in the project: values dropped',
    ]);
    expect(messages).toContain('Field Hot (boolean): expected true or false: dropped');
    expect(messages.some((m) => m.startsWith('Field Severity: unknown option "urgent"'))).toBe(true);
    expect(messages.some((m) => m.startsWith('Field Areas: unknown option "nope"'))).toBe(true);
    expect(messages.some((m) => m.startsWith('Field Size (number)'))).toBe(true);
    const env = JSON.parse(svc.projectExport.render(dest.id, 'json'));
    expect(env.tasks.find((t: { title: string }) => t.title === 'A').fields).toEqual({
      Severity: 'high',
      Areas: ['ui', 'api'],
      Hot: true,
      Size: 3,
    });
    expect(env.tasks.find((t: { title: string }) => t.title === 'B').fields).toEqual({});
  });

  it('round-trips an AWM CSV export with field columns (lists with escapes, guarded text)', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    svc.fields.create(project.id, { name: 'Note', type: 'text' });
    svc.fields.create(project.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'a;b' }] });
    svc.tasks.create({ projectId: project.id, title: 'T', fields: { Note: '=1+1', Areas: ['ui', 'a;b'] } });
    const csv = svc.projectExport.render(project.id, 'csv');
    const dest = svc.projects.getOrCreateByName('target');
    svc.fields.create(dest.id, { name: 'Note', type: 'text' });
    svc.fields.create(dest.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'a;b' }] });
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result.warnings).toEqual([]);
    const env = JSON.parse(svc.projectExport.render(dest.id, 'json'));
    expect(env.tasks[0].fields).toEqual({ Note: '=1+1', Areas: ['ui', 'a;b'] });
  });

  it('creates a planned sprint (default dates, one warning) for a sprint column value found nowhere, and reuses existing ones', () => {
    const dest = svc.projects.getOrCreateByName('target');
    svc.sprints.create(dest.id, { name: 'Existing', startDate: '2026-04-01', endDate: '2026-04-14' });
    const csv = 'title,sprint\nA,Sprint X\nB,sprint x\nC,existing\nD,\n';
    const dry = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: true });
    expect(dry.counts.sprintsNew).toEqual(['Sprint X']);
    expect(dry.warnings.map((w) => w.message)).toEqual([
      'Sprint "Sprint X" not found in the project or the file: created as planned with default dates',
    ]);
    expect(svc.sprints.list(dest.id)).toHaveLength(1);
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result.warnings).toEqual(dry.warnings);
    const sprints = svc.sprints.list(dest.id);
    expect(sprints.map((x) => [x.name, x.state])).toEqual(
      expect.arrayContaining([
        ['Sprint X', 'planned'],
        ['Existing', 'planned'],
      ]),
    );
    const env = JSON.parse(svc.projectExport.render(dest.id, 'json'));
    expect(env.tasks.map((t: { title: string; sprint: string | null }) => [t.title, t.sprint])).toEqual([
      ['A', 'Sprint X'],
      ['B', 'Sprint X'],
      ['C', 'Existing'],
      ['D', null],
    ]);
  });

  it('round-trips criteria of an AWM CSV export (tick state, `;`, leading `=`) and reads unmarked items as unticked', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    const t = svc.tasks.create({ projectId: project.id, title: 'With criteria' });
    const cs = svc.criteria.add(t.id, { texts: ['plain', 'has ; semi', '=starts with eq', '-dash'] });
    svc.criteria.update(cs[1]!.id, { done: true });
    svc.criteria.update(cs[2]!.id, { done: true });
    svc.tasks.create({ projectId: project.id, title: 'No criteria' });
    const csv = svc.projectExport.render(project.id, 'csv');
    const dest = svc.projects.getOrCreateByName('target');
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result.warnings).toEqual([]);
    const env = JSON.parse(svc.projectExport.render(dest.id, 'json'));
    const crit = (title: string) => env.tasks.find((x: { title: string }) => x.title === title).criteria;
    expect(crit('With criteria')).toEqual([
      { text: 'plain', done: false },
      { text: 'has ; semi', done: true },
      { text: '=starts with eq', done: true },
      { text: '-dash', done: false },
    ]);
    expect(crit('No criteria')).toEqual([]);

    const d = parse('title,criteria\nT,"[x] done one; plain item; [ ] open one"\n');
    expect(d.ignoredFields).toEqual({});
    expect(d.tasks[0]!.criteria).toEqual([
      { text: 'done one', done: true },
      { text: 'plain item', done: false },
      { text: 'open one', done: false },
    ]);
  });

  it('round-trips an AWM CSV export with the sprint column', () => {
    const { project } = svc.agents.register({ name: 'alice', project: 'source' });
    svc.sprints.create(project.id, { name: 'Sprint 1', startDate: '2026-01-01', endDate: '2026-01-14' });
    svc.tasks.create({ projectId: project.id, title: 'In sprint', sprint: 'Sprint 1' });
    svc.tasks.create({ projectId: project.id, title: 'In backlog' });
    const csv = svc.projectExport.render(project.id, 'csv');
    const dest = svc.projects.getOrCreateByName('target');
    svc.sprints.create(dest.id, { name: 'sprint 1', startDate: '2026-06-01', endDate: '2026-06-14' });
    const result = svc.projectImport.run(dest.id, { source: 'csv', content: csv, dryRun: false });
    expect(result.warnings).toEqual([]);
    const env = JSON.parse(svc.projectExport.render(dest.id, 'json'));
    expect(env.tasks.map((t: { title: string; sprint: string | null }) => [t.title, t.sprint])).toEqual([
      ['In sprint', 'sprint 1'],
      ['In backlog', null],
    ]);
  });
});
