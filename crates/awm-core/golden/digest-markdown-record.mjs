// Records the golden output of the Node digest renderer (packages/server/src/services/digest-markdown.ts) for the Rust
// port (crates/awm-core/src/services/digest_markdown/tests.rs):
// `node --experimental-transform-types --import ./crates/awm-cli/golden/register-ts.mjs crates/awm-core/golden/digest-markdown-record.mjs`.
// Inputs are full-shape `ProjectDigest` objects (or a plain string for `mdEscape`); `expected` is what Node prints for
// them. Never edit digest-markdown.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { mdEscape, renderDigestMarkdown } = await import(
  join(here, '../../../packages/server/src/services/digest-markdown.ts')
);

const KINDS = ['stale_in_progress', 'thin_todo', 'duplicate_title', 'orphaned', 'old_question', 'overdue_milestone'];
const sec = (items, total = items.length) => ({ total, items });
const digest = (over = {}) => ({
  project: { id: 'p1', name: 'demo' },
  since: '2026-09-29T00:00:00.000Z',
  until: '2026-10-06T00:00:00.000Z',
  generatedAt: '2026-10-05T08:00:00.000Z',
  costUsd: null,
  statusCounts: { todo: 1, in_progress: 1, in_review: 0, blocked: 1, done: 2 },
  closed: sec([]),
  opened: sec([]),
  blocked: sec([]),
  questions: sec([]),
  inReview: sec([]),
  orphaned: sec([]),
  overdue: sec([]),
  activeSprint: null,
  completedSprints: sec([]),
  agents: sec([]),
  review: null,
  ...over,
});
const stats = (over = {}) => ({
  total: 4,
  done: 1,
  open: 3,
  estimatedMinutes: 135,
  doneMinutes: 45,
  unestimated: 1,
  ...over,
});
const closed = (title, over = {}) => ({
  taskId: 't',
  title,
  completedAt: '2026-10-02T09:00:00.000Z',
  completedBy: null,
  summary: null,
  remaining: '',
  commits: 0,
  ...over,
});
const finding = (kind, title, detail, over = {}) => ({ kind, taskId: 't1', title, detail, ...over });
const review = (items, total = items.length) => {
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const i of items) counts[i.kind]++;
  return {
    project: { id: 'p1', name: 'demo' },
    generatedAt: '2026-10-05T08:00:00.000Z',
    settings: { staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 },
    counts,
    total,
    findings: { total, items },
  };
};

const full = digest({
  costUsd: 3.2,
  statusCounts: { todo: 1, in_progress: 1, in_review: 2, blocked: 1, done: 2 },
  activeSprint: { name: 'S2 *x*', startDate: '2026-10-05', endDate: '2026-10-06', daysLeft: 1, stats: stats() },
  closed: sec(
    [
      closed('Ship login', { completedBy: 'alice', summary: 'Login shipped.', remaining: 'docs', commits: 2 }),
      closed('No extras'),
      closed('One commit', { commits: 1, completedBy: 'bob' }),
      closed('Only summary', { summary: 'multi\n  line   summary' }),
      closed('Only remaining', { remaining: 'next\tstep' }),
    ],
    9,
  ),
  opened: sec(
    ['todo', 'in_progress', 'in_review', 'blocked', 'done'].map((status, i) => ({
      taskId: `o${i}`,
      title: `Opened ${status}`,
      status,
      createdAt: '2026-10-03T09:00:00.000Z',
    })),
  ),
  blocked: sec(
    [
      {
        taskId: 'b1',
        subtaskId: null,
        title: 'Migrate DB',
        taskTitle: 'Migrate DB',
        reason: 'waiting for the DBA',
        agentName: 'bob',
      },
      {
        taskId: 'b1',
        subtaskId: 's1',
        title: 'restore',
        taskTitle: 'Migrate DB',
        reason: 'no staging access',
        agentName: 'bob',
      },
      { taskId: 'b2', subtaskId: null, title: 'No reason', taskTitle: 'No reason', reason: null, agentName: null },
      { taskId: 'b3', subtaskId: 's3', title: 'step', taskTitle: '**T**', reason: null, agentName: 'carol' },
    ],
    6,
  ),
  questions: sec([
    {
      questionId: 'q1',
      taskId: 't',
      taskTitle: 'Pick a framework',
      question: 'React or Vue?',
      askedBy: 'alice',
      askedAt: '2026-10-03T09:00:00.000Z',
    },
    {
      questionId: 'q2',
      taskId: 't',
      taskTitle: 'T',
      question: 'Anonymous?',
      askedBy: null,
      askedAt: '2026-10-03T09:00:00.000Z',
    },
  ]),
  inReview: sec(
    [
      {
        taskId: 'r1',
        title: 'Built it',
        agentName: 'alice',
        summary: 'Built feature 1.',
        updatedAt: '2026-10-03T10:00:00.000Z',
        waitingSince: '2026-10-01T10:00:00.000Z',
      },
      {
        taskId: 'r2',
        title: 'Bare',
        agentName: null,
        summary: null,
        updatedAt: '2026-10-03T10:00:00.000Z',
        waitingSince: '2026-10-02T11:30:00.000Z',
      },
    ],
    4,
  ),
  orphaned: sec([{ taskId: 'o1', title: 'Abandoned', agentName: 'carol', staleSince: '2026-10-04T12:00:00.000Z' }]),
  overdue: sec([
    { taskId: 'd1', title: 'Late A', dueDate: '2026-10-01', daysOverdue: 4, agentName: 'alice' },
    { taskId: 'd2', title: 'Later B', dueDate: '2026-10-04', daysOverdue: 1, agentName: null },
  ]),
  agents: sec([
    { agentId: 'a1', name: 'alice', changes: 12, tasksClosed: 1, commits: 2 },
    { agentId: 'a2', name: 'bob', changes: 1, tasksClosed: 2, commits: 1 },
  ]),
  completedSprints: sec([
    {
      name: 'S1',
      completedAt: '2026-10-04T09:00:00.000Z',
      stats: { ...stats(), carriedOver: 1, openTasks: 'backlog', toSprintId: null },
    },
    {
      name: 'S0',
      completedAt: '2026-10-03T09:00:00.000Z',
      stats: { ...stats({ done: 3 }), carriedOver: 0, openTasks: 'keep', toSprintId: null },
    },
  ]),
  review: review(
    [
      finding('thin_todo', 'Thin *todo*', 'no description, 0 steps (min 2)', { ageDays: 0 }),
      finding('orphaned', 'Write the exporter', 'Held by stale agent bob', { ageDays: 7 }),
    ],
    5,
  ),
});

const manyFindings = Array.from({ length: 25 }, (_, i) =>
  finding('thin_todo', `Thin ${i}`, 'no description', { ageDays: i }),
);

const fixtures = [
  ['empty period', digest()],
  ['empty period, review settings without findings', digest({ review: review([]) })],
  [
    'empty period, an escaped and padded project name',
    digest({ project: { id: 'p', name: '  *My*\n_proj_ `x` [a](b) <c> ~d~ \\ ' } }),
  ],
  [
    'active sprint only: no "nothing to report" line',
    digest({
      activeSprint: {
        name: 'S1',
        startDate: '2026-10-01',
        endDate: '2026-10-04',
        daysLeft: 0,
        stats: stats({ total: 0, done: 0, open: 0, estimatedMinutes: 0, doneMinutes: 0, unestimated: 0 }),
      },
    }),
  ],
  [
    'active sprint with one day left and fractional hours',
    digest({
      activeSprint: {
        name: 'S',
        startDate: '2026-10-01',
        endDate: '2026-10-04',
        daysLeft: 1,
        stats: stats({ estimatedMinutes: 100, doneMinutes: 20 }),
      },
    }),
  ],
  ['cost under a dollar', digest({ costUsd: 0.0123 })],
  ['cost of exactly one dollar', digest({ costUsd: 1 })],
  ['cost over a dollar', digest({ costUsd: 12.345 })],
  ['cost zero', digest({ costUsd: 0 })],
  ['cost tie rounds like toFixed', digest({ costUsd: 0.00005 })],
  [
    'in review shown when counted',
    digest({ statusCounts: { todo: 0, in_progress: 0, in_review: 3, blocked: 0, done: 0 } }),
  ],
  ['status counts missing a status', digest({ statusCounts: { todo: 2 } })],
  ['every section, items and counts above the list', full],
  ['more review findings than the digest lists', digest({ review: review(manyFindings, 30) })],
  [
    'unicode titles',
    digest({
      opened: sec([{ taskId: 'u', title: 'ünï ↔ 日本語 😀', status: 'todo', createdAt: '2026-10-03T09:00:00.000Z' }]),
    }),
  ],
  [
    'singular and plural',
    digest({
      closed: sec([closed('A', { commits: 1 }), closed('B', { commits: 2 })]),
      overdue: sec([{ taskId: 'd', title: 'D', dueDate: '2026-10-04', daysOverdue: 1, agentName: null }]),
      agents: sec([{ agentId: 'a', name: 'x', changes: 1, tasksClosed: 1, commits: 1 }]),
    }),
  ],
  ['cut when over the limit', digest({ closed: sec([closed('x'.repeat(40_000))]) })],
  [
    'cut with trailing spaces before the note',
    digest({ closed: sec([closed(`${'x'.repeat(15_940)}${' '.repeat(80)}tail`)]) }),
  ],
  ['cut inside a surrogate pair run', digest({ closed: sec([closed('😀'.repeat(12_000))]) })],
  ['just under the limit', digest({ closed: sec([closed('y'.repeat(15_940))]) })],
];

const escapes = [
  'plain text 1.5 (ok)',
  'a\\b`c`~d',
  '**Pwn** [click](http://evil.example) <@123> a_b',
  '',
  'ünï_日本*語',
];

const out = [
  ...fixtures.map(([name, d]) => ({ name, input: d, expected: renderDigestMarkdown(d) })),
  ...escapes.map((s) => ({ name: `mdEscape ${JSON.stringify(s)}`, input: s, expected: mdEscape(s) })),
];
writeFileSync(join(here, 'digest-markdown.json'), `${JSON.stringify(out, null, 2)}\n`);
