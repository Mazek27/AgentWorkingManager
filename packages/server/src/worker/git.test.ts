import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodeExec } from './exec.js';
import { branchName, createGit, GitError, Mutex, parseWorktreeList, worktreePath, worktreeTaskId } from './git.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'awm test',
  GIT_AUTHOR_EMAIL: 'awm@test.invalid',
  GIT_COMMITTER_NAME: 'awm test',
  GIT_COMMITTER_EMAIL: 'awm@test.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const res = await nodeExec('git', args, { cwd, env: ENV });
  if (res.code !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

let tmp: string;
let origin: string;
let root: string;
const git = createGit(nodeExec, ENV);

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'awm-worker-git-')));
  origin = path.join(tmp, 'origin.git');
  root = path.join(tmp, 'repo');
  await sh(tmp, 'init', '--quiet', '--bare', '-b', 'main', origin);
  await sh(tmp, 'init', '--quiet', '-b', 'main', root);
  writeFileSync(path.join(root, 'README.md'), 'hi\n');
  await sh(root, 'add', '.');
  await sh(root, 'commit', '--quiet', '-m', 'init');
  await sh(root, 'remote', 'add', 'origin', origin);
  await sh(root, 'push', '--quiet', '-u', 'origin', 'main');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('naming', () => {
  it('builds the worktree path and branch', () => {
    expect(worktreePath('/r', 'abc')).toBe(path.join('/r', '.claude', 'worktrees', 'awm-worker-abc'));
    expect(branchName({ id: 'abc', key: 'AWM-12' }, 1)).toBe('awm/AWM-12');
    expect(branchName({ id: 'abc', key: null }, 1)).toBe('awm/abc');
    expect(branchName({ id: 'abc' }, 3)).toBe('awm/abc-3');
  });

  it('maps a worker worktree path back to its task id', () => {
    expect(worktreeTaskId('/r', worktreePath('/r', 'abc'))).toBe('abc');
    expect(worktreeTaskId('/r', '/r/.claude/worktrees/agent-x')).toBeNull();
    expect(worktreeTaskId('/r', '/elsewhere/.claude/worktrees/awm-worker-abc')).toBeNull();
    expect(worktreeTaskId('/r', '/r/.claude/worktrees/awm-worker-')).toBeNull();
  });

  it('parses git worktree list --porcelain', () => {
    const text = 'worktree /r\nHEAD 1\nbranch refs/heads/main\n\nworktree /r/w\nHEAD 2\ndetached\n';
    expect(parseWorktreeList(text)).toEqual([
      { path: '/r', branch: 'main' },
      { path: '/r/w', branch: null },
    ]);
  });
});

describe('Mutex', () => {
  it('runs sections one at a time in order, also after a failure', async () => {
    const m = new Mutex();
    const order: string[] = [];
    const slow = (name: string, ms: number) =>
      m.run(async () => {
        order.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`${name}:end`);
        return name;
      });
    const failing = m.run(async () => {
      throw new Error('boom');
    });
    const results = await Promise.allSettled([slow('a', 20), failing, slow('b', 1)]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});

describe('createGit (real git, temp repo + bare origin)', () => {
  it('checks repo, remote and remote branches', async () => {
    expect(await git.isRepo(root)).toBe(true);
    expect(await git.isRepo(tmp)).toBe(false);
    expect(await git.hasRemote(root, 'origin')).toBe(true);
    expect(await git.hasRemote(root, 'upstream')).toBe(false);
    expect(await git.remoteHasBranch(root, 'main')).toBe(true);
    expect(await git.remoteHasBranch(root, 'nope')).toBe(false);
  });

  it('reads the origin url, trimmed, and returns an empty string without origin or outside a repo', async () => {
    expect(await git.originUrl(root)).toBe(origin);

    const noRemote = path.join(tmp, 'no-remote');
    await sh(tmp, 'init', '--quiet', '-b', 'main', noRemote);
    await sh(noRemote, 'remote', 'add', 'upstream', origin);
    expect(await git.originUrl(noRemote)).toBe('');

    const notRepo = mkdtempSync(path.join(os.tmpdir(), 'awm-worker-norepo-'));
    try {
      expect(await git.isRepo(notRepo)).toBe(false);
      expect(await git.originUrl(notRepo)).toBe('');
    } finally {
      rmSync(notRepo, { recursive: true, force: true });
    }
  });

  it('originUrl falls back to an empty string when git cannot run', async () => {
    const failing = createGit(async () => ({ code: null, stdout: 'ignored\n', stderr: 'spawn git ENOENT' }), ENV);
    expect(await failing.originUrl(root)).toBe('');
    const calls: { args: string[]; cwd?: string }[] = [];
    const ok = createGit(async (_bin, args, opts) => {
      calls.push({ args, cwd: opts?.cwd });
      return { code: 0, stdout: '  git@github.com:o/r.git\n', stderr: '' };
    }, ENV);
    expect(await ok.originUrl('/some/dir')).toBe('git@github.com:o/r.git');
    expect(calls).toEqual([{ args: ['remote', 'get-url', 'origin'], cwd: '/some/dir' }]);
  });

  it('adds a worktree on a fresh branch from origin/<base>, counts commits ahead, sees the pushed branch', async () => {
    const wt = worktreePath(root, 'task1');
    await git.addWorktree(root, wt, 'awm/task1', 'main');
    expect(existsSync(path.join(wt, 'README.md'))).toBe(true);
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awm/task1');
    // --no-track: the branch has no upstream, so a bare `git push` can never land on main.
    expect((await nodeExec('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: wt, env: ENV })).code).not.toBe(0);
    expect(await git.aheadCount(wt, 'main')).toBe(0);

    writeFileSync(path.join(wt, 'a.txt'), 'a\n');
    await sh(wt, 'add', '.');
    await sh(wt, 'commit', '--quiet', '-m', 'a');
    expect(await git.aheadCount(wt, 'main')).toBe(1);
    expect(await git.remoteHasBranch(root, 'awm/task1')).toBe(false);
    await sh(wt, 'push', '--quiet', '-u', 'origin', 'awm/task1');
    expect(await git.remoteHasBranch(root, 'awm/task1')).toBe(true);

    const listed = await git.listWorktrees(root);
    expect(listed).toContainEqual({ path: wt, branch: 'awm/task1' });
  });

  it('addClone: a shared no-checkout clone on a fresh branch from origin/<base>; replaces and removes it', async () => {
    const wt = worktreePath(root, 'clone1');
    await git.addClone(root, wt, 'awm/clone1', 'main');
    expect(existsSync(path.join(wt, 'README.md'))).toBe(true);
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awm/clone1');
    expect(await sh(wt, 'remote', 'get-url', 'origin')).toBe(origin);
    expect(await sh(wt, 'rev-parse', 'refs/remotes/origin/main')).toBe(
      await sh(root, 'rev-parse', 'refs/remotes/origin/main'),
    );
    expect(readFileSync(path.join(wt, '.git', 'objects', 'info', 'alternates'), 'utf8')).toContain(
      path.join(root, '.git', 'objects'),
    );
    expect((await nodeExec('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: wt, env: ENV })).code).not.toBe(0);
    expect(await git.aheadCount(wt, 'main')).toBe(0);
    // not a registered worktree of root
    expect(await git.listWorktrees(root)).not.toContainEqual(expect.objectContaining({ path: wt }));
    expect(await git.listWorkerDirs(root)).toContain(wt);

    writeFileSync(path.join(wt, 'stale.txt'), 'x');
    await git.addClone(root, wt, 'awm/clone1-2', 'main');
    expect(existsSync(path.join(wt, 'stale.txt'))).toBe(false);
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awm/clone1-2');

    await git.removeClone(root, wt);
    expect(existsSync(wt)).toBe(false);
    expect(await git.listWorkerDirs(root)).not.toContain(wt);
  });

  it('objectsDir: the common object database for a main checkout and a linked worktree; null outside a repo', async () => {
    const objects = path.join(root, '.git', 'objects');
    expect(await git.objectsDir(root)).toBe(objects);
    expect(await git.objectsDir(tmp)).toBeNull();
    const linked = path.join(tmp, 'linked-wt');
    await sh(root, 'worktree', 'add', '--quiet', '--detach', linked, 'main');
    expect(await git.objectsDir(linked)).toBe(objects);
    // addClone from a linked worktree borrows the common objects through alternates
    const wt = path.join(tmp, 'clone-from-linked');
    await git.addClone(linked, wt, 'awm/from-linked', 'main');
    expect(readFileSync(path.join(wt, '.git', 'objects', 'info', 'alternates'), 'utf8')).toContain(objects);
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awm/from-linked');
    expect(await git.aheadCount(wt, 'main')).toBe(0);
    await git.removeClone(linked, wt);
    await sh(root, 'worktree', 'remove', '--force', linked);
  });

  it('replaces an existing worktree at the same path (next attempt) and removes it', async () => {
    const wt = worktreePath(root, 'task2');
    await git.addWorktree(root, wt, 'awm/task2', 'main');
    writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n');
    await git.addWorktree(root, wt, 'awm/task2-2', 'main');
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('awm/task2-2');
    expect(existsSync(path.join(wt, 'dirty.txt'))).toBe(false);

    await git.removeWorktree(root, wt);
    expect(existsSync(wt)).toBe(false);
    expect((await git.listWorktrees(root)).map((w) => w.path)).not.toContain(wt);
    // Removing again is a no-op.
    await git.removeWorktree(root, wt);
  });

  it('prunes a worktree whose directory was deleted by hand', async () => {
    const wt = worktreePath(root, 'task3');
    await git.addWorktree(root, wt, 'awm/task3', 'main');
    rmSync(wt, { recursive: true, force: true });
    await git.prune(root);
    expect((await git.listWorktrees(root)).map((w) => w.path)).not.toContain(wt);
  });

  it('throws GitError with the command and its stderr', async () => {
    const err = await git
      .addWorktree(root, worktreePath(root, 'task4'), 'awm/task4', 'no-such-base')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/git fetch --quiet origin no-such-base failed/);
  });

  it('serialises concurrent worktree adds', async () => {
    const paths = ['c1', 'c2', 'c3'].map((id) => worktreePath(root, id));
    await Promise.all(paths.map((p, i) => git.addWorktree(root, p, `awm/c${i}`, 'main')));
    for (const p of paths) expect(existsSync(path.join(p, 'README.md'))).toBe(true);
  });
});
