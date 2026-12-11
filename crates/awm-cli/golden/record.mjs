// Records the golden output of the Node CLI formatting (packages/server/src/cli/format.ts) for the Rust port
// (crates/awm-cli/src/golden_tests.rs): `node crates/awm-cli/golden/record.mjs`. Inputs are full-shape API objects,
// so the Rust tests deserialize them into the contract types; expected outputs are what Node prints. Never edit
// format.json by hand, never re-record it to make the Rust side pass.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { statusLine, taskDetailText, taskLine, truncate } = await import(
  join(here, '../../../packages/server/src/cli/format.ts')
);

const at = '2026-01-02T03:04:05.000Z';
const agent = (name) => ({
  id: 'agentid00001',
  name,
  projectId: 'proj00000001',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: at,
  lastSeenAt: at,
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
});
const task = (o = {}) => ({
  id: 'AbCdEfGh1234',
  projectId: 'proj00000001',
  number: 12,
  title: 'Port the CLI',
  description: null,
  status: 'todo',
  assignedAgentId: null,
  position: 1,
  createdAt: at,
  updatedAt: at,
  dodCheck: null,
  archivedAt: null,
  externalRef: null,
  deletedAt: null,
  milestoneId: null,
  priority: 'p2',
  estimate: null,
  gateCheck: null,
  parentId: null,
  dueDate: null,
  sprintId: null,
  key: 'AWM-12',
  hasNotes: false,
  hasHandoff: false,
  subtaskCounts: { total: 3, todo: 1, in_progress: 1, done: 1, blocked: 0 },
  subtaskModels: { opus: 0, sonnet: 0, haiku: 0, none: 3 },
  blockedBy: [],
  isReady: true,
  orphaned: false,
  openQuestions: 0,
  prCount: 0,
  prState: null,
  prChecks: null,
  labels: [],
  actualMinutes: null,
  criteriaCounts: { total: 0, done: 0 },
  childCounts: { total: 0, done: 0 },
  assignedAgent: null,
  ...o,
});
const detail = (o = {}) => ({
  ...task(),
  notes: null,
  summary: null,
  handoffFeedback: null,
  files: [],
  commits: [],
  prs: [],
  prSources: [],
  prStatuses: [],
  commitMeta: [],
  subtasks: [],
  criteria: [],
  activity: [],
  blockedByTasks: [],
  blocks: [],
  relations: [],
  questions: [],
  noteEntries: [],
  noteEntriesTotal: 0,
  comments: [],
  commentsTotal: 0,
  documents: [],
  effort: null,
  actualSource: null,
  subtaskActualMinutes: {},
  ancestors: [],
  children: [],
  ...o,
});
const subtask = (id, title, status) => ({
  id,
  taskId: 'AbCdEfGh1234',
  title,
  status,
  notes: null,
  position: 1,
  createdAt: at,
  updatedAt: at,
  files: [],
  commits: [],
  deletedAt: null,
  effort: null,
  estimate: null,
  model: null,
});
const note = (i, by, body) => ({
  id: `note0000000${i}`,
  taskId: 'AbCdEfGh1234',
  subtaskId: null,
  body,
  agentId: by ? 'agentid00001' : null,
  agentName: by,
  userId: null,
  userName: null,
  createdAt: at,
});

const out = { taskLine: [], statusLine: [], detail: [], truncate: [] };
const lines = [
  ['plain', task(), 100, 0],
  ['no key', task({ key: undefined }), 100, 0],
  ['agent padded', task({ assignedAgent: agent('claude-1') }), 100, 12],
  ['all flags', task({ orphaned: true, isReady: false, openQuestions: 2, status: 'in_progress' }), 100, 0],
  ['long title cut', task({ title: 'x'.repeat(200) }), 100, 0],
  ['narrow floor', task({ title: 'y'.repeat(60) }), 10, 0],
  ['multiline title', task({ title: '  spaced \n\t out   title ' }), 100, 0],
  ['long key', task({ key: 'LONGPROJ-1234' }), 100, 0],
];
for (const [name, t, columns, agentWidth] of lines) {
  out.taskLine.push({ name, task: t, columns, agentWidth, expected: taskLine(t, columns, agentWidth) });
}
const counts = (o) => ({ total: 0, todo: 0, in_progress: 0, done: 0, blocked: 0, in_review: 0, ...o });
for (const [name, c] of [
  ['idle', counts({ done: 4 })],
  ['mixed', counts({ in_progress: 2, in_review: 1, todo: 5, blocked: 1 })],
  ['todo only', counts({ todo: 3 })],
]) {
  out.statusLine.push({
    name,
    projectName: 'AWM',
    taskCounts: c,
    expected: statusLine({ name: 'AWM', taskCounts: c }),
  });
}
const details = [
  ['minimal', detail()],
  [
    'full',
    detail({
      status: 'in_progress',
      assignedAgent: agent('claude-1'),
      orphaned: true,
      archivedAt: at,
      openQuestions: 1,
      description: '\n  Do the thing.\nSecond line.  \n',
      blockedByTasks: [
        { id: 'blocker00001', key: 'AWM-3', title: 'First   blocker', status: 'done' },
        { id: 'blocker00002xx', title: 'No key', status: 'todo' },
      ],
      subtasks: [
        subtask('sub000000001', 'Todo step', 'todo'),
        subtask('sub000000002', 'Doing step', 'in_progress'),
        subtask('sub000000003', 'Done step', 'done'),
        subtask('sub000000004', 'Blocked step', 'blocked'),
      ],
      notes: '  Some notes\nline two \n',
      noteEntries: [note(1, 'claude-1', 'a\n b'), note(2, null, 'human note')],
      noteEntriesTotal: 2,
      summary: {
        changed: 'Changed things',
        files: [],
        remaining: 'More to do',
        agentId: null,
        agentName: null,
        createdAt: at,
      },
    }),
  ],
  [
    'many note entries',
    detail({
      noteEntries: [1, 2, 3, 4, 5, 6, 7].map((i) => note(i, 'a', `entry ${i}`)),
      noteEntriesTotal: 9,
      summary: { changed: 'Only changed', files: [], remaining: '', agentId: null, agentName: null, createdAt: at },
    }),
  ],
];
for (const [name, d] of details) out.detail.push({ name, task: d, expected: taskDetailText(d) });
for (const [text, max] of [
  ['short', 10],
  ['exactly ten', 11],
  ['this is longer than ten', 10],
  ['abcdef', 3],
  ['abcdef', 0],
  ['abcdef', 4],
]) {
  out.truncate.push({ text, max, expected: truncate(text, max) });
}
writeFileSync(join(here, 'format.json'), `${JSON.stringify(out, null, 2)}\n`);
