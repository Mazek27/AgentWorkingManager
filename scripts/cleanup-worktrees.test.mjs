// Tests for scripts/cleanup-worktrees.mjs. Run: node --test scripts/cleanup-worktrees.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  parseLockPid,
  parseWorktreePorcelain,
  planCleanup,
  taskIdFromBranch,
} from './cleanup-worktrees.mjs';

const script = resolve(dirname(fileURLToPath(import.meta.url)), 'cleanup-worktrees.mjs');
const NOW = 1_000_000_000_000;
const OLD = NOW - 48 * 3_600_000;
const alive = (pid) => pid === 111;

const wt = (over) => ({
  path: '/w/x',
  branch: null,
  locked: false,
  prunable: false,
  exists: true,
  merged: true,
  dirty: false,
  mtimeMs: OLD,
  isMain: false,
  isCurrent: false,
  ...over,
});
const plan = (worktrees, extra = {}) =>
  planCleanup({ worktrees, local: [], remote: [], openPrHeads: new Set(), now: NOW, isAlive: alive, ...extra });
const reasonOf = (p, path) => p.worktrees.keep.find((w) => w.path === path)?.reason;

test('parseWorktreePorcelain', () => {
  const t =
    'worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/agent-1\nHEAD bbb\nbranch refs/heads/worktree-agent-1\nlocked claude agent agent-1 (pid 5 start 9)\n\nworktree /w\nHEAD ccc\ndetached\nlocked\nprunable gitdir file points to non-existent location\n';
  const l = parseWorktreePorcelain(t);
  assert.equal(l.length, 3);
  assert.equal(l[0].branch, 'main');
  assert.equal(l[1].locked, 'claude agent agent-1 (pid 5 start 9)');
  assert.equal(l[2].detached, true);
  assert.equal(l[2].locked, true);
  assert.equal(l[2].prunable, true);
});

test('parseLockPid', () => {
  assert.equal(parseLockPid('claude agent agent-a00b (pid 14104 start 11215)'), 14104);
  assert.equal(parseLockPid('manual'), null);
  assert.equal(parseLockPid(''), null);
});

test('worktree keep reasons', () => {
  const p = plan([
    wt({ path: '/main', isMain: true }),
    wt({ path: '/cur', isCurrent: true }),
    wt({ path: '/live', locked: 'claude agent a (pid 111 start 1)' }),
    wt({ path: '/lockednopid', locked: 'because' }),
    wt({ path: '/barelock', locked: true }),
    wt({ path: '/unmerged', merged: false }),
    wt({ path: '/dirty', dirty: true }),
    wt({ path: '/young', mtimeMs: NOW - 3_600_000 }),
    wt({ path: '/ok', branch: 'feat/ok' }),
    wt({ path: '/stale', locked: 'claude agent a (pid 222 start 1)' }),
    wt({ path: '/missing', exists: false, prunable: true }),
    wt({ path: '/missinglive', exists: false, prunable: true, locked: 'claude agent a (pid 111 start 1)' }),
  ]);
  assert.equal(reasonOf(p, '/main'), 'main worktree');
  assert.equal(reasonOf(p, '/cur'), 'current worktree');
  assert.match(reasonOf(p, '/live'), /live process 111/);
  assert.equal(reasonOf(p, '/lockednopid'), 'locked');
  assert.equal(reasonOf(p, '/barelock'), 'locked');
  assert.equal(reasonOf(p, '/unmerged'), 'unmerged');
  assert.equal(reasonOf(p, '/dirty'), 'dirty');
  assert.equal(reasonOf(p, '/young'), 'young');
  assert.ok(reasonOf(p, '/missinglive'));
  const removed = Object.fromEntries(p.worktrees.remove.map((w) => [w.path, w]));
  assert.deepEqual(Object.keys(removed).sort(), ['/missing', '/ok', '/stale']);
  assert.equal(removed['/stale'].unlockFirst, true);
  assert.equal(removed['/ok'].unlockFirst, false);
  assert.equal(removed['/missing'].missing, true);
});

test('local branch rules', () => {
  const worktrees = [
    wt({ path: '/m', isMain: true, branch: 'main' }),
    wt({ path: '/r/agent-keep', branch: 'worktree-agent-keep', merged: false }),
    wt({ path: '/r/agent-gone', branch: 'worktree-agent-gone' }),
    wt({ path: '/k', branch: 'feat/in-kept', dirty: true }),
  ];
  const names = [
    'main',
    'master',
    'HEAD',
    'feat/merged',
    'feat/unmerged',
    'feat/in-kept',
    'worktree-agent-keep',
    'worktree-agent-gone',
    'feat/pr',
  ];
  const local = names.map((name) => ({ name, merged: name !== 'feat/unmerged' }));
  const p = plan(worktrees, { local, openPrHeads: new Set(['feat/pr']) });
  assert.deepEqual(p.localBranches.delete.sort(), ['feat/merged', 'worktree-agent-gone']);
  const why = Object.fromEntries(p.localBranches.keep.map((b) => [b.name, b.reason]));
  assert.equal(why['feat/pr'], 'open PR');
  assert.equal(why['feat/unmerged'], 'unmerged');
  assert.equal(why['feat/in-kept'], 'checked out in a kept worktree');
  assert.equal(why['worktree-agent-keep'], 'checked out in a kept worktree');
  assert.equal(why.main, 'protected');
});

test('worktree-agent branch of a kept agent worktree is kept even when not checked out', () => {
  const p = plan([wt({ path: '/r/agent-z', branch: 'other', dirty: true })], {
    local: [{ name: 'worktree-agent-z', merged: true }],
  });
  assert.equal(p.localBranches.keep[0].reason, 'branch of a kept worktree');
});

test('base branch name is protected, remote rules', () => {
  const remote = [
    { name: 'main', merged: true },
    { name: 'develop', merged: true },
    { name: 'a', merged: true },
    { name: 'b', merged: false },
    { name: 'pr', merged: true },
  ];
  const p = plan([], { base: 'origin/develop', remote, openPrHeads: new Set(['pr']) });
  assert.deepEqual(p.remoteBranches.delete, ['a']);
  const g = plan([], { remote, openPrHeads: null });
  assert.deepEqual(g.remoteBranches.delete, []);
  assert.match(g.remoteBranches.keep.find((b) => b.name === 'main').reason, /protected/);
  assert.match(g.remoteBranches.keep.find((b) => b.name === 'a').reason, /gh unavailable/);
  const l = plan([], { local: [{ name: 'x', merged: true }], openPrHeads: null });
  assert.deepEqual(l.localBranches.delete, ['x']); // local stays deletable without gh
});

test('parseArgs', () => {
  const o = parseArgs([
    '--apply',
    '--remote',
    '--base',
    'up/dev',
    '--remote-name',
    'up',
    '--min-age-hours',
    '2',
    '--no-fetch',
    '--json',
  ]);
  assert.deepEqual(o, {
    apply: true,
    remote: true,
    base: 'up/dev',
    remoteName: 'up',
    minAgeHours: 2,
    fetch: false,
    json: true,
  });
  assert.throws(() => parseArgs(['--nope']));
  assert.throws(() => parseArgs(['--base']));
  assert.throws(() => parseArgs(['--min-age-hours', 'x']));
});

// ---- end to end against a temp repo ----

const skip = process.platform === 'win32' ? 'fake gh needs a POSIX shebang' : false;

test('e2e: dry run changes nothing, --apply --remote removes exactly the merged ones', { skip }, () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'awm-cleanup-test-')));
  try {
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/usr/bin/env node\nconsole.log("[]");\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    };
    const sh = (cwd, ...args) => {
      const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const origin = join(tmp, 'origin.git');
    const repo = join(tmp, 'repo');
    sh(tmp, 'init', '--bare', '-b', 'main', origin);
    sh(tmp, 'clone', origin, repo);
    sh(repo, 'checkout', '-B', 'main');
    const commit = (cwd, file, msg) => {
      writeFileSync(join(cwd, file), msg);
      sh(cwd, 'add', file);
      sh(cwd, 'commit', '-m', msg);
    };
    commit(repo, 'a.txt', 'a');
    sh(repo, 'push', '-u', 'origin', 'main');
    const wtDir = join(tmp, 'wt');
    const add = (name) => {
      const p = join(wtDir, name.replace('/', '-'));
      sh(repo, 'worktree', 'add', '-b', name, p, 'main');
      return p;
    };
    const merged = add('feat/merged');
    commit(merged, 'm.txt', 'm');
    sh(repo, 'merge', '--no-ff', '-m', 'merge m', 'feat/merged');
    const unmerged = add('feat/unmerged');
    commit(unmerged, 'u.txt', 'u');
    const dirty = add('feat/dirty');
    writeFileSync(join(dirty, 'wip.txt'), 'wip');
    const live = add('feat/live');
    sh(repo, 'worktree', 'lock', '--reason', `claude agent agent-live (pid ${process.pid} start 1)`, live);
    sh(repo, 'push', 'origin', 'main', 'feat/merged', 'feat/unmerged');

    const run = (...a) =>
      spawnSync(process.execPath, [script, '--no-fetch', '--min-age-hours', '0', ...a], {
        cwd: repo,
        env,
        encoding: 'utf8',
      });
    const state = () => ({
      wts: sh(repo, 'worktree', 'list', '--porcelain'),
      br: sh(repo, 'branch', '--list'),
      rem: sh(repo, 'branch', '-r'),
    });

    const before = state();
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(state(), before);
    assert.match(dry.stdout, /Worktrees to remove \(1\)/);
    assert.match(dry.stdout, /--apply --remote deletes them/);

    const json = JSON.parse(run('--json').stdout);
    assert.deepEqual(
      json.plan.worktrees.remove.map((w) => w.branch),
      ['feat/merged'],
    );
    const kept = Object.fromEntries(json.plan.worktrees.keep.map((w) => [w.branch, w.reason]));
    assert.equal(kept['feat/unmerged'], 'unmerged');
    assert.equal(kept['feat/dirty'], 'dirty');
    assert.match(kept['feat/live'], /live process/);

    const res = run('--apply', '--remote');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(existsSync(merged), false);
    for (const p of [unmerged, dirty, live]) assert.equal(existsSync(p), true);
    const after = state();
    assert.doesNotMatch(after.br, /feat\/merged/);
    for (const b of ['feat/unmerged', 'feat/dirty', 'feat/live', 'main']) assert.match(after.br, new RegExp(b));
    const originBranches = sh(origin, 'branch', '--list');
    assert.doesNotMatch(originBranches, /feat\/merged/);
    assert.match(originBranches, /feat\/unmerged/);
    assert.match(originBranches, /main/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('taskIdFromBranch', () => {
  assert.equal(taskIdFromBranch('feat/wUPkdPf6FZwu'), 'wUPkdPf6FZwu');
  assert.equal(taskIdFromBranch('fix/8SqrAsCsNwe-actual-once'), null); // 11 chars: not an id
  assert.equal(taskIdFromBranch('chore/Wup2cgRxthoK-remove-node'), 'Wup2cgRxthoK');
  assert.equal(taskIdFromBranch('worktree-agent-abc'), null);
});
