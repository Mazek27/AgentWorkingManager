// Records the golden output of the Node changelog renderer (packages/server/src/services/changelog-markdown.ts) for
// the Rust port (crates/awm-core/src/services/changelog_markdown/tests.rs):
// `node crates/awm-core/golden/changelog-markdown-record.mjs`. Inputs are full-shape `ProjectChangelog` objects, so the
// Rust test deserializes them into the contract types; `expected` is what Node renders. Never edit
// changelog-markdown.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { renderChangelogMarkdown } = await import(
  join(here, '../../../packages/server/src/services/changelog-markdown.ts')
);

const base = (over = {}) => ({
  project: { id: 'proj00000001', name: 'Demo' },
  since: null,
  until: null,
  generatedAt: '2026-03-10T00:00:00.000Z',
  total: 0,
  entries: [],
  ...over,
});
const entry = (over = {}) => ({
  taskId: 'task00000001',
  title: 'Task',
  completedAt: '2026-03-02T10:00:00.000Z',
  completedBy: null,
  summary: null,
  summarySource: null,
  remaining: '',
  commits: [],
  files: [],
  openSubtasks: 0,
  archived: false,
  dueDate: null,
  costUsd: null,
  ...over,
});

const fixtures = [
  ['empty, all time', base()],
  ['empty, since only', base({ since: '2026-03-01T00:00:00.000Z' })],
  ['empty, until only', base({ until: '2026-03-07T23:59:59.999Z' })],
  ['range of whole days', base({ since: '2026-03-01T00:00:00.000Z', until: '2026-03-07T23:59:59.999Z' })],
  ['since with a time of day', base({ since: '2026-03-01T12:30:00.000Z' })],
  ['until with millis kept', base({ until: '2026-03-07T12:30:00.123Z' })],
  ['until with zero millis', base({ until: '2026-03-07T12:30:00.000Z' })],
  ['since at 23:59:59.999 is not a day boundary', base({ since: '2026-03-01T23:59:59.999Z' })],
  ['until at 00:00:00.000 is not a day boundary', base({ until: '2026-03-01T00:00:00.000Z' })],
  ['singular task', base({ total: 1, entries: [entry({ title: 'X', summary: 'S' })] })],
  [
    'grouping, escaping, summary, commits, subtasks, due, open subtasks',
    base({
      since: '2026-03-01T00:00:00.000Z',
      until: '2026-03-07T23:59:59.999Z',
      total: 3,
      entries: [
        entry({
          taskId: 'a',
          title: 'Add *dark* mode \\ now',
          completedAt: '2026-03-03T23:30:00.000Z',
          completedBy: 'claude-3',
          summary: 'Switched Tailwind.\n\n\n\nToggle in header.',
          summarySource: 'handoff',
          commits: ['abcdef1234567890', 'fedcba9', 'abc'],
          subtasks: [
            { title: 'Wire toggle', status: 'done' },
            { title: 'Second *one*', status: 'done' },
          ],
        }),
        entry({
          taskId: 'b',
          title: 'Fix SSE reconnect',
          completedAt: '2026-03-03T01:00:00.000Z',
          openSubtasks: 2,
          dueDate: '2026-03-04',
        }),
        entry({ taskId: 'c', title: 'Older', openSubtasks: 1 }),
      ],
    }),
  ],
  [
    'summary whitespace: CRLF, CR, trailing spaces, leading and trailing blank lines',
    base({
      total: 1,
      entries: [
        entry({
          summary: '\r\n\nfirst   \r\nsecond\rthird\t\n\n   \n\nfourth\n\n',
          summarySource: 'notes',
        }),
      ],
    }),
  ],
  [
    'unicode title, summary and agent',
    base({
      total: 2,
      entries: [
        entry({
          taskId: 'u1',
          title: 'Zażółć gęślą jaźń \u{1F600}',
          completedBy: 'ägent',
          summary: 'Ünïcode \u{1F680} summary',
          commits: ['ééééééééé'],
        }),
        entry({ taskId: 'u2', title: '日本語のタイトル', dueDate: '2026-12-31' }),
      ],
    }),
  ],
  [
    'cost: under $1 (4 decimals), from $1 (2 decimals), ties, header total',
    base({
      total: 6,
      costUsd: 3.0234,
      entries: [
        entry({ taskId: 'c1', title: 'cheap', costUsd: 0.0123 }),
        entry({ taskId: 'c2', title: 'one', costUsd: 1 }),
        entry({ taskId: 'c3', title: 'tie low', costUsd: 0.03125 }),
        entry({ taskId: 'c4', title: 'tie high', costUsd: 1.125 }),
        entry({ taskId: 'c5', title: 'zero', costUsd: 0 }),
        entry({ taskId: 'c6', title: 'big', costUsd: 1234.5678 }),
      ],
    }),
  ],
  [
    'cost total only (entries unpriced)',
    base({ total: 1, costUsd: 0.5, entries: [entry({ title: 'plain', costUsd: null })] }),
  ],
  [
    'all sections in one entry, empty-string fields',
    base({
      total: 1,
      entries: [
        entry({
          title: 'Everything',
          completedBy: '',
          dueDate: '',
          summary: '',
          commits: ['0123456789abcdef'],
          costUsd: 2.5,
          openSubtasks: 1,
          subtasks: [],
        }),
      ],
    }),
  ],
  [
    'two tasks on one day then another day, then a third',
    base({
      total: 4,
      entries: [
        entry({ taskId: 'd1', title: 'one', completedAt: '2026-03-05T23:59:59.999Z' }),
        entry({ taskId: 'd2', title: 'two', completedAt: '2026-03-05T00:00:00.000Z' }),
        entry({ taskId: 'd3', title: 'three', completedAt: '2026-03-04T12:00:00.000Z' }),
        entry({ taskId: 'd4', title: 'four', completedAt: '2026-01-01T00:00:00.000Z' }),
      ],
    }),
  ],
];

const out = fixtures.map(([name, input]) => ({ name, input, expected: renderChangelogMarkdown(input) }));
writeFileSync(join(here, 'changelog-markdown.json'), `${JSON.stringify(out, null, 2)}\n`);
