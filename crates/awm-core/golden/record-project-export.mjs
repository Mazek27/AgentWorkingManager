// Records the golden output of the Node project export (packages/server/src/services/project-export.ts, csv.ts) for
// the Rust port (crates/awm-core/src/services/project_export/tests.rs, csv tests):
//   node --experimental-transform-types --import ./crates/awm-core/golden/register-ts.mjs crates/awm-core/golden/record-project-export.mjs
// (needs packages/server dependencies installed). The fixture is built through the Node services, then the rows the
// export reads are dumped as `project-export/seed.json`; the Rust test inserts the very same rows (rowid order kept)
// and must produce the very same bytes. Ids and times are whatever the Node run produced; they are in the seed.
// Never edit anything under project-export/ by hand, never re-record it to make the Rust side pass.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const src = (p) => import(pathToFileURL(join(repo, 'packages/server/src', p)).href);
const { openDb } = await src('db/index.ts');
const { EventBus } = await src('events.ts');
const { createServices } = await src('services/index.ts');
const csv = await src('services/csv.ts');
const { serverVersion } = await src('util.ts');

const out = join(here, 'project-export');
mkdirSync(out, { recursive: true });
const write = (name, text) => writeFileSync(join(out, name), text);

const opened = openDb(':memory:');
const svc = createServices(opened.db, new EventBus());
const sqlite = opened.sqlite;

// ---- main fixture: every feature the export has -------------------------------------------------------------------
const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
const bob = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
const actor = { agentId: agent.id };
svc.labels.create(project.id, { name: 'bug' });
svc.labels.create(project.id, { name: 'ui' });
svc.labels.create(project.id, { name: 'a,b;"c"' });
svc.appTypes.create(project.id, { name: 'Web' });
svc.appTypes.create(project.id, { name: 'API, "v2"' });
const m = svc.milestones.create(project.id, {
  name: 'v1',
  description: 'first, "release"\nsecond line',
  dueDate: '2026-12-01',
  appType: 'Web',
});
svc.milestones.create(project.id, { name: 'Zażółć 日本語' });

const a = svc.tasks.create({
  projectId: project.id,
  title: 'A open',
  labels: ['bug', 'ui', 'a,b;"c"'],
  milestoneId: m.id,
  estimate: 'M',
  description: 'line1\nline2, "quoted"\r\nline3\ttab',
  dueDate: '2026-11-05',
  appType: 'API, "v2"',
});
const b = svc.tasks.create({ projectId: project.id, title: 'B done', status: 'done', blockedBy: [a.id] });
const c = svc.tasks.create({ projectId: project.id, title: 'C archived', status: 'done', estimate: 45 });
svc.tasks.update(c.id, { archived: true });
const d = svc.tasks.create({ projectId: project.id, title: 'D trashed' });
svc.tasks.delete(d.id);
const kid = svc.tasks.create({ projectId: project.id, title: 'Kid of A', parentId: a.id });
svc.tasks.claim(kid.id, bob.id);
svc.tasks.create({ projectId: project.id, title: '=SUM(A1)', description: '@cmd' });
svc.tasks.create({ projectId: project.id, title: '+1', description: '-1' });
svc.tasks.create({ projectId: project.id, title: "'=x", description: '\ttab first' });
svc.tasks.create({ projectId: project.id, title: 'Zażółć gęślą jaźń — 日本語 😀', description: 'ünïcödé, “smart”' });
svc.tasks.create({ projectId: project.id, title: 'p1 task', priority: 'p1', notes: 'plain notes' });

// subtasks, notes, entries, handoff, links
const subs = svc.subtasks.add(a.id, {
  titles: [
    { title: 'one', estimate: 'S', model: 'sonnet' },
    'two',
    'three',
    'four',
    { title: 'five;semi', model: 'opus' },
  ],
});
svc.subtasks.update(subs[0].id, { status: 'done', notes: 'sub notes', files: ['src/x.ts'], commits: ['abcdef1'] });
svc.subtasks.update(subs[1].id, { status: 'in_progress' });
svc.subtasks.update(subs[2].id, { status: 'done' });
svc.subtasks.update(subs[3].id, { status: 'blocked' });
const gone = svc.subtasks.add(a.id, { titles: ['gone'] })[0];
svc.tasks.addNote(a.id, { text: 'gone entry', subtaskId: gone.id }, actor);
svc.subtasks.delete(gone.id);
svc.tasks.addNote(a.id, { text: 'task entry' }, actor);
svc.tasks.addNote(a.id, { text: 'sub entry, "q"', subtaskId: subs[1].id }, actor);
svc.tasks.addNote(a.id, { text: 'by user' });
svc.tasks.update(
  a.id,
  {
    status: 'done',
    summary: { changed: 'did it, "really"', remaining: 'nothing\nelse' },
    files: ['a.ts', 'b;c.ts'],
    prs: ['https://github.com/o/r/pull/1'],
    commits: ['deadbeef'],
    notes: 'task notes',
  },
  actor,
);
svc.tasks.update(a.id, { status: 'in_progress' }, actor);
svc.tasks.update(a.id, { status: 'done' }, actor);

// comments (one deleted), criteria, documents (two versions), relations
const c1 = svc.comments.add(a.id, { body: 'first' }, actor).comment;
const cg = svc.comments.add(a.id, { body: 'gone' }, actor).comment;
svc.comments.add(a.id, { body: 'last, "q"\nnl' }, actor);
svc.comments.remove(cg.id, actor);
void c1;
const cs = svc.criteria.add(a.id, { texts: ['first', 'has ; semi', 'third', '=formula'] });
svc.criteria.update(cs[0].id, { done: true });
svc.criteria.update(cs[2].id, { done: true });
svc.documents.attach(a.id, { name: 'spec.md', content: 'v1' });
svc.documents.attach(a.id, { name: 'spec.md', content: 'v2, "x"\nline' });
svc.documents.attach(b.id, { name: 'a.txt', content: 'only' });
svc.relations.link(kid.id, { kind: 'duplicates', targets: [b.id] });
svc.relations.link(a.id, { kind: 'relates', targets: [c.id] });

// custom fields (one archived) and sprints (all states, created out of date order)
svc.fields.create(project.id, { name: 'Note', type: 'text', onCard: true });
svc.fields.create(project.id, {
  name: 'Severity',
  type: 'choice',
  options: [{ name: 'low', color: 'green' }, { name: 'high' }],
});
svc.fields.create(project.id, { name: 'Areas', type: 'multi_choice', options: [{ name: 'ui' }, { name: 'a;b' }] });
svc.fields.create(project.id, { name: 'Hot', type: 'boolean' });
svc.fields.create(project.id, { name: 'Old', type: 'number' });
svc.fields.create(project.id, { name: 'Size', type: 'number' });
svc.fields.create(project.id, { name: 'Due', type: 'date' });
svc.tasks.update(a.id, {
  fields: { Note: '=SUM(1)', Severity: 'high', Areas: ['a;b', 'ui'], Hot: false, Old: 3, Size: 2.5, Due: '2026-05-06' },
});
svc.tasks.update(b.id, { fields: { Severity: 'low', Size: 1000000 } });
svc.fields.update(svc.fields.getByName(project.id, 'Old').id, { archived: true });

const old = svc.sprints.create(project.id, {
  name: 'Sprint 1',
  goal: 'Old goal',
  startDate: '2026-01-01',
  endDate: '2026-01-14',
});
const cur = svc.sprints.create(project.id, { name: 'Sprint 2', startDate: '2026-02-01', endDate: '2026-02-14' });
svc.sprints.create(project.id, { name: 'Sprint 3', goal: '=cmd', startDate: '2026-03-01', endDate: '2026-03-14' });
svc.tasks.update(b.id, { sprintId: old.id });
svc.sprints.start(old.id);
svc.sprints.complete(old.id, { openTasks: 'keep' });
svc.sprints.start(cur.id);
svc.tasks.update(a.id, { sprintId: cur.id });

// ---- paging project: 405 live tasks (two full pages of 200 and a short third), nothing else ---------------------------
const big = svc.agents.register({ name: 'bulk', project: 'big' }).project;
for (let i = 0; i < 405; i += 1) svc.tasks.create({ projectId: big.id, title: `T${i}` });
// ---- empty project --------------------------------------------------------------------------------------------------
const empty = svc.projects.create({ name: 'empty' });
// ---- a project with a key but no tasks yet is the empty one; a project with other key is `big` ---------------------

// ---- seed: the rows the export reads, in rowid order -------------------------------------------------------------
const ids = { project: project.id, big: big.id, empty: empty.id };
const dump = (table, where = '1=1') => ({
  name: table,
  rows: sqlite.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY rowid`).all(),
});
const q = (v) => `'${v}'`;
const projectIds = [ids.project, ids.big, ids.empty].map(q).join(',');
const seed = {
  ids,
  tables: [
    dump('projects', `id IN (${projectIds})`),
    dump('agents', `project_id IN (${projectIds})`),
    dump('app_types', `project_id IN (${projectIds})`),
    dump('milestones', `project_id IN (${projectIds})`),
    dump('labels', `project_id IN (${projectIds})`),
    dump('sprints', `project_id IN (${projectIds})`),
    dump('custom_fields', `project_id IN (${projectIds})`),
    dump('tasks', `project_id IN (${projectIds})`),
    dump('subtasks', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_labels', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_dependencies', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_relations', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_comments', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_criteria', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('note_entries', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_documents', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    dump('task_field_values', `task_id IN (SELECT id FROM tasks WHERE project_id IN (${projectIds}))`),
    // the export reads only task-level status activity of done tasks
    dump(
      'activity',
      `project_id = ${q(ids.project)} AND subtask_id IS NULL AND type IN ('task.created','task.status_changed','task.claimed','task.released','task.deleted')`,
    ),
  ],
};

// ---- goldens ---------------------------------------------------------------------------------------------------------
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const ex = svc.projectExport;
const cases = {
  'json-all': [ids.project, 'json', {}],
  'json-open': [ids.project, 'json', { scope: 'open' }],
  'json-done-noarchived': [ids.project, 'json', { scope: 'done', includeArchived: false }],
  'json-documents': [ids.project, 'json', { documents: true }],
  'csv-all': [ids.project, 'csv', {}],
  'csv-open': [ids.project, 'csv', { scope: 'open' }],
  'json-big': [ids.big, 'json', {}],
  'csv-big': [ids.big, 'csv', {}],
  'json-empty': [ids.empty, 'json', {}],
  'csv-empty': [ids.empty, 'csv', {}],
};
const files = {};
for (const [name, [pid, format, opts]] of Object.entries(cases)) {
  const text = ex.render(pid, format, opts, NOW);
  files[name] = {
    project: pid === ids.project ? 'main' : pid === ids.big ? 'big' : 'empty',
    format,
    opts,
    file: `${name}.${format}`,
  };
  write(`${name}.${format}`, text);
}
// the other delimiters: the same rows through stringifyCsv (the export itself always writes `,`)
const rows = csv.parseCsv(ex.render(ids.project, 'csv', {}, NOW), ',');
for (const [name, d] of [
  ['semicolon', ';'],
  ['tab', '\t'],
])
  write(`csv-all.${name}.csv`, csv.stringifyCsv(rows, d));

write('seed.json', `${JSON.stringify(seed)}\n`);
write('meta.json', `${JSON.stringify({ nowMs: NOW, serverVersion: serverVersion(), cases: files, ids }, null, 2)}\n`);

// ---- csv.ts function goldens ----------------------------------------------------------------------------------------
const cells = [
  '',
  'plain',
  'a,b',
  'a;b',
  'a\tb',
  'q"uote',
  '"',
  '""',
  'line\nbreak',
  'cr\rbreak',
  'crlf\r\nx',
  '=1+1',
  '+1',
  '-1',
  '@x',
  '\tx',
  '\rx',
  "'=x",
  "''-1",
  "'plain",
  "it's",
  'a=b',
  'Zażółć 日本語 😀',
  ' lead',
  'trail ',
  "'",
  "'\t",
];
const lists = [[], ['a'], ['a', 'b;c', 'd\\e', 'x\\;y', ';', '\\'], ['', 'x'], ['日本', '😀;x']];
const texts = [
  'a,b\n1,2',
  'a,b\r\n1,2\r\n',
  'a,b\r1,2\r',
  'a,b\n"x, ""y""","l1\nl2"\n',
  '"a\r\nb",c',
  '﻿a,b\n\n1,2\n\n',
  'a,b,c\n1,,3\n4\n"",x',
  'a,b\n,',
  'a;b;c\n1,2,3',
  'a\tb\tc',
  '"a;b",c,d',
  'single',
  'a;b\n1;2',
  'a\tb\n1\t2',
  '',
  '\n\n',
  '"unterminated',
  'a,"b"c,d',
  'x,"y"\n"z",',
  '"a""b"""',
  'a,b\n\n\n1,2',
  '﻿',
  ',',
  'a,\n,b',
];
const csvCases = {
  guard: cells.map((i) => ({ in: i, guard: csv.guardCell(i), unguard: csv.unguardCell(i) })),
  joinList: lists.map((i) => ({ in: i, joined: csv.joinList(i), split: csv.splitList(csv.joinList(i)) })),
  splitList: ['', ' a ;b;; c ', 'a\\;b;c', 'trail\\', '\\\\;x', ';;'].map((i) => ({ in: i, out: csv.splitList(i) })),
  sniff: texts.map((i) => ({ in: i, out: csv.sniffDelimiter(i) })),
  parse: texts.flatMap((i) =>
    [undefined, ',', ';', '\t'].map((d) => ({ in: i, delimiter: d ?? null, out: csv.parseCsv(i, d) })),
  ),
  stringify: [',', ';', '\t'].flatMap((d) => [
    {
      delimiter: d,
      rows: [cells.slice(0, 9), cells.slice(9, 18), cells.slice(18)],
      out: csv.stringifyCsv([cells.slice(0, 9), cells.slice(9, 18), cells.slice(18)], d),
    },
    { delimiter: d, rows: [], out: csv.stringifyCsv([], d) },
    { delimiter: d, rows: [[]], out: csv.stringifyCsv([[]], d) },
  ]),
};
write('csv-cases.json', `${JSON.stringify(csvCases, null, 1)}\n`);
console.log('recorded', Object.keys(files).length, 'exports');
sqlite.close();
