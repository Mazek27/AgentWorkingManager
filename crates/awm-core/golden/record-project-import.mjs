// Records the golden output of the Node project import (packages/server/src/services/project-import.ts and
// project-import/*.ts) for the Rust port (crates/awm-core/src/services/project_import/tests.rs):
//   node --experimental-transform-types --import ./crates/awm-core/golden/register-ts.mjs crates/awm-core/golden/record-project-import.mjs
// (needs packages/server dependencies installed: in a worktree without node_modules, symlink the main checkout's
// `node_modules` and `packages/server/node_modules` for the run and remove the links afterwards). Every case imports
// a file into a fresh in-memory board (one agent `importer`, label `backend` (blue), milestone `v1.0`) through the Node
// service and dumps the ImportResult, the event types and every table the importer writes. Ids and timestamps are
// normalised (`#<n>` by first appearance / `T`; timestamps that occur in the imported file are kept), the Rust test
// runs the same cases and normalises the same way (`normalise` in tests.rs). Output: project-import/cases.json.
// Never edit anything under project-import/ by hand, never re-record it to make the Rust side pass.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const src = (p) => import(pathToFileURL(join(repo, 'packages/server/src', p)).href);
const { openDb } = await src('db/index.ts');
const { EventBus } = await src('events.ts');
const { createServices } = await src('services/index.ts');

const fixtures = join(repo, 'packages/server/src/services/__fixtures__/import');
const fixture = (n) => readFileSync(join(fixtures, n), 'utf8');

const TABLES = [
  'app_types',
  'milestones',
  'labels',
  'sprints',
  'custom_fields',
  'tasks',
  'subtasks',
  'task_labels',
  'task_dependencies',
  'task_relations',
  'task_comments',
  'task_criteria',
  'note_entries',
  'task_documents',
  'task_field_values',
  'activity',
];
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const EMBEDDED = /"(id|agentId)":"([A-Za-z0-9_-]{12})"/g;
const SUBSTRING_COLS = new Set([
  'payload',
  'options',
  'value_text',
  'value_json',
  'completed_stats',
  'summary',
  'dod_check',
  'gate_check',
]);

/** The golden normaliser; tests.rs `normalise` is its port. */
function normalise(rows, result, keep) {
  const ids = new Map();
  const note = (v) => {
    if (typeof v === 'string' && v !== '' && !ids.has(v)) ids.set(v, `#${ids.size + 1}`);
  };
  for (const t of TABLES) {
    for (const r of rows[t]) {
      for (const [c, v] of Object.entries(r)) {
        if (c === 'id' || c.endsWith('_id')) note(v);
        if (c === 'options' && typeof v === 'string') {
          for (const o of JSON.parse(v)) note(o.id);
        }
      }
    }
  }
  // The importer defaults dates to today (+13 days for a sprint end, the next sprint +14 / +27): pin them so the golden does not age.
  const day = (n) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const time = (s) =>
    [0, 13, 14, 27].reduce(
      (r, n) => r.split(day(n)).join(`D${n}`),
      s.replace(ISO, (m) => (keep.has(m) ? m : 'T')),
    );
  const cell = (c, v) => {
    if (typeof v !== 'string') return v;
    if (ids.has(v) && (c === 'id' || c.endsWith('_id'))) return ids.get(v);
    let s = v;
    if (SUBSTRING_COLS.has(c)) {
      for (const [k, n] of ids) s = s.split(k).join(n);
      // ids embedded in JSON text that no row owns (the agent id in a handoff summary, DoD item ids)
      s = s.replace(EMBEDDED, (_m, key, id) => {
        note(id);
        return `"${key}":"${ids.get(id)}"`;
      });
    }
    return time(s);
  };
  const out = {};
  for (const t of TABLES)
    out[t] = rows[t].map((r) => Object.fromEntries(Object.entries(r).map(([c, v]) => [c, cell(c, v)])));
  const leaf = (v) => {
    if (typeof v === 'string') return ids.get(v) ?? time(v);
    if (Array.isArray(v)) return v.map(leaf);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, leaf(x)]));
    return v;
  };
  return { tables: out, result: leaf(result) };
}

const envelope = {
  format: 'awm-export',
  version: 1,
  labels: [
    { name: 'backend', color: 'red' },
    { name: 'ui', color: 'teal' },
  ],
  milestones: [
    { name: 'v1.0', description: 'ignored: exists' },
    { name: 'v2', description: 'second', dueDate: '2026-12-01' },
  ],
  appTypes: [{ name: 'Web', color: 'blue' }],
  customFields: [
    { name: 'Note', type: 'text', onCard: true },
    { name: 'Severity', type: 'choice', options: [{ name: 'low', color: 'green' }, { name: 'high' }] },
    { name: 'Old', type: 'number', archived: true },
  ],
  sprints: [
    { name: 'Sprint 1', goal: 'first', startDate: '2026-01-01', endDate: '2026-01-14', state: 'completed' },
    { name: 'Sprint 2', startDate: '2026-02-01', endDate: '2026-02-14', state: 'active' },
  ],
  relations: [
    { from: 'c', to: 'a', kind: 'duplicates' },
    { from: 'a', to: 'b', kind: 'relates' },
  ],
  tasks: [
    {
      ref: 'a',
      title: 'Epic A',
      description: 'desc A',
      status: 'in_progress',
      priority: 'p1',
      estimate: 'M',
      labels: ['backend', 'ui', 'new one'],
      milestone: 'v2',
      dueDate: '2026-11-05',
      notes: 'task notes',
      noteEntries: [
        { body: 'task entry', author: 'alice', createdAt: '2026-03-01T10:00:00.000Z' },
        { body: 'sub entry', subtaskIndex: 1, createdAt: '2026-03-02T10:00:00.000Z' },
      ],
      comments: [
        { body: 'first', author: 'alice', createdAt: '2026-03-04T23:59:00.000Z' },
        { body: 'second @bobby', author: null, createdAt: '2026-03-05T10:00:00.000Z' },
        { body: '   ', author: 'x', createdAt: '2026-01-01T00:00:00.000Z' },
      ],
      summary: { changed: 'did it', remaining: 'nothing' },
      links: { files: ['a.ts'], commits: ['1234567'], prs: ['https://github.com/o/r/pull/1'] },
      externalRef: 'EXT-1',
      subtasks: [
        {
          title: 'one',
          status: 'done',
          estimate: 'S',
          model: 'sonnet',
          notes: 'sub notes',
          files: ['src/x.ts'],
          commits: ['abcdef1'],
        },
        { title: 'two', status: 'in_progress' },
        { title: 'three', status: 'blocked', model: 'opus' },
      ],
      fields: { Note: '=SUM(1)', Severity: 'high', Old: 3, Unknown: 'x' },
      sprint: 'Sprint 2',
      appType: 'Web',
      criteria: [{ text: 'first', done: true }, { text: 'second' }],
      documents: [{ name: 'spec.md', content: '# spec' }],
      createdAt: '2026-02-01T08:00:00.000Z',
      completedAt: null,
    },
    {
      ref: 'b',
      title: 'B done',
      status: 'done',
      blockedBy: ['a'],
      archived: true,
      completedAt: '2026-03-10T08:00:00.000Z',
      createdAt: '2026-02-02T08:00:00.000Z',
      sprint: 'Sprint 1',
    },
    { ref: 'c', title: 'C child', status: 'todo', parentRef: 'a', blockedBy: ['b'] },
    { ref: 'd', title: 'Epic A', status: 'todo' },
    { ref: 'e', title: '   ', status: 'todo' },
  ],
};

const csvGeneric = fixture('generic.csv');
// Round trip (TAxHztfgu1Tt): the files the Node EXPORT golden holds (`project-export/`; the Rust export renders the very
// same bytes, so importing them here is also the import of a Rust export) go through the Node import.
const exported = (n) => readFileSync(join(here, 'project-export', n), 'utf8');
const trelloBoard = fixture('trello-board.json');
const trelloChecklists = JSON.stringify({
  cards: [{ id: 'a', name: 'X', idList: 'l', idChecklists: ['c0', 'c1'] }],
  lists: [{ id: 'l', name: 'Backlog' }],
  checklists: [
    {
      id: 'c0',
      idCard: 'a',
      name: 'Acceptance criteria',
      checkItems: [
        { name: ' b ', state: 'incomplete', pos: 2 },
        { name: 'a', state: 'complete', pos: 1 },
      ],
    },
    { id: 'c1', idCard: 'a', name: 'Steps', checkItems: [{ name: 'one', state: 'complete' }] },
  ],
});
const CASES = [
  { name: 'awm-json', source: 'awm-json', content: JSON.stringify(envelope), options: {} },
  {
    name: 'awm-json-preserve',
    source: 'awm-json',
    content: JSON.stringify(envelope),
    options: { preserveTimestamps: true, fileName: 'x.json' },
  },
  { name: 'awm-json-dry', source: 'awm-json', content: JSON.stringify(envelope), options: {}, dryRun: true },
  { name: 'csv-awm', source: 'csv', content: fixture('awm.csv'), options: {} },
  { name: 'csv-jira', source: 'csv', content: fixture('jira.csv'), options: {} },
  { name: 'csv-asana', source: 'csv', content: fixture('asana.csv'), options: {} },
  {
    name: 'csv-generic',
    source: 'csv',
    content: csvGeneric,
    options: {
      columns: ['title', 'status', 'priority', 'estimate', 'labels'],
      statusMap: { wip: 'in_progress', parked: 'blocked' },
      priorityMap: { meh: 'p3' },
    },
    dryRun: true,
  },
  { name: 'trello-board', source: 'trello', content: trelloBoard, options: { fileName: 'b.json' } },
  {
    name: 'trello-board-dry',
    source: 'trello',
    content: trelloBoard,
    options: { listStatus: { 'sprint ideas': 'blocked' }, includeClosed: true },
    dryRun: true,
  },
  { name: 'trello-checklists', source: 'trello', content: trelloChecklists, options: {} },
  {
    name: 'trello-checklists-subtasks',
    source: 'trello',
    content: trelloChecklists,
    options: { checklists: 'subtasks' },
  },
  { name: 'trello-no-cards', source: 'trello', content: '{"lists":[]}', options: {} },
  { name: 'export-json-all', source: 'awm-json', content: exported('json-all.json'), options: {} },
  {
    name: 'export-json-documents',
    source: 'awm-json',
    content: exported('json-documents.json'),
    options: { preserveTimestamps: true },
  },
  { name: 'export-json-open', source: 'awm-json', content: exported('json-open.json'), options: {} },
  { name: 'export-csv-all', source: 'csv', content: exported('csv-all.csv'), options: {} },
  { name: 'export-csv-semicolon', source: 'csv', content: exported('csv-all.semicolon.csv'), options: {} },
  { name: 'export-csv-tab', source: 'csv', content: exported('csv-all.tab.csv'), options: {} },
  {
    name: 'bad-row',
    source: 'awm-json',
    content: JSON.stringify({ ...envelope, tasks: [{ ref: 'a', title: 5, status: 'todo' }] }),
    options: {},
    dryRun: true,
  },
];

const cases = [];
for (const c of CASES) {
  const opened = openDb(':memory:');
  const bus = new EventBus();
  const svc = createServices(opened.db, bus);
  const sqlite = opened.sqlite;
  const { agent, project } = svc.agents.register({ name: 'importer', project: 'target' });
  svc.labels.create(project.id, { name: 'backend', color: 'blue' });
  svc.milestones.create(project.id, { name: 'v1.0', description: 'old' });
  const events = [];
  bus.subscribe((e) => events.push(e.type));
  const dryRun = c.dryRun ?? false;
  let result;
  let error = null;
  try {
    result = svc.projectImport.run(
      project.id,
      { source: c.source, content: c.content, dryRun, options: c.options },
      { agentId: agent.id },
    );
  } catch (e) {
    error = { name: e.constructor.name, message: e.message };
  }
  const rows = Object.fromEntries(TABLES.map((t) => [t, sqlite.prepare(`select * from ${t} order by rowid`).all()]));
  const keep = new Set(c.content.match(ISO) ?? []);
  const n = normalise(rows, result ?? null, keep);
  cases.push({ name: c.name, source: c.source, options: c.options, dryRun, error, events, content: c.content, ...n });
  sqlite.close();
}

const out = join(here, 'project-import');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'cases.json'), `${JSON.stringify(cases, null, 2)}\n`);
console.log(`wrote ${cases.length} cases`);
