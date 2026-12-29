// The Rust client's plumbing of the skill commands (gates.rs, git.rs) answers like gates.mjs and scripts/lib/git.mjs.
// Rust answers are compared with Node's on the same repository; skipped without AWM_CLIENT_PROBE.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as gates from '../hooks/scripts/gates.mjs';
import * as git from '../scripts/lib/git.mjs';
import { PROBE, viaRust } from './helpers/client-probe.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

async function same(name, fn, ...args) {
  let node;
  try {
    // Copies: values that come from two JSON answers are never the same object.
    node = { value: await fn(...args.map((a) => structuredClone(a))) };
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
      '😀.md',
      'docs/a\nb.md',
      'aceg.x',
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
      'x[+--]1.ts',
      'x[!+--]1.ts',
      'x[--/]1.ts',
      'x[a~~&&]1.ts',
      'x[a-]1.ts',
      '[!!a]*',
      '[]a]*',
      '[[]*',
      '[\\a]*',
      '?.md',
      '??.md',
      '[😀].md',
      '[!😀]?.md',
      '[a-😀].md',
      '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}*',
      'a{,b}.md',
      '{,docs/}*.md',
      '',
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
    for (const model of [1, ['opus'], {}, '', false])
      await same('reviewGateState', gates.reviewGateState, { model }, { ...ok, model }, 0, 'abc', false);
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

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
// Settings as they should not be: none of them may turn an answer of Node into an error or another answer.
const JUNK = [undefined, null, 0, -1, 1.5, '3', 'x', '', ' ', true, false, [], {}, [null], ['x'], [1, '', ' *.md ']];

describe.skipIf(!PROBE)('gate rules', () => {
  const file = (path, added = 1, deleted = 0, binary = false) => ({ path, added, deleted, binary });
  const stats = (gate, files) => same('staticGateResults', gates.staticGateResults, gate, files);
  const files = [
    file('src/a.ts', 9, 3),
    file('README.md', 2),
    file('pnpm-lock.yaml', 5000),
    file('img.bin', 0, 0, true),
    file('deploy/ż 1', 1),
  ];
  const withTests = [...files, file('src/a.test.ts', 4)];

  it('staticGateResults: limits, globs and patterns', async () => {
    const ignorePaths = ['**/pnpm-lock.yaml'];
    const testPathPatterns = ['**/*.test.*', '**/test/**', 'a', 'b', 'c', 'd'];
    const configs = [
      {},
      { maxLines: 15, ignorePaths },
      { maxLines: 14, ignorePaths },
      { maxFiles: 4, ignorePaths },
      { maxFiles: 3, ignorePaths },
      { maxLines: 3.9, maxFiles: 1.2 },
      { maxLines: 0.5, maxFiles: 1e21 },
      { protectedPaths: ['deploy/**'] },
      { protectedPaths: ['nope'] },
      { protectedPaths: ['**'] },
      { requireTestChange: true, testPathPatterns, ignorePaths },
      { requireTestChange: true, testPathPatterns: [] },
      { requireTestChange: 'true', testPathPatterns },
      { maxLines: 1, protectedPaths: ['src/**'], requireTestChange: true, testPathPatterns },
      { requireTestChange: true, testPathPatterns: ['**'], ignorePaths: ['[z-a]'] },
    ];
    for (const config of configs)
      for (const list of [files, withTests, [files[1]], [files[2]], []]) await stats(config, list);
    const long = 'ż'.repeat(300);
    const { value } = await stats({ protectedPaths: ['**'] }, [file(`${long}1`), file(`${long}2`)]);
    expect(value[0].detail).toHaveLength(500);
  }, 60_000);

  it('staticGateResults: a broken [class] throws on both sides, only when a file meets it', async () => {
    const broken = ['[z-a]'];
    for (const config of [
      { protectedPaths: broken },
      { protectedPaths: ['**', ...broken] },
      { maxLines: 1, ignorePaths: broken },
      { requireTestChange: true, testPathPatterns: broken },
    ]) {
      const [node, rust] = await Promise.all([
        (async () => gates.staticGateResults(config, files))().then(
          (value) => ({ value }),
          () => 'threw',
        ),
        viaRust('staticGateResults', [config, files]),
      ]);
      expect('error' in rust ? 'threw' : rust, JSON.stringify(config)).toEqual(node);
      await stats(config, []);
    }
  });

  it('malformed settings', async () => {
    for (const junk of JUNK) {
      for (const key of ['maxLines', 'maxFiles', 'ignorePaths', 'protectedPaths', 'testPathPatterns'])
        await stats({ maxLines: 5, requireTestChange: true, [key]: junk }, files);
      await stats({ requireTestChange: junk }, files);
      await stats(junk, files);
      await same('gateCommands', gates.gateCommands, junk);
      await same('gateCommands', gates.gateCommands, { buildCommand: junk, testCommand: ' t\u00a0' });
      const both = { buildCommand: 'b', testCommand: 't' };
      const results = [{ gate: 'build', status: 'fail', detail: junk }, junk, { gate: 'test', status: junk }];
      for (const check of [
        junk,
        { sha: junk, results },
        { sha: SHA, results: junk },
        { sha: SHA, results },
        { sha: SHA, results, commands: junk },
        { sha: SHA, results, commands: { build: junk, test: 't ' } },
        { sha: SHA, results, dirty: junk },
      ]) {
        await same('commandGateFindings', gates.commandGateFindings, both, check, SHA);
        await same('ranWithOtherCommand', gates.ranWithOtherCommand, check, 'build', 'b');
      }
      await same('commandGateFindings', gates.commandGateFindings, junk, null, SHA);
      const on = { enabled: true, steps: ['push'], model: 'opus' };
      const pass = { verdict: 'pass', sha: SHA, model: 'opus' };
      const opts = { sha: SHA, dirty: false, kind: 'push', ahead: 1 };
      for (const [gate, record] of [
        [junk, pass],
        [{ ...on, enabled: junk }, null],
        [{ ...on, steps: junk }, null],
        [
          { ...on, model: junk },
          { ...pass, model: junk },
        ],
        [{ ...on, model: junk }, pass],
        [on, junk],
        [on, { ...pass, model: junk }],
        [on, { ...pass, sha: junk }],
        [on, { ...pass, dirty: junk }],
        [on, { ...pass, verdict: junk }],
      ])
        await same(
          'reviewGateFindings',
          gates.reviewGateFindings,
          { review: gate },
          { gateCheck: { review: record } },
          opts,
        );
    }
  }, 120_000);

  it('commandGateFindings, gateFindingLines', async () => {
    const both = { buildCommand: ' pnpm build ', testCommand: 'pnpm test' };
    const results = [
      { gate: 'size', status: 'fail', detail: 'x' },
      { gate: 'build', status: 'pass', detail: 'exit 0 in 4 s' },
      { gate: 'test', status: 'fail', detail: 'exit 1 in 9 s' },
    ];
    const skipped = results.map((x) => ({ ...x, status: 'skip' }));
    const commands = { build: 'pnpm build', test: 'pnpm test' };
    for (const gate of [both, { testCommand: 'pnpm test' }, { buildCommand: '  ' }, {}, null])
      for (const check of [
        null,
        { sha: SHA, results },
        { sha: SHA.toUpperCase(), results: skipped },
        { sha: SHA.toUpperCase(), results, dirty: true, commands },
        { sha: OTHER, results, commands },
        { sha: SHA, results: results.slice(0, 2), commands: { build: 'make', test: null } },
      ])
        for (const sha of [SHA, SHA.toUpperCase(), 'c'.repeat(64), ''])
          await same('commandGateFindings', gates.commandGateFindings, gate, check, sha);
    await same('gateFindingLines', gates.gateFindingLines, results);
    await same('gateFindingLines', gates.gateFindingLines, []);
  }, 60_000);

  it('reviewGateFindings: every state', async () => {
    const ok = { sha: SHA, verdict: 'pass', dirty: false, model: 'opus' };
    const seen = new Set();
    for (const model of [null, 'opus', 'fable', 'gpt'])
      for (const review of [
        null,
        ok,
        { ...ok, sha: OTHER },
        { ...ok, dirty: true },
        { ...ok, verdict: 'fail', counts: { confirmed: 2 } },
        { ...ok, verdict: 'fail', counts: { confirmed: '0x3' } },
        { ...ok, verdict: 'fail', sha: undefined },
        { ...ok, model: undefined },
      ])
        for (const subtasks of [[], [{ title: 'review: x', status: 'todo' }]])
          for (const opts of [
            { sha: SHA, dirty: false, ahead: 2 },
            { sha: SHA.toUpperCase(), dirty: true, ahead: 2 },
            { sha: OTHER, dirty: true, ahead: 0 },
            { sha: null, dirty: true, ahead: 1 },
          ])
            for (const kind of ['push', 'pr-merge']) {
              const config = { review: { enabled: true, steps: ['pr-merge'], model } };
              const task = { gateCheck: { review }, subtasks };
              const { value } = await same('reviewGateFindings', gates.reviewGateFindings, config, task, {
                ...opts,
                kind,
              });
              seen.add(value[0]?.slice(0, 20));
            }
    expect(seen.size).toBe(7);
  }, 60_000);
});

describe.skipIf(!PROBE || process.platform === 'win32')('runCommandGate', () => {
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'awm-gate-run-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const node = (code) => `node -e ${JSON.stringify(code)}`;
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The seconds of `in 3 s` depend on the machine's load.
  const steady = (r) => ({ ...r, detail: r.detail.replace(/ in \d+ s$/, ' in N s') });
  const both = async (command, opts = {}, gate = 'build') => {
    const args = [gate, command, { cwd: dir, timeoutSec: 30, ...opts }];
    const [want, got] = await Promise.all([gates.runCommandGate(...args), viaRust('runCommandGate', args)]);
    expect(steady(got.value), command).toEqual(steady(want));
    return got.value;
  };

  it('exit codes, output, environment, signals and a command that cannot start', async () => {
    expect((await both('echo hi; pwd; echo CI=$CI')).status).toBe('pass');
    expect((await both('echo a >&2; exit 3')).detail).toMatch(/^exit 3 in /);
    // One pipe for stdout and stderr: the order of the writes. Node reads two and can mix it up.
    const mixed = await viaRust('runCommandGate', ['build', 'echo a; echo b >&2; echo c', { cwd: dir }]);
    expect(mixed.value.output).toBe('a\nb\nc');
    // On purpose not as in Node, which passes a command that a signal without a name has killed.
    if (process.platform === 'linux') {
      const killed = await viaRust('runCommandGate', ['build', 'kill -35 $$', { cwd: dir }]);
      expect(killed.value).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^killed by a signal in /) });
    }
    await both('exit 0', {}, 'test');
    await both('nonexistent-command-awm');
    await both('cat; echo "a  b" | wc -c');
    for (const signal of ['KILL', 'SEGV', 'ABRT', 'USR1', 'PIPE']) await both(`kill -${signal} $$`);
    await both('');
    await both('echo hi', { cwd: '/nonexistent/awm-gates-dir' });
    await both('echo hi', { cwd: '/etc/passwd' });
    for (const timeoutSec of [0, -1, '5', null]) await both('echo hi', { timeoutSec });
    await both('sleep 5', { timeoutSec: 3_000_000 });
  }, 60_000);

  it('the end of a long output, cut and split characters, ANSI', async () => {
    const lines = await both(node('for (let i = 1; i <= 100; i++) console.log("line " + i); console.error("boom")'));
    expect(lines.output.split('\n')).toHaveLength(60);
    expect((await both(node('console.log("ż".repeat(300000) + "end")'))).output).toHaveLength(4000);
    await both(node('console.log("first"); for (let i = 0; i < 30000; i++) console.log("0123456789 " + i)'));
    await both("printf '\\305'; sleep 0.3; printf '\\274 \\377 \\360\\237'");
    await both("printf '\\033[1;31mred\\033[0m\\r\\n\\033]8;;x\\007l\\rk \\n\\n\\n'");
    for (const text of ['', ' \n\n', 'x'.repeat(5000), `${'l\n'.repeat(80)}\u00a0\n`, '\x1b[2Ka\r\r\nb'])
      await same('outputTail', gates.outputTail, text);
  }, 60_000);

  it('the test gate starts with the parsed summary, also after a failure and a timeout', async () => {
    const summary =
      'echo " Test Files  2 passed (2)"; echo "      Tests  1 failed | 40 passed (41)"; echo "   Duration  1.50s"';
    expect((await both(summary, {}, 'test')).detail).toMatch(/^tests: 40 passed, 1 failed .*; exit 0 in /);
    expect((await both(summary)).detail).toMatch(/^exit 0 in /);
    await both(`${summary}; exit 1`, {}, 'test');
    expect((await both(`${summary}; sleep 9`, { timeoutSec: 1 }, 'test')).detail).toMatch(/; timed out after 1 s$/);
  }, 30_000);

  it('only the last 256 KiB count', async () => {
    // Blank lines beyond the buffer push the text out of it.
    expect((await both(node('process.stdout.write("gone" + "\\n".repeat(270000))'))).output).toBe('');
    expect((await both(node('process.stdout.write("kept" + "\\n".repeat(262000))'))).output).toBe('kept');
  }, 60_000);

  it('a timeout ends the grandchild too', async () => {
    const pidFile = join(dir, 'pid');
    const r = (
      await viaRust('runCommandGate', [
        'build',
        `sleep 60 & echo $! > ${pidFile}; echo on; wait`,
        { cwd: dir, timeoutSec: 1 },
      ])
    ).value;
    expect(r).toEqual({ gate: 'build', status: 'fail', detail: 'timed out after 1 s', output: 'on' });
    expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    // The shell is gone, but the output is still open.
    await both('sleep 60 & echo left', { timeoutSec: 1.5 });
  }, 30_000);

  it('SIGTERM ignored: SIGKILL after 2 s', async () => {
    const started = Date.now();
    const r = await both(`trap '' TERM; echo on; while :; do sleep 1; done`, { timeoutSec: 1 });
    expect(r.detail).toBe('timed out after 1 s');
    expect(Date.now() - started).toBeGreaterThan(2900);
    expect(Date.now() - started).toBeLessThan(4900);
  }, 30_000);

  it('a grandchild outside the group holds the output: an answer after 4 s', async () => {
    const started = Date.now();
    const code = `const c = require('child_process').spawn('sleep', ['12'], { detached: true, stdio: 'inherit' }); c.unref()`;
    const r = await both(`${node(code)}; echo done`, { timeoutSec: 1 });
    expect(r).toMatchObject({ detail: 'timed out after 1 s', output: 'done' });
    expect(Date.now() - started).toBeGreaterThan(4900);
    expect(Date.now() - started).toBeLessThan(9000);
  }, 30_000);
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

  it('resolveGateBase, diffStats, aheadCount: branches, detached, shallow, odd names and refs', async () => {
    const g = makeRepo();
    try {
      g.run('checkout', '-q', '-b', 'trunk');
      g.write('a.txt', 'a\n');
      g.write('old.txt', 'x\ny\n');
      const first = g.commit('2026-01-01T10:00:00Z', 'init');
      g.run('checkout', '-q', '-b', 'feat/x');
      g.write('a.txt', 'b\nc\n');
      g.write('bin', '\0\x01');
      g.write('tab\tand\nline "ż" 😀.txt', '1\n2\n');
      g.write(Buffer.from('plain').toString(), '1\n');
      g.run('mv', 'old.txt', 'new.txt');
      g.commit('2026-01-02T10:00:00Z', 'change');
      const check = async (cwd, seen = []) => {
        for (const base of [
          null,
          undefined,
          5,
          ['trunk'],
          '',
          ' trunk ',
          'main',
          'x/y',
          '--output=x',
          'a b',
          'v1',
          first,
        ])
          seen.push((await same('resolveGateBase', gates.resolveGateBase, cwd, base)).value?.ref);
        for (const base of ['trunk', ' trunk ', first, 'HEAD', 'nope', '-x', '', 'origin/main']) {
          await same('diffStats', gates.diffStats, cwd, base);
          await same('aheadCount', gates.aheadCount, cwd, base);
        }
        return new Set(seen);
      };
      await check(g.repo);
      expect((await same('diffStats', gates.diffStats, g.repo, 'trunk')).value).toHaveLength(6);
      g.run('tag', 'v1');
      g.run('update-ref', 'refs/remotes/origin/main', first);
      expect(await check(g.repo)).toContain('origin/main');
      g.run('update-ref', 'refs/remotes/origin/trunk', first);
      g.run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
      expect(await check(g.repo)).toContain('origin/trunk');
      g.run('checkout', '-q', '--detach');
      await check(g.repo);
      g.run('checkout', '-q', '--orphan', 'alone');
      g.commit('2026-01-03T10:00:00Z', 'no merge base');
      await check(g.repo);
      expect(await same('diffStats', gates.diffStats, g.repo, 'trunk')).toHaveProperty('error');
      g.run('clone', '-q', '--depth', '1', '--no-single-branch', `file://${g.repo}`, join(g.base, 'shallow'));
      await check(join(g.base, 'shallow'));
      await check(g.base);
      await check(empty.repo);
      await check(join(g.base, 'nope'));
    } finally {
      rmSync(g.base, { recursive: true, force: true });
    }
  }, 120_000);

  it('a time limit per call', async () => {
    const t = { timeoutMs: 50 };
    const bin = mkdtempSync(join(tmpdir(), 'awm-slow-git-'));
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    const slow = { env: { PATH: `${bin}:${process.env.PATH}` } };
    for (const [name, args] of [
      ['headSha', [r.repo, t]],
      ['isDirty', [r.repo, t]],
      ['diffStats', [r.repo, shas[0], t]],
      ['aheadCount', [r.repo, shas[0], t]],
    ])
      expect((await viaRust(name, args, slow)).error, name).toMatch(/^git \S+ timed out$/);
    expect(await viaRust('resolveGateBase', [r.repo, shas[0], t], slow)).toEqual({ value: null });
    rmSync(bin, { recursive: true });
  });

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
