// Unit tests for plugin/scripts/lib/cli.mjs and git.mjs (pure parts, plus a temporary git repository).
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UsageError, parseArgs } from '../scripts/lib/cli.mjs';
import {
  EMPTY_TREE,
  GitError,
  claimTime,
  commitsSince,
  diffFiles,
  git,
  parseNumstatZ,
  repoRoot,
  resolveBase,
  uncommittedFiles,
} from '../scripts/lib/git.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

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
    expect(parseArgs(['--base', '-', '--awm-url=http://h:1/?a=b'], spec)).toEqual({ _: [], base: '-', 'awm-url': 'http://h:1/?a=b' });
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
    expect(claimTime({ assignedAgentId: null, createdAt: task.createdAt }, [row('task.claimed', null, '2026-02-01T00:00:00.000Z')])).toBe(task.createdAt);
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

    it('4. root when nothing else resolves (a linked root commit too)', () => {
      const root = { ref: 'root', sha: EMPTY_TREE, source: 'root' };
      expect(resolveBase({ cwd: r.repo })).toEqual(root);
      expect(resolveBase({ cwd: r.repo, since: '2025-12-01T00:00:00.000Z', linkedCommits: ['deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'not a sha'] })).toEqual(root);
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

  it('a repository without commits: no commits, no crash', () => {
    empty.write('x.txt', 'x\n');
    expect(commitsSince(empty.repo, EMPTY_TREE)).toEqual([]);
    expect(resolveBase({ cwd: empty.repo, since: '2026-01-01T00:00:00Z' }).source).toBe('root');
    expect(uncommittedFiles(empty.repo)).toEqual(['x.txt']);
  });
});
