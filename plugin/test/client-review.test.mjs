// review.rs, handoff.rs and resume.rs answer like scripts/lib/review.mjs, handoff.mjs and resume.mjs, which the
// awm-review / awm-handoff / awm-resume tests reach by import only. Skipped without AWM_CLIENT_PROBE.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as handoff from '../scripts/lib/handoff.mjs';
import * as resume from '../scripts/lib/resume.mjs';
import * as review from '../scripts/lib/review.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

// A string cut inside a surrogate pair: Node writes U+FFFD to a pipe, as the Rust client does.
const piped = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'string' ? x.toWellFormed() : x)));

async function same(name, fn, ...args) {
  const node = fn(...args);
  const rust = await viaRust(name, args);
  expect(rust, `${name}(${JSON.stringify(args)})`).toEqual(piped({ value: node }));
  return node;
}

const finding = (over = {}) => ({ file: 'src/a.ts', line: 10, summary: 'Null deref', verdict: 'confirmed', ...over });
const emoji = '😀'.repeat(200);
const titles = [
  'review: src/a.ts:10 Null deref',
  'review: a.ts x',
  'review: a.ts:1:2 x',
  'review: :5 x',
  'review: a.ts:x y',
  'review: a.ts:5  two spaces',
  'review: a.ts  y',
  'review: a.ts\u00a0y',
  'review: dir with space/a.ts:3 boom',
  'review: a.ts:3 line\nbreak',
  'review: nosummary',
  'Review: a.ts x',
  '',
];

describe.skipIf(!PROBE)('review', () => {
  it('levels, titles and duplicates', async () => {
    for (const lines of [0, 200, 201, 1000, 1001]) await same('levelFor', review.levelFor, lines);
    for (const o of ['low', 'high', 'bogus', 'toString']) await same('levelFor', review.levelFor, 500, o);
    for (const f of [
      finding(),
      finding({ line: undefined, summary: '  two\n\n lines\t\u00a0here ' }),
      finding({ line: 3.5 }),
      finding({ file: `ł/${emoji}.ts`, summary: emoji.slice(0, 200) }),
    ])
      await same('findingTitle', review.findingTitle, f);
    for (const t of titles) await same('parseReviewTitle', review.parseReviewTitle, t);
    for (const s of ['  Null  DEREF\nwhen ΣΟΦΟΣ empty.;:! ', 'a . ;', '...'])
      await same('normalizeSummary', review.normalizeSummary, s);
    const base = { file: 'src\\a.ts', line: 10, summary: 'Null deref' };
    for (const other of [
      { file: 'src/a.ts', line: 13, summary: 'else' },
      { file: 'src/a.ts', line: 14, summary: 'else' },
      { file: 'src/a.ts', line: null, summary: 'null DEREF.' },
      { file: 'src/a.ts', summary: 'else' },
      { file: 'src/b.ts', line: 10, summary: 'Null deref' },
    ])
      await same('isDuplicate', review.isDuplicate, base, other);
  }, 60_000);

  it('validateFindings, scenarioNote and computeVerdict', async () => {
    const items = [
      finding({ file: ' src\\win\\a.ts ', summary: '  S ', severity: 'high', scenario: 'x' }),
      finding({ line: null, scenario: null, severity: null }),
      { summary: 'no file', verdict: 'confirmed' },
      finding({ file: '  ' }),
      finding({ summary: 'x'.repeat(201) }),
      finding({ summary: emoji }),
      finding({ verdict: 'maybe' }),
      finding({ line: 0 }),
      finding({ line: 1.5 }),
      finding({ line: '3' }),
      finding({ scenario: 'x'.repeat(20001) }),
      finding({ scenario: 5 }),
      finding({ severity: 'huge' }),
      'text',
      null,
      [],
    ];
    for (const doc of [{ findings: items }, items, { findings: 1 }, null, 'x', {}])
      await same('validateFindings', review.validateFindings, doc);
    for (const f of [{}, { severity: 'low' }, { scenario: 's' }, { severity: 'low', scenario: 's' }])
      await same('scenarioNote', review.scenarioNote, f);
    const lists = [
      [],
      [finding({ severity: 'low' }), finding({ verdict: 'uncertain', severity: 'high' })],
      [finding(), finding({ verdict: 'rejected' })],
      [finding({ severity: 'high' })],
    ];
    for (const list of lists)
      for (const max of ['none', 'low', 'medium', 'high', 'bogus'])
        await same('computeVerdict', review.computeVerdict, list, max, 2);
  }, 60_000);

  it('planApply: existing, hand-made, clipped and batch duplicates', async () => {
    const long = finding({ file: `f/${'d'.repeat(150)}.ts`, line: 2, summary: 'y'.repeat(200) });
    const subtasks = [
      { id: 's1', title: 'review: src/a.ts:10 Null deref', status: 'done', notes: '  ' },
      { id: 's2', title: 'review: dir with space/a.ts:3 boom', status: 'todo', notes: 'has' },
      { id: 's3', title: 'review: src/gone.ts:1 x', deletedAt: 'x' },
      { id: 's4', title: review.findingTitle(long), status: 'todo' },
      { title: 'review: src/near.ts:20 hand made' },
      { id: 's6' },
      null,
    ];
    const findings = [
      finding({ scenario: 'sc', severity: 'low' }),
      finding({ scenario: 'again' }),
      finding({ file: 'dir with space/a.ts', line: 4, summary: 'other', scenario: 'sc' }),
      finding({ file: 'src/gone.ts', line: 1, summary: 'x' }),
      long,
      finding({ file: 'src/near.ts', line: 22, summary: 'near', scenario: 'sc' }),
      finding({ file: 'src/new.ts', line: 1, summary: 'first' }),
      finding({ file: 'src/new.ts', line: 2, summary: 'second' }),
      finding({ verdict: 'uncertain' }),
    ];
    await same('planApply', review.planApply, findings, subtasks);
    await same('planApply', review.planApply, findings, null);
  }, 60_000);

  it('othersNote, also over the note limit', async () => {
    const others = Array.from({ length: 150 }, (_, i) =>
      finding({ verdict: 'uncertain', line: i % 2 ? i : undefined, scenario: `\r\n ${'ł'.repeat(300)}\nmore` }),
    );
    for (const o of [
      {},
      { level: 'low', baseSha: 'abcdef0123', createdCount: 0, skippedCount: 1 },
      { baseSha: 'abcdef0123', createdCount: 2 },
      { level: 'high', others: others.slice(0, 2), createdCount: 1 },
      { others },
    ])
      await same('othersNote', review.othersNote, o);
  }, 60_000);
});

describe.skipIf(!PROBE)('handoff', () => {
  it('frictionFromCalls', async () => {
    const at = '2026-01-02T00:00:00.000Z';
    const calls = [
      { tool: 'Bash', summary: 'a', status: 'error', at },
      { tool: 'Edit', status: 'error', at },
      { tool: 'Edit', summary: '', status: 'error', at },
      { tool: 'Read', status: 'ok', at },
      { tool: 'Old', status: 'error', at: '2026-01-01T00:00:00.000Z' },
      { summary: 's', status: 'error', at },
      { tool: 'NoTime', status: 'error' },
      { tool: 'W', status: 'error', at },
      { tool: 'W', status: 'error', at },
      { tool: 'W', status: 'error', at },
    ];
    for (const since of [null, at, '2026-01-03T00:00:00.000Z', 'nonsense', ''])
      await same('frictionFromCalls', handoff.frictionFromCalls, calls, since);
    await same('frictionFromCalls', handoff.frictionFromCalls, null, null);
  }, 60_000);

  it('buildHandoffDraft: full, empty and capped', async () => {
    const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    const base = { ref: 'root', sha: 'abc', source: 'root' };
    const diff = { files: [], untracked: [], insertions: 0, deletions: 0 };
    const empty = {
      task: {},
      base,
      claimedAt: null,
      diff,
      commits: [],
      uncommitted: [],
      projectDod: [],
      unpushed: null,
      toolCalls: [],
    };
    await same('buildHandoffDraft', handoff.buildHandoffDraft, empty);
    await same('buildHandoffDraft', handoff.buildHandoffDraft, {
      ...empty,
      task: {
        id: 't1',
        title: 'Ł',
        status: 'done',
        definitionOfDone: [],
        criteria: [{ text: 'a', done: true }, { text: 'b' }, {}],
        subtasks: [
          { id: 's2', title: 'B', status: 'blocked', position: 2, notes: `\n  ${emoji}\nx` },
          { id: 's1', title: 'A', status: 'todo', position: 1 },
          { id: 's3', title: 'C', status: 'done', position: 0 },
          { id: 's4', title: 'D', status: 'todo', position: 0, deletedAt: 'x' },
          { status: 'in_progress', position: '1' },
        ],
      },
      claimedAt: '2026-01-01T00:00:00.000Z',
      diff: {
        files: many(40, (i) => ({ path: `z${i}` })),
        untracked: many(20, (i) => `ą${i}`),
        insertions: 3,
        deletions: 1,
      },
      commits: many(60, (i) => ({ sha: `${i}`, subject: `subject ${i} ${'x'.repeat(60)}` })),
      uncommitted: many(55, (i) => `u${i}`),
      projectDod: [{ id: 'd', text: 'tests' }],
      unpushed: many(51, (i) => ({ sha: `${i}`, subject: 's' })),
    });
  }, 60_000);
});

describe.skipIf(!PROBE)('resume', () => {
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'awm resume ł-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('pickFilesToOpen and nextStep', async () => {
    const task = {
      subtasks: [
        { status: 'todo', files: ['later.ts', 'gone.ts'] },
        { status: 'in_progress', files: ['./././src\\A.ts', ' src/a.ts ', 'img.PNG', '.png', 'a.', 'x.lock', 5] },
        { status: 'in_progress', files: ['no.ts'], deletedAt: 'x' },
      ],
      summary: { files: ['/abs', 'C:/x', '../up', 'a..b', 'pnpm-lock.yaml', 'big.ts', 'edge.ts'] },
      files: ['task.ts', ''],
    };
    const paths = ['later.ts', 'src/A.ts', 'img.PNG', '.png', 'a.', 'x.lock', 'no.ts', '/abs', 'C:/x', '../up', 'a..b'];
    const sizes = Object.fromEntries([...paths, 'pnpm-lock.yaml', 'task.ts'].map((p) => [p, 1]));
    Object.assign(sizes, { 'big.ts': 262145, 'edge.ts': 262144 });
    const exists = (p) => (Object.hasOwn(sizes, p) ? { size: sizes[p] } : false);
    for (const limit of [undefined, 2]) {
      const node = resume.pickFilesToOpen(task, { exists, limit });
      expect(await viaRust('pickFilesToOpen', [task, sizes, limit])).toEqual({ value: node });
    }
    for (const list of [task.subtasks, [{ status: 'done' }], [{ status: 'todo', id: 'a' }], null])
      await same('nextStep', resume.nextStep, list);
  }, 60_000);

  it('latestSessionTask', async () => {
    const state = (name, s) => writeFileSync(join(dir, name), typeof s === 'string' ? s : JSON.stringify(s));
    const s = { taskId: 't', projectName: 'Proj', updatedAt: '2026-01-01T00:00:00.000Z' };
    state('b.json', { ...s, taskId: 'second' });
    state('a.json', { ...s, taskId: 'first', taskTitle: 'T', agentName: 'n' });
    state('c.json', '{broken');
    state('d.json', { ...s, taskId: 'other', projectName: 'x', updatedAt: '2027-01-01T00:00:00.000Z' });
    state('e.json', { ...s, taskId: '', updatedAt: '2027-01-01T00:00:00.000Z' });
    state('f.json', { ...s, updatedAt: 'never' });
    state('g.txt', { ...s, updatedAt: '2027-01-01T00:00:00.000Z' });
    mkdirSync(join(dir, 'h.json'));
    for (const [d, name] of [
      [dir, 'proj'],
      [dir, 'none'],
      [join(dir, 'missing'), 'proj'],
    ])
      await same('latestSessionTask', resume.latestSessionTask, d, name);
  }, 60_000);

  it('renderResume: every section', async () => {
    const empty = { task: {}, files: { open: [], rest: [] }, commits: [], commitsTotal: 0, picked: null };
    await same('renderResume', resume.renderResume, empty);
    const task = {
      id: 't1',
      title: 'Zaż\n  gęślą',
      status: 'in_progress',
      orphaned: true,
      assignedAgent: { name: 'bot' },
      summary: { changed: 'c', remaining: '', files: ['a', null], agentName: 'x', createdAt: 'now' },
      subtasks: [
        { id: 's1', title: 'A', status: 'done', notes: emoji.repeat(3) },
        { id: 's2', title: 'B\nB', status: 'odd', notes: ' ' },
        { id: 's3', title: 'C', status: 'todo' },
      ],
      notes: ` ${'n'.repeat(2100)} `,
      noteEntries: Array.from({ length: 12 }, (_, i) => ({
        body: i === 11 ? `two\r\nlines ${'q'.repeat(700)}` : `b${i}`,
        agentName: i % 2 ? 'a' : null,
        subtaskId: i % 3 ? 's1' : null,
        createdAt: i % 4 ? 'd' : null,
      })),
      noteEntriesTotal: 40,
      questions: [
        { status: 'answered', question: 'q\nq', answer: null },
        { status: 'open' },
        { status: 'cancelled', question: 'no' },
      ],
    };
    await same('renderResume', resume.renderResume, {
      task,
      picked: { updatedAt: 'u', agentName: null },
      files: { open: ['a'], rest: ['b', 'c'] },
      commits: [
        { sha: 'abcdef0123456789', text: null },
        { sha: 'ab', text: `a\n\`\`\`\`\n${'x\n'.repeat(50)}` },
        { sha: 'cd', text: 'one\r\ntwo ``\n\n' },
      ],
      commitsTotal: 12,
    });
    await same('renderResume', resume.renderResume, { ...empty, task: { ...task, summary: {}, assignedAgent: {} } });
  }, 60_000);

  it('recovery: parse, rules and Markdown', async () => {
    const porcelain =
      'worktree /a b\nHEAD 1\nbranch refs/heads/feat/t1\n\nworktree /bare\nbare\n\n\nworktree /d\r\ndetached\r\n\r\nworktree /p\nprunable gone\n';
    await same('parseWorktrees', resume.parseWorktrees, porcelain);
    await same('parseWorktrees', resume.parseWorktrees, '');
    const tasks = [
      { id: 't1', title: ' A\n b ', status: 'in_progress', orphaned: true, assignedAgent: { name: 'n' } },
      { status: 'in_progress', orphaned: true },
      { id: 't3', status: 'todo', orphaned: true },
    ];
    const worktrees = [
      { path: '/w1', branch: 'feat/t1', dirty: 3 },
      { path: '/w2', branch: 'feat/t1', dirty: 20 },
      { path: '/w3', branch: null, dirty: 1 },
      { path: '/w4', branch: 'x', dirty: 0 },
      { path: '/w5', branch: 'x', dirty: null },
    ];
    const rec = resume.buildRecovery(tasks, '/x', () => worktrees);
    expect(await viaRust('buildRecovery', [tasks, worktrees])).toEqual({ value: JSON.parse(JSON.stringify(rec)) });
    await same('renderRecovery', resume.renderRecovery, rec);
    await same(
      'renderRecovery',
      resume.renderRecovery,
      resume.buildRecovery(null, '/x', () => []),
    );
  }, 60_000);

  it.skipIf(!HAS_GIT)(
    'inspectWorktrees',
    async () => {
      const r = makeRepo({ parent: dir });
      r.write('a.txt', 'x\n');
      r.commit('2026-01-01T00:00:00Z', 'init');
      r.run('worktree', 'add', '-q', '-b', 'feat/ł', join(r.base, 'wt'));
      r.run('worktree', 'add', '-q', '-b', 'gone', join(r.base, 'gone'));
      writeFileSync(join(r.base, 'wt', 'new ł.txt'), 'x\n');
      rmSync(join(r.base, 'gone'), { recursive: true });
      for (const cwd of [r.repo, dir]) await same('inspectWorktrees', resume.inspectWorktrees, cwd);
    },
    60_000,
  );
});
