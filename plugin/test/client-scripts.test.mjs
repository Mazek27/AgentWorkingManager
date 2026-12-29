// The Rust client's plumbing of the skill commands (gates.rs, git.rs) answers like gates.mjs and scripts/lib/git.mjs.
// Rust answers are compared with Node's on the same repository; skipped without AWM_CLIENT_PROBE.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as gates from '../hooks/scripts/gates.mjs';
import * as git from '../scripts/lib/git.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

async function same(name, fn, ...args) {
  let node;
  try {
    node = { value: fn(...args) };
  } catch (err) {
    node = { error: err.message };
  }
  const rust = await viaRust(name, args);
  expect(rust, `${name}(${JSON.stringify(args)})`).toEqual(JSON.parse(JSON.stringify(node)));
  return node;
}

describe.skipIf(!PROBE)('gates', () => {
  it('matchesAny: every glob form', async () => {
    const paths = [
      'a.md',
      'docs/a.md',
      './docs/x/b.md',
      '/deploy/x',
      'deployment/x',
      'deploy',
      'src\\win\\a.ts',
      'crates/awm-db/src/migrations.rs',
      'a[b.txt',
      'a{b}.txt',
      'x-1.ts',
      'x/1.ts',
      'x+1.ts',
      'a*b',
      'zażółć/ł.md',
      '',
    ];
    const globs = [
      '*.md',
      'docs/**',
      '**/*.md',
      '**',
      'deploy/',
      './deploy/**',
      'a**d',
      'src/*/a.{ts,js}',
      '{docs,{src,crates}/**}/*.{md,rs}',
      'crates/*/src/migrations.rs',
      'a[b.txt',
      'a{b}.txt',
      'a\\*b',
      'a\\{b\\}.txt',
      'x[-+]1.ts',
      'x[!-]1.ts',
      'x[!+]1.ts',
      'x[^a-z]1.ts',
      'x[]-]1.ts',
      'x[a&&-]1.ts',
      'x?1.ts',
      '{a,b',
      'x.1',
      'zaż*/?.md',
      '\\',
      ' *.ts ',
    ];
    for (const glob of globs) for (const path of paths) await same('matchesAny', gates.matchesAny, path, [glob]);
    await same('matchesAny', gates.matchesAny, 'a.md', [1, '', null, '*.md']);
  }, 60_000);

  it('reviewGateState and openReviewSubtasks', async () => {
    const ok = { sha: 'abc', verdict: 'pass', dirty: false, model: 'opus' };
    const records = [null, ok, { ...ok, verdict: 'fail' }, { ...ok, dirty: true }, { ...ok, model: undefined }];
    for (const review of [null, {}, { model: 'opus' }, { model: 'haiku' }, { model: 'gpt' }])
      for (const record of records)
        for (const tail of [
          [0, 'abc', false],
          [0, 'abc', true],
          [0, 'abd', false],
          [0, null, true],
          [2, null, false],
        ])
          await same('reviewGateState', gates.reviewGateState, review, record, ...tail);
    const subtasks = [
      { title: 'review: a', status: 'todo' },
      { title: 'review: b', status: 'done' },
      { title: 'review: c', status: 'todo', deletedAt: 'x' },
      { title: 'reviews', status: 'todo' },
      null,
    ];
    await same('openReviewSubtasks', gates.openReviewSubtasks, { subtasks });
    await same('openReviewSubtasks', gates.openReviewSubtasks, null);
  }, 60_000);
});

describe.skipIf(!PROBE || !HAS_GIT)('git', () => {
  let r;
  let empty;
  let shas;
  let side;

  beforeAll(() => {
    empty = makeRepo();
    empty.write('new.txt', 'x\n');
    r = makeRepo();
    r.write('a.txt', 'one\n');
    r.write('dir with space/zażółć.txt', 'x\n');
    r.write('bin', '\0\x01');
    shas = [r.commit('2026-01-01T10:00:00Z', 'first: init')];
    r.write('a.txt', 'one\ntwo\n');
    shas.push(r.commit('2026-01-02T10:00:00Z', 'second'));
    r.write('b.txt', 'b\n');
    shas.push(r.commit('2026-01-03T10:00:00Z', 'third  ł "x"'));
    r.run('checkout', '-q', '-b', 'side', shas[0]);
    r.write('side.txt', 'x\n');
    side = r.commit('2026-01-01T12:00:00Z', 'side');
    r.run('checkout', '-q', '-');
    r.write('b.txt', 'b\nb2\n');
    r.write('bin', '\0\x02');
    r.write('new ł.txt', 'u\n');
  });
  afterAll(() => {
    for (const repo of [r, empty]) rmSync(repo.base, { recursive: true, force: true });
  });

  it('answers and errors of every helper, also without commits and outside a repository', async () => {
    const outside = join(r.base, 'nope');
    for (const cwd of [r.repo, join(r.repo, 'dir with space'), empty.repo, r.base, outside]) {
      await same('headSha', gates.headSha, cwd);
      await same('isDirty', gates.isDirty, cwd);
      await same('repoRoot', git.repoRoot, cwd);
      await same('uncommittedFiles', git.uncommittedFiles, cwd);
      await same('unpushedCommits', git.unpushedCommits, cwd);
      for (const base of [shas[0], git.EMPTY_TREE, '-x', 'deadbeef']) {
        await same('diffFiles', git.diffFiles, cwd, base);
        await same('commitsSince', git.commitsSince, cwd, base);
      }
    }
    await same('commitsSince', git.commitsSince, r.repo, git.EMPTY_TREE, 2);
    r.run('remote', 'add', 'origin', r.base);
    r.run('update-ref', 'refs/remotes/origin/main', shas[1]);
    expect((await same('unpushedCommits', git.unpushedCommits, r.repo)).value).toHaveLength(1);
  }, 60_000);

  it('resolveBase: every source', async () => {
    const [c1, c2, c3] = shas;
    const missing = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const seen = new Set();
    for (const cwd of [r.repo, empty.repo])
      for (const argBase of [undefined, '', 'HEAD~1', 'nope', '--output=x'])
        for (const since of [undefined, 'x', '2025-01-01', '2026-01-02T10:00:00.900Z', '2026-02-01T00:00:00.000Z'])
          for (const linkedCommits of [[], [c3], [c2, c3], [side, c3], [missing, 'zz', null, c2.slice(0, 12)], [c1]]) {
            const out = await same('resolveBase', git.resolveBase, { cwd, argBase, since, linkedCommits });
            seen.add(out.value?.source ?? 'error');
          }
    expect([...seen].sort()).toEqual(['arg', 'claim', 'error', 'linked', 'root']);
  }, 120_000);

  it('claimTime, linkedCommitsOf, parseNumstatZ', async () => {
    const row = (type, agentId, createdAt) => ({ type, agentId, createdAt });
    const rows = [
      row('task.created', 'a1', '2026-01-02T00:00:00.000Z'),
      row('task.claimed', 'a2', '2026-01-05T00:00:00.000Z'),
      row('task.claimed', 'a1', '2026-01-03T00:00:00.000Z'),
      row('task.claimed', 'a1', '2026-01-04T00:00:00.000Z'),
      row('task.claimed', 'a1', null),
    ];
    for (const assignedAgentId of ['a1', 'a2', 'a3', null])
      for (const activity of [rows, rows.slice(0, 1), [], null])
        await same('claimTime', git.claimTime, { assignedAgentId, createdAt: '2026-01-01' }, activity);
    const task = { commits: ['a', 'b'], subtasks: [{ commits: ['b', 'c'] }, {}] };
    await same('linkedCommitsOf', git.linkedCommitsOf, task);
    await same('linkedCommitsOf', git.linkedCommitsOf, {});
    await same('parseNumstatZ', git.parseNumstatZ, '1\t0\ta\tb\0-\t-\timg\0\0garbage\0\t1\ty\0');
  }, 60_000);
});
