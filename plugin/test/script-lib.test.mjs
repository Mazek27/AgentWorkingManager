// Unit tests for plugin/scripts/lib/cli.mjs and git.mjs (pure parts, plus a temporary git repository).
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseArgs, runCli, UsageError } from '../scripts/lib/cli.mjs';
import {
  claimTime,
  commitsSince,
  diffFiles,
  EMPTY_TREE,
  GitError,
  git,
  linkedCommitsOf,
  parseNumstatZ,
  repoRoot,
  resolveBase,
  uncommittedFiles,
} from '../scripts/lib/git.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

describe('linkedCommitsOf', () => {
  it('task commits first, then subtask commits, de-duplicated', () => {
    expect(
      linkedCommitsOf({ commits: ['a', 'b'], subtasks: [{ commits: ['b', 'c'] }, { commits: undefined }, {}] }),
    ).toEqual(['a', 'b', 'c']);
    expect(linkedCommitsOf({})).toEqual([]);
  });
});

describe('parseArgs', () => {
  const spec = { values: ['task', 'awm-url', 'base'], booleans: ['yes'] };

  it('accepts --name value, --name=value, booleans and collects positionals into _', () => {
    expect(parseArgs(['--task', 't1', '--base=main', 'extra', '--yes', 'more'], spec)).toEqual({
      _: ['extra', 'more'],
      task: 't1',
      base: 'main',
      yes: true,
    });
  });

  it('returns only the given flags and an empty _ for no arguments', () => {
    expect(parseArgs([], spec)).toEqual({ _: [] });
  });

  it('takes "-" as a value and keeps "=" inside values', () => {
    expect(parseArgs(['--base', '-', '--awm-url=http://h:1/?a=b'], spec)).toEqual({
      _: [],
      base: '-',
      'awm-url': 'http://h:1/?a=b',
    });
  });

  it('the last occurrence wins', () => {
    expect(parseArgs(['--task', 'a', '--task=b'], spec).task).toBe('b');
  });

  it('throws UsageError for an unknown flag, a missing or empty value and a boolean with a value', () => {
    expect(() => parseArgs(['--nope'], spec)).toThrow(UsageError);
    expect(() => parseArgs(['--nope'], spec)).toThrow(/unknown argument --nope/);
    expect(() => parseArgs(['--task'], spec)).toThrow(/--task needs a value/);
    expect(() => parseArgs(['--task', '--yes'], spec)).toThrow(/--task needs a value/);
    expect(() => parseArgs(['--task='], spec)).toThrow(UsageError);
    expect(() => parseArgs(['--yes=1'], spec)).toThrow(UsageError);
  });

  it('works without a spec (no flags accepted)', () => {
    expect(parseArgs(['a', 'b'])).toEqual({ _: ['a', 'b'] });
    expect(() => parseArgs(['--x'])).toThrow(UsageError);
  });
});

describe('runCli', () => {
  /** Runs runCli with stdout/stderr captured; restores process.exitCode. */
  async function capture(fn) {
    const out = [];
    const err = [];
    const so = vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
    const se = vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
    const saved = process.exitCode;
    try {
      await runCli('awm-x', 'usage: node awm-x.mjs', fn);
      return { stdout: out.join(''), stderr: err.join(''), code: process.exitCode };
    } finally {
      so.mockRestore();
      se.mockRestore();
      process.exitCode = saved;
    }
  }

  it('prints a result as one JSON line (a string as is)', async () => {
    expect(await capture(async () => ({ ok: true }))).toMatchObject({ stdout: '{"ok":true}\n', stderr: '' });
    expect((await capture(async () => '# md')).stdout).toBe('# md\n');
  });

  it('UsageError: message and usage line, exit 1', async () => {
    const r = await capture(async () => {
      throw new UsageError('--task is required');
    });
    expect(r).toEqual({ stdout: '', stderr: 'awm-x: --task is required\nusage: node awm-x.mjs\n', code: 1 });
  });

  it('a server error names the AWM address, a git error does not; both exit 2', async () => {
    const server = await capture(async () => {
      throw new Error('HTTP 404');
    });
    expect(server.code).toBe(2);
    expect(server.stderr).toMatch(/^awm-x: HTTP 404 \(AWM at .+\)\n$/);
    const gitErr = await capture(async () => {
      throw new GitError('fatal: not a git repository');
    });
    expect(gitErr).toEqual({ stdout: '', stderr: 'awm-x: fatal: not a git repository\n', code: 2 });
    expect(new GitError('x').name).toBe('GitError');
  });
});

describe('parseNumstatZ', () => {
  it('parses text files, binary files (-\\t-) and empty output', () => {
    expect(parseNumstatZ('')).toEqual([]);
    expect(parseNumstatZ('3\t1\ta.txt\0-\t-\timg.png\0')).toEqual([
      { path: 'a.txt', insertions: 3, deletions: 1, binary: false },
      { path: 'img.png', insertions: 0, deletions: 0, binary: true },
    ]);
  });

  it('keeps paths with spaces, non-ASCII names and subfolders', () => {
    const out = '10\t0\tdir with space/zażółć gęślą.txt\0' + '0\t2\tsrc/ü ö/a b.ts\0';
    expect(parseNumstatZ(out)).toEqual([
      { path: 'dir with space/zażółć gęślą.txt', insertions: 10, deletions: 0, binary: false },
      { path: 'src/ü ö/a b.ts', insertions: 0, deletions: 2, binary: false },
    ]);
  });

  it('ignores trailing NULs and malformed chunks', () => {
    expect(parseNumstatZ('1\t1\tx\0\0garbage\0')).toEqual([{ path: 'x', insertions: 1, deletions: 1, binary: false }]);
  });
});

describe('claimTime', () => {
  const task = { assignedAgentId: 'a1', createdAt: '2026-01-01T00:00:00.000Z' };
  const row = (type, agentId, createdAt) => ({ type, agentId, createdAt });

  it('is the newest task.claimed row of the assignee (any row order)', () => {
    const activity = [
      row('task.claimed', 'a2', '2026-01-05T00:00:00.000Z'),
      row('task.claimed', 'a1', '2026-01-02T00:00:00.000Z'),
      row('task.claimed', 'a1', '2026-01-04T00:00:00.000Z'),
      row('task.created', 'a1', '2026-01-01T12:00:00.000Z'),
    ];
    expect(claimTime(task, activity)).toBe('2026-01-04T00:00:00.000Z');
  });

  it('falls back to the newest task.created row of the assignee', () => {
    const activity = [
      row('task.created', 'a2', '2026-01-03T00:00:00.000Z'),
      row('task.created', 'a1', '2026-01-02T00:00:00.000Z'),
      row('task.status_changed', 'a1', '2026-01-09T00:00:00.000Z'),
    ];
    expect(claimTime(task, activity)).toBe('2026-01-02T00:00:00.000Z');
  });

  it('falls back to task.createdAt (no activity, other agents only, no assignee)', () => {
    expect(claimTime(task, [])).toBe(task.createdAt);
    expect(claimTime(task, [row('task.claimed', 'a2', '2026-02-01T00:00:00.000Z')])).toBe(task.createdAt);
    expect(
      claimTime({ assignedAgentId: null, createdAt: task.createdAt }, [
        row('task.claimed', null, '2026-02-01T00:00:00.000Z'),
      ]),
    ).toBe(task.createdAt);
    expect(claimTime(task, undefined)).toBe(task.createdAt);
  });
});

describe.skipIf(!HAS_GIT)('git helpers on a temporary repository', () => {
  let r;
  let c1;
  let c2;
  let c3;
  let empty;

  beforeAll(() => {
    empty = makeRepo();
    r = makeRepo();
    r.write('a.txt', 'one\n');
    r.write('dir with space/zażółć.txt', 'x\n');
    c1 = r.commit('2026-01-01T10:00:00Z', 'first: init');
    r.write('a.txt', 'one\ntwo\n');
    c2 = r.commit('2026-01-02T10:00:00Z', 'second: edit a');
    r.write('b.txt', 'b1\n');
    c3 = r.commit('2026-01-03T10:00:00Z', 'third: add b ł');
    r.write('b.txt', 'b1\nb2\n'); // uncommitted
    r.write('new ł.txt', 'u\n'); // untracked
  });

  afterAll(() => {
    rmSync(r.base, { recursive: true, force: true });
    rmSync(empty.base, { recursive: true, force: true });
  });

  it('git(): returns stdout, throws GitError with the first stderr line', () => {
    expect(git(['rev-parse', 'HEAD'], { cwd: r.repo }).trim()).toBe(c3);
    expect(() => git(['rev-parse', '--verify', 'nope^{commit}'], { cwd: r.repo })).toThrow(GitError);
    expect(() => git(['rev-parse', '--verify', 'nope^{commit}'], { cwd: r.repo })).not.toThrow(/\n/);
    expect(() => git(['status'], { cwd: join(r.base, 'does-not-exist') })).toThrow(GitError);
  });

  it('repoRoot(): the top level (also from a subfolder), null outside a repository', () => {
    const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
    expect(norm(repoRoot(r.repo))).toBe(norm(r.repo));
    expect(norm(repoRoot(join(r.repo, 'dir with space')))).toBe(norm(r.repo));
    expect(repoRoot(join(r.base, 'does-not-exist'))).toBeNull();
  });

  describe('resolveBase', () => {
    it('1. --base ref wins (source arg); a bad ref is a UsageError', () => {
      const out = resolveBase({ cwd: r.repo, argBase: 'HEAD~1', since: '2026-01-01T00:00:00Z', linkedCommits: [c3] });
      expect(out).toEqual({ ref: 'HEAD~1', sha: c2, source: 'arg' });
      expect(() => resolveBase({ cwd: r.repo, argBase: 'no-such-ref' })).toThrow(UsageError);
      expect(() => resolveBase({ cwd: r.repo, argBase: '--output=x' })).toThrow(UsageError);
    });

    it('2. since: the last commit at or before the claim time (source claim)', () => {
      const out = resolveBase({ cwd: r.repo, since: '2026-01-02T12:00:00.000Z', linkedCommits: [c3] });
      expect(out.sha).toBe(c2);
      expect(out.source).toBe('claim');
      expect(resolveBase({ cwd: r.repo, since: '2026-01-03T10:00:00.000Z' }).sha).toBe(c3);
    });

    it('3. linked: the parent of the first linked commit that exists locally (source linked)', () => {
      const missing = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      // `since` predates every commit, so rev-list yields nothing and the linked commits decide.
      const out = resolveBase({ cwd: r.repo, since: '2025-12-01T00:00:00.000Z', linkedCommits: [missing, c3, c2] });
      expect(out).toMatchObject({ sha: c2, source: 'linked' });
      expect(resolveBase({ cwd: r.repo, linkedCommits: [c2] })).toMatchObject({ sha: c1, source: 'linked' });
    });

    // Read-only tests on fixtures built once (git processes are slow on Windows under a parallel `pnpm test`).
    describe('2b. a resumed task: the base reaches back to the parent of the oldest linked commit (earlier sessions)', () => {
      const since = '2026-02-04T00:00:00.000Z'; // session 2 claims the task
      let s;
      let s0;
      let s1;
      let s2;
      let s3;
      let side;

      beforeAll(() => {
        s = makeRepo();
        s.write('a.txt', '0\n');
        s0 = s.commit('2026-02-01T10:00:00Z', 'before the task');
        s.write('a.txt', '1\n');
        s1 = s.commit('2026-02-02T10:00:00Z', 'session 1: first');
        s.write('b.txt', '2\n');
        s2 = s.commit('2026-02-03T10:00:00Z', 'session 1: second');
        s.write('c.txt', '3\n');
        s3 = s.commit('2026-02-05T10:00:00Z', 'session 2');
        // a commit that is not in HEAD's history (another branch, or a sha rebased away)
        s.run('checkout', '-q', '-b', 'side', s0);
        s.write('side.txt', 'x\n');
        side = s.commit('2026-02-01T12:00:00Z', 'side branch');
        s.run('checkout', '-q', '-');
      });

      afterAll(() => rmSync(s.base, { recursive: true, force: true }));

      it('earlier linked work moves the base back, whatever the link order (source linked)', () => {
        expect(resolveBase({ cwd: s.repo, since, linkedCommits: [s3, s1] })).toEqual({
          ref: s0,
          sha: s0,
          source: 'linked',
        });
        expect(resolveBase({ cwd: s.repo, since, linkedCommits: [s2, s1, s3], head: true })).toEqual({
          ref: s0,
          sha: s0,
          source: 'linked',
        });
      });

      it('abbreviated linked shas count, unknown ones are skipped', () => {
        expect(
          resolveBase({
            cwd: s.repo,
            since,
            linkedCommits: ['deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', s1.slice(0, 12)],
            head: true,
          }).sha,
        ).toBe(s0);
      });

      it('no earlier work: the claim base stays (source claim)', () => {
        expect(resolveBase({ cwd: s.repo, since, head: true })).toEqual({ ref: s2, sha: s2, source: 'claim' });
        expect(resolveBase({ cwd: s.repo, since, linkedCommits: [s3], head: true })).toEqual({
          ref: s2,
          sha: s2,
          source: 'claim',
        });
      });

      it('--base always wins', () => {
        expect(resolveBase({ cwd: s.repo, argBase: s2, since, linkedCommits: [s1] })).toEqual({
          ref: s2,
          sha: s2,
          source: 'arg',
        });
      });

      it("a linked commit outside HEAD's history is ignored", () => {
        expect(resolveBase({ cwd: s.repo, since, linkedCommits: [side, s3], head: true })).toEqual({
          ref: s2,
          sha: s2,
          source: 'claim',
        });
        expect(resolveBase({ cwd: s.repo, since, linkedCommits: [side, s3, s1], head: true })).toEqual({
          ref: s0,
          sha: s0,
          source: 'linked',
        });
      });
    });

    describe('2c. since follows the first-parent history', () => {
      const since = '2026-03-03T00:00:00.000Z'; // the claim
      let f;
      let f0;
      let f1;

      beforeAll(() => {
        f = makeRepo();
        f.write('a.txt', '0\n');
        f0 = f.commit('2026-03-01T10:00:00Z', 'feature start');
        f.run('checkout', '-q', '-b', 'upstream');
        f.write('m.txt', 'm\n');
        f.commit('2026-03-02T10:00:00Z', 'main commit, dated before the claim');
        f.run('checkout', '-q', '-');
        f.write('f.txt', 'f\n');
        f1 = f.commit('2026-03-04T10:00:00Z', 'feature work');
        execFileSync(
          'git',
          [
            '-C',
            f.repo,
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.com',
            'merge',
            '-q',
            '--no-ff',
            '-m',
            'merge upstream',
            'upstream',
          ],
          {
            env: {
              ...process.env,
              GIT_AUTHOR_DATE: '2026-03-05T10:00:00Z',
              GIT_COMMITTER_DATE: '2026-03-05T10:00:00Z',
            },
            stdio: 'ignore',
          },
        );
      });

      afterAll(() => rmSync(f.base, { recursive: true, force: true }));

      it('a commit merged in after the claim is not the base', () => {
        expect(resolveBase({ cwd: f.repo, since, head: true })).toEqual({ ref: f0, sha: f0, source: 'claim' });
        expect(resolveBase({ cwd: f.repo, since, linkedCommits: [f1], head: true })).toEqual({
          ref: f0,
          sha: f0,
          source: 'claim',
        });
      });
    });

    it('4. root when nothing else resolves (a linked root commit too)', () => {
      const root = { ref: 'root', sha: EMPTY_TREE, source: 'root' };
      expect(resolveBase({ cwd: r.repo })).toEqual(root);
      expect(
        resolveBase({
          cwd: r.repo,
          since: '2025-12-01T00:00:00.000Z',
          linkedCommits: ['deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'not a sha'],
        }),
      ).toEqual(root);
      expect(resolveBase({ cwd: r.repo, linkedCommits: [c1] })).toEqual(root);
    });
  });

  it('diffFiles(): base vs working tree, plus untracked files; paths with spaces and non-ASCII', () => {
    const d = diffFiles(r.repo, c1);
    expect(d.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(d.untracked).toEqual(['new ł.txt']);
    expect(d.insertions).toBe(3);
    expect(d.deletions).toBe(0);
    const head = diffFiles(r.repo, c3);
    expect(head.files).toEqual([{ path: 'b.txt', insertions: 1, deletions: 0, binary: false }]);
    expect(head.insertions).toBe(1);
  });

  it('diffFiles(): against the empty tree every tracked file is new; from a subfolder paths stay repo-relative', () => {
    const d = diffFiles(join(r.repo, 'dir with space'), EMPTY_TREE);
    expect(d.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt', 'dir with space/zażółć.txt']);
    expect(d.untracked).toEqual(['new ł.txt']);
  });

  it('uncommittedFiles(): modified plus untracked, sorted, repo-relative', () => {
    expect(uncommittedFiles(r.repo)).toEqual(['b.txt', 'new ł.txt']);
    expect(uncommittedFiles(join(r.repo, 'dir with space'))).toEqual(['b.txt', 'new ł.txt']);
  });

  it('commitsSince(): newest first, honours max, EMPTY_TREE means the whole history', () => {
    expect(commitsSince(r.repo, c1)).toEqual([
      { sha: c3, subject: 'third: add b ł' },
      { sha: c2, subject: 'second: edit a' },
    ]);
    expect(commitsSince(r.repo, c3)).toEqual([]);
    expect(commitsSince(r.repo, EMPTY_TREE)).toHaveLength(3);
    expect(commitsSince(r.repo, EMPTY_TREE, 1)).toEqual([{ sha: c3, subject: 'third: add b ł' }]);
  });

  it('log.showSignature=true and color.ui=always in the repo config cannot corrupt parsing', () => {
    const cfg = makeRepo();
    try {
      cfg.run('config', 'log.showSignature', 'true');
      cfg.run('config', 'color.ui', 'always');
      cfg.run('config', 'diff.external', 'false');
      cfg.write('a.txt', 'one\n');
      const a = cfg.commit('2026-01-01T10:00:00Z', 'first');
      cfg.write('a.txt', 'one\ntwo\n');
      const b = cfg.commit('2026-01-02T10:00:00Z', 'second ł');
      expect(commitsSince(cfg.repo, a)).toEqual([{ sha: b, subject: 'second ł' }]);
      cfg.write('a.txt', 'one\ntwo\nthree\n');
      expect(diffFiles(cfg.repo, a).files).toEqual([{ path: 'a.txt', insertions: 2, deletions: 0, binary: false }]);
      expect(uncommittedFiles(cfg.repo)).toEqual(['a.txt']);
    } finally {
      rmSync(cfg.base, { recursive: true, force: true });
    }
  });

  it('helpers accept an already resolved top level / HEAD state and give the same results', () => {
    const top = repoRoot(join(r.repo, 'dir with space'));
    const sub = join(r.repo, 'dir with space');
    const d = diffFiles(sub, c1, { top });
    expect(d).toEqual(diffFiles(r.repo, c1));
    expect(commitsSince(sub, c1, 50, { top, head: true })).toEqual(commitsSince(r.repo, c1));
    expect(uncommittedFiles(sub, { top, head: true, untracked: d.untracked })).toEqual(['b.txt', 'new ł.txt']);
    expect(commitsSince(sub, c1, 50, { top, head: false })).toEqual([]);
    expect(resolveBase({ cwd: top, since: '2026-01-02T12:00:00.000Z', head: true }).sha).toBe(c2);
    expect(resolveBase({ cwd: top, since: '2026-01-02T12:00:00.000Z', head: false }).source).toBe('root');
  });

  it('ignores a non-boolean head hint and rejects a base that is not a sha', () => {
    expect(commitsSince(r.repo, c1, 50, { head: 'garbage' })).toEqual(commitsSince(r.repo, c1));
    expect(() => commitsSince(r.repo, '--output=x')).toThrow(GitError);
    expect(() => diffFiles(r.repo, '--output=x')).toThrow(GitError);
    expect(() => diffFiles(r.repo, 'HEAD; rm')).toThrow('invalid base sha');
  });

  it('a repository without commits: no commits, no crash', () => {
    empty.write('x.txt', 'x\n');
    expect(commitsSince(empty.repo, EMPTY_TREE)).toEqual([]);
    expect(resolveBase({ cwd: empty.repo, since: '2026-01-01T00:00:00Z' }).source).toBe('root');
    expect(uncommittedFiles(empty.repo)).toEqual(['x.txt']);
  });
});
