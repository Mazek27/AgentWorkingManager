// Records the golden output of the Node mail templates (packages/server/src/mail/templates.ts) for the Rust port
// (crates/awm-integrations/tests/mail.rs):
// `node --experimental-transform-types --import ./crates/awm-cli/golden/register-ts.mjs crates/awm-integrations/golden/mail-templates-record.mjs`.
// `input` is what the template gets (`items` / `digest` / `toEmail`, plus the public URL), `expected` is what Node
// renders for it. Never edit mail-templates.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { renderDigestMail, renderNotificationMail, renderTestMail } = await import(
  join(here, '../../../packages/server/src/mail/templates.ts')
);

const URL = 'https://awm.example.com';
const item = (n, over = {}) => ({
  title: `Task ${n}`,
  body: `body ${n}`,
  url: `/tasks/t${n}`,
  kind: 'done',
  reason: 'watching',
  projectName: 'Proj',
  actorName: 'Ann',
  ...over,
});
const sec = (items = [], total = items.length) => ({ total, items });
const digest = (over = {}) => ({
  project: { id: 'p1', name: 'demo' },
  since: '2026-09-29T00:00:00.000Z',
  until: '2026-10-06T00:00:00.000Z',
  generatedAt: '2026-10-05T08:00:00.000Z',
  costUsd: null,
  statusCounts: { todo: 1, in_progress: 1, in_review: 0, blocked: 1, done: 2 },
  closed: sec(),
  opened: sec(),
  blocked: sec(),
  questions: sec(),
  inReview: sec(),
  orphaned: sec(),
  overdue: sec(),
  activeSprint: null,
  completedSprints: sec(),
  agents: sec(),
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
const KINDS = ['stale_in_progress', 'thin_todo', 'duplicate_title', 'orphaned', 'old_question', 'overdue_milestone'];
const finding = (kind, title, detail, over = {}) => ({ kind, taskId: 't1', title, detail, ...over });
const review = (items, total = items.length) => ({
  project: { id: 'p1', name: 'demo' },
  generatedAt: '2026-10-05T08:00:00.000Z',
  settings: { staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 },
  counts: Object.fromEntries(KINDS.map((k) => [k, items.filter((i) => i.kind === k).length])),
  total,
  findings: { total, items },
});

const full = digest({
  costUsd: 3.2,
  statusCounts: { todo: 1, in_progress: 1, in_review: 2, blocked: 1, done: 2 },
  activeSprint: { name: 'S2 <x>', startDate: '2026-10-05', endDate: '2026-10-06', daysLeft: 1, stats: stats() },
  closed: sec(
    [
      closed('Ship <login>', {
        completedBy: 'alice',
        summary: 'Login "shipped".',
        remaining: 'docs & tests',
        commits: 2,
      }),
      closed('No extras'),
      closed('One commit', { commits: 1, completedBy: 'bob' }),
      closed('Only summary', { summary: 'multi\n  line   summary' }),
      closed('Empty by', { completedBy: '', summary: '', commits: 0 }),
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
      { taskId: 'b3', subtaskId: 's3', title: 'step', taskTitle: '<T>', reason: null, agentName: 'carol' },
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
  inReview: sec([
    {
      taskId: 'r1',
      title: 'Built it',
      agentName: 'alice',
      summary: 'Built feature 1.',
      updatedAt: '2026-10-03T10:00:00.000Z',
      waitingSince: '2026-10-03T10:00:00.000Z',
    },
    {
      taskId: 'r2',
      title: 'No agent',
      agentName: null,
      summary: null,
      updatedAt: '2026-10-03T10:00:00.000Z',
      waitingSince: '2026-10-03T11:30:00.000Z',
    },
  ]),
  orphaned: sec([{ taskId: 'x', title: 'Lost', agentName: 'dave', staleSince: '2026-10-04T12:00:00.000Z' }]),
  overdue: sec([
    { taskId: 'd', title: 'D', dueDate: '2026-10-04', daysOverdue: 1, agentName: null },
    { taskId: 'd2', title: 'D2', dueDate: '2026-10-01', daysOverdue: 5, agentName: 'erin' },
  ]),
  completedSprints: sec([
    {
      name: 'S1',
      completedAt: '2026-10-01T00:00:00.000Z',
      stats: { ...stats({ done: 3, total: 3 }), carriedOver: 0, openTasks: 'backlog', toSprintId: null },
    },
    {
      name: 'S0 & co',
      completedAt: '2026-09-30T00:00:00.000Z',
      stats: { ...stats({ done: 2, total: 5 }), carriedOver: 3, openTasks: 'backlog', toSprintId: null },
    },
  ]),
  agents: sec([
    { agentId: 'a1', name: 'alice', changes: 12, tasksClosed: 3, commits: 7 },
    { agentId: 'a2', name: 'bob', changes: 1, tasksClosed: 1, commits: 1 },
  ]),
  review: review(
    [
      finding('stale_in_progress', 'Stale <one>', 'no activity for 4 days', { ageDays: 4 }),
      finding('duplicate_title', 'Dup', 'same as "other"'),
    ],
    5,
  ),
});

const manyFindings = Array.from({ length: 25 }, (_, i) =>
  finding('thin_todo', `Thin ${i}`, 'needs steps', { ageDays: i }),
);

const notifications = [
  ['single item', [item(1)], URL],
  ['batch of 3', [item(1), item(2), item(3)], URL],
  ['batch of 25', Array.from({ length: 25 }, (_, i) => item(i + 1)), URL],
  [
    'escapes user text and drops non-path urls',
    [item(1, { title: '<script>alert(1)</script>', body: '"x" & <b>', url: 'javascript:alert(1)' })],
    URL,
  ],
  ['protocol-relative url', [item(1, { url: '//evil.io/x' })], URL],
  ['CR/LF in the subject', [item(1, { title: 'Hi\r\nBcc: evil@x.io' })], URL],
  ['long subject', [item(1, { title: 'x'.repeat(500) })], URL],
  ['trailing slashes in the public url', [item(1)], 'https://a.io///'],
  ['no body and no meta', [item(1, { body: '', projectName: null, actorName: null })], URL],
  ['only an actor', [item(1, { projectName: null })], URL],
  ['unicode', [item(1, { title: 'ünï ↔ 日本語 😀', body: '😀'.repeat(3) })], URL],
];
const digests = [
  ['empty digest', digest()],
  ['full digest', full],
  [
    'escapes and counts above the list',
    digest({
      project: { id: 'p', name: 'P<i>' },
      opened: sec([{ taskId: 'a', title: '<b>x</b>', status: 'todo', createdAt: '2026-03-01T10:00:00.000Z' }], 3),
    }),
  ],
  [
    'review findings only',
    digest({ review: review([finding('stale_in_progress', '<x>', 'no activity', { ageDays: 4 })]) }),
  ],
  ['review with no findings', digest({ review: review([]) })],
  ['more review findings than the digest lists', digest({ review: review(manyFindings, 30) })],
  [
    'active sprint only',
    digest({
      activeSprint: {
        name: 'S',
        startDate: '2026-10-05',
        endDate: '2026-10-06',
        daysLeft: 2,
        stats: stats({ estimatedMinutes: 100, doneMinutes: 5 }),
      },
    }),
  ],
  [
    'in review shown when above 0',
    digest({ statusCounts: { todo: 0, in_progress: 0, in_review: 3, blocked: 0, done: 0 } }),
  ],
  ['status counts missing a status', digest({ statusCounts: { todo: 2 } })],
  [
    'unicode titles',
    digest({
      project: { id: 'p', name: 'ünï 日本語 😀' },
      opened: sec([{ taskId: 'u', title: 'ünï ↔ 日本語 😀', status: 'todo', createdAt: '2026-10-03T09:00:00.000Z' }]),
    }),
  ],
  ['long project name in the subject', digest({ project: { id: 'p', name: 'n'.repeat(300) } })],
];
const tests = [
  ['test mail', 'a<b>@x.io', URL],
  ['test mail, trailing slash', 'ann@example.com', 'https://a.io/'],
];

const out = [
  ...notifications.map(([name, items, publicUrl]) => ({
    name,
    kind: 'notification',
    publicUrl,
    input: items,
    expected: renderNotificationMail(items, { publicUrl }),
  })),
  ...digests.map(([name, d]) => ({
    name,
    kind: 'digest',
    publicUrl: URL,
    input: d,
    expected: renderDigestMail(d, { publicUrl: URL }),
  })),
  ...tests.map(([name, toEmail, publicUrl]) => ({
    name,
    kind: 'test',
    publicUrl,
    input: toEmail,
    expected: renderTestMail({ publicUrl }, toEmail),
  })),
];
writeFileSync(join(here, 'mail-templates.json'), `${JSON.stringify(out, null, 2)}\n`);
