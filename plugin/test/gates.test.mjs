// Unit tests for plugin/hooks/scripts/gates.mjs: globs, static gates, freshness, the command runner and the git
// helpers (on a temporary repository).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  aheadCount,
  commandGateFindings,
  diffStats,
  FULL_SHA_RE,
  GATES,
  GitError,
  gateCommands,
  gateFindingLines,
  globToRegExp,
  headSha,
  isDirty,
  matchesAny,
  openReviewSubtasks,
  ranWithOtherCommand,
  resolveGateBase,
  reviewGateFindings,
  reviewState,
  runCommandGate,
  staticGateResults,
} from '../hooks/scripts/gates.mjs';
import { initHookTimeoutLine, lowInitHookTimeouts } from '../hooks/scripts/lib.mjs';
import { HAS_GIT, makeRepo } from './helpers/git-repo.mjs';

// The defaults of @awm/shared DEFAULT_PROJECT_GATES (gates off).
const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'warn',
  steps: ['push', 'pr-create', 'pr-merge'],
  baseBranch: null,
  maxLines: null,
  maxFiles: null,
  ignorePaths: ['**/pnpm-lock.yaml', '**/package-lock.json', '**/yarn.lock'],
  protectedPaths: [],
  requireTestChange: false,
  testPathPatterns: ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**'],
  buildCommand: null,
  testCommand: null,
  commandTimeoutSec: 600,
});
const gates = (patch) => ({ ...DEFAULTS, enabled: true, ...patch });
const file = (path, added = 1, deleted = 0, binary = false) => ({ path, added, deleted, binary });
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

describe('globToRegExp / matchesAny', () => {
  const cases = [
    ['**/*.test.*', 'src/a.test.ts', true],
    ['**/*.test.*', 'a.test.mjs', true],
    ['**/*.test.*', 'src/deep/x/a.test.tsx', true],
    ['**/*.test.*', 'src/atest.ts', false],
    ['deploy/**', 'deploy/Caddyfile', true],
    ['deploy/**', 'deploy/a/b/c.yml', true],
    ['deploy/**', 'deployment/x', false],
    ['deploy/**', 'src/deploy/x', false],
    ['deploy/', 'deploy/x/y', true],
    ['/deploy/**', 'deploy/x', true],
    ['*.md', 'README.md', true],
    ['*.md', 'docs/sub/CONTRACT.md', true],
    ['*.md', 'a.mdx', false],
    ['*.md', 'md', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['*.{md,txt}', 'notes/a.txt', true],
    ['*.{md,txt}', 'notes/a.js', false],
    ['{docs,plugin}/**', 'plugin/x.mjs', true],
    ['{docs,plugin}/**', 'packages/x', false],
    ['{a/**,*.lock}', 'x/y.lock', true],
    ['{a}', '{a}', true],
    ['file?.js', 'file1.js', true],
    ['file?.js', 'file10.js', false],
    ['file?.js', 'dir/file/.js', false],
    ['[ab].js', 'a.js', true],
    ['[ab].js', 'c.js', false],
    ['[!ab].js', 'c.js', true],
    ['[!ab].js', 'a.js', false],
    ['a/**/b.js', 'a/b.js', true],
    ['a/**/b.js', 'a/x/y/b.js', true],
    ['a/**/b.js', 'ab/b.js', false],
    ['**', 'any/thing', true],
    ['packages/*/src/**', 'packages/web/src/x.tsx', true],
    ['packages/*/src/**', 'packages/web/test/x.tsx', false],
    ['a.b', 'axb', false],
    ['a+(b)', 'a+(b)', true],
    ['file with space.txt', 'dir/file with space.txt', true],
    ['\\*.md', '*.md', true],
    ['\\*.md', 'a.md', false],
  ];
  it.each(cases)('%s vs %s → %s', (glob, path, expected) => {
    expect(globToRegExp(glob).test(path)).toBe(expected);
    expect(matchesAny(path, [glob])).toBe(expected);
  });

  it('normalizes paths and skips bad globs', () => {
    expect(matchesAny('./deploy/x', ['deploy/**'])).toBe(true);
    expect(matchesAny('deploy\\x', ['deploy/**'])).toBe(true);
    expect(matchesAny('a.md', [])).toBe(false);
    expect(matchesAny('a.md', null)).toBe(false);
    expect(matchesAny('a.md', ['', '  ', 5, '*.md'])).toBe(true);
  });

  it('an unclosed [ or { is literal', () => {
    expect(matchesAny('a[b', ['a[b'])).toBe(true);
    expect(matchesAny('a{b', ['a{b'])).toBe(true);
  });
});

describe('staticGateResults', () => {
  it('the defaults (gates off) give no result', () => {
    expect(staticGateResults(DEFAULTS, [file('src/a.ts', 5000), file('deploy/x')])).toEqual([]);
    expect(staticGateResults({ ...DEFAULTS, enabled: true }, [file('src/a.ts', 5000)])).toEqual([]);
  });

  it('tolerates missing config and stats', () => {
    expect(staticGateResults(null, [file('a')])).toEqual([]);
    expect(staticGateResults({}, null)).toEqual([]);
    expect(staticGateResults(gates({ maxLines: 10 }), undefined)).toEqual([
      { gate: 'size', status: 'pass', detail: '0 lines, 0 files' },
    ]);
  });

  describe('size', () => {
    it('passes within the limits', () => {
      expect(
        staticGateResults(gates({ maxLines: 600, maxFiles: 20 }), [file('a.ts', 100, 20), file('b.ts', 0, 0, true)]),
      ).toEqual([{ gate: 'size', status: 'pass', detail: '120 lines, 2 files' }]);
    });
    it('the limit itself passes, one over fails', () => {
      expect(staticGateResults(gates({ maxLines: 10 }), [file('a', 10)])[0].status).toBe('pass');
      expect(staticGateResults(gates({ maxLines: 10 }), [file('a', 11)])[0].status).toBe('fail');
    });
    it('fails on lines, files or both', () => {
      const many = Array.from({ length: 14 }, (_, i) => file(`f${i}.ts`, 58));
      expect(staticGateResults(gates({ maxLines: 600 }), many)).toEqual([
        { gate: 'size', status: 'fail', detail: '812 changed lines > 600 max (14 files)' },
      ]);
      expect(staticGateResults(gates({ maxFiles: 10 }), many)).toEqual([
        { gate: 'size', status: 'fail', detail: '14 files > 10 max' },
      ]);
      expect(staticGateResults(gates({ maxLines: 600, maxFiles: 10 }), many)[0].detail).toBe(
        '812 changed lines > 600 max; 14 files > 10 max',
      );
    });
    it('leaves ignorePaths out of the count', () => {
      const stats = [file('pnpm-lock.yaml', 5000), file('packages/x/package-lock.json', 900), file('a.ts', 3)];
      expect(staticGateResults(gates({ maxLines: 10, maxFiles: 1 }), stats)).toEqual([
        { gate: 'size', status: 'pass', detail: '3 lines, 1 files' },
      ]);
    });
    it('a limit that is not a positive number is off', () => {
      expect(staticGateResults(gates({ maxLines: 0, maxFiles: 'x' }), [file('a', 99)])).toEqual([]);
    });
  });

  describe('protectedPaths', () => {
    it('passes when nothing protected changed', () => {
      expect(staticGateResults(gates({ protectedPaths: ['deploy/**'] }), [file('src/a.ts')])).toEqual([
        { gate: 'protectedPaths', status: 'pass', detail: 'no protected path touched' },
      ]);
    });
    it('lists at most 5 hits', () => {
      const stats = Array.from({ length: 7 }, (_, i) => file(`deploy/f${i}`)).concat(file('src/x.ts'));
      expect(staticGateResults(gates({ protectedPaths: ['deploy/**', 'Dockerfile'] }), stats)).toEqual([
        {
          gate: 'protectedPaths',
          status: 'fail',
          detail: 'touches protected paths: deploy/f0, deploy/f1, deploy/f2, deploy/f3, deploy/f4 (+2)',
        },
      ]);
    });
    it('ignorePaths do not exempt a protected file', () => {
      expect(staticGateResults(gates({ protectedPaths: ['pnpm-lock.yaml'] }), [file('pnpm-lock.yaml')])[0].status).toBe(
        'fail',
      );
    });
  });

  describe('testChange', () => {
    const on = gates({ requireTestChange: true });
    it('fails when a source file changed without a test', () => {
      expect(staticGateResults(on, [file('src/a.ts'), file('README.md')])).toEqual([
        {
          gate: 'testChange',
          status: 'fail',
          detail: 'no test file changed (patterns: **/*.test.*, **/*.spec.*, **/test/**, **/tests/**, **/__tests__/**)',
        },
      ]);
    });
    it('passes with a test file', () => {
      expect(staticGateResults(on, [file('src/a.ts'), file('src/a.test.ts')])).toEqual([
        { gate: 'testChange', status: 'pass', detail: '1 test file changed' },
      ]);
      expect(
        staticGateResults(on, [file('src/a.ts'), file('plugin/test/x.mjs'), file('b/__tests__/y.js')])[0].detail,
      ).toBe('2 test files changed');
    });
    it('a diff of docs and ignored files only passes', () => {
      expect(staticGateResults(on, [file('README.md'), file('docs/CONTRACT.md'), file('pnpm-lock.yaml')])).toEqual([
        { gate: 'testChange', status: 'pass', detail: 'no source file changed' },
      ]);
    });
    it('with no patterns every source change fails', () => {
      expect(
        staticGateResults(gates({ requireTestChange: true, testPathPatterns: [] }), [file('a.ts')])[0].detail,
      ).toBe('no test file changed (patterns: none)');
    });
  });

  it('evaluates the gates in registry order', () => {
    const r = staticGateResults(gates({ maxLines: 1, protectedPaths: ['a.ts'], requireTestChange: true }), [
      file('a.ts', 5),
    ]);
    expect(r.map((x) => x.gate)).toEqual(['size', 'protectedPaths', 'testChange']);
    expect(gateFindingLines(r)).toEqual([
      'gate size: 5 changed lines > 1 max (1 files)',
      'gate protectedPaths: touches protected paths: a.ts',
      'gate testChange: no test file changed (patterns: **/*.test.*, **/*.spec.*, **/test/**, **/tests/**, **/__tests__/**)',
    ]);
  });

  it('caps the detail at 500 characters', () => {
    const long = 'x'.repeat(300);
    const r = staticGateResults(gates({ protectedPaths: ['**'] }), [file(`${long}1`), file(`${long}2`)]);
    expect(r[0].detail.length).toBe(500);
  });
});

describe('GATES', () => {
  it('lists the static then the command gates', () => {
    expect(GATES.map((g) => [g.name, g.kind])).toEqual([
      ['size', 'static'],
      ['protectedPaths', 'static'],
      ['testChange', 'static'],
      ['build', 'command'],
      ['test', 'command'],
      ['review', 'record'],
    ]);
    expect(GATES.find((g) => g.name === 'build').command(gates({ buildCommand: ' pnpm build ' }))).toBe('pnpm build');
    expect(GATES.find((g) => g.name === 'test').command(gates({ testCommand: '' }))).toBe(null);
  });
});

const B = 'b'.repeat(40);
const record = (over = {}) => ({
  reviewedAt: '2026-01-01T00:00:00.000Z',
  sha: SHA,
  dirty: false,
  verdict: 'pass',
  focus: 'security',
  model: 'opus',
  level: 'high',
  counts: { confirmed: 1, uncertain: 2, rejected: 3, filed: 1 },
  maxSeverity: 'low',
  agentId: 'a1',
  ...over,
});

describe('reviewState / openReviewSubtasks', () => {
  // The same table as reviewState in packages/server/src/services/gates.test.ts (@awm/shared): pins both copies.
  it('none, failed, dirty, stale, open-findings, ok in that order; sha null skips the tree checks', () => {
    const cases = [
      [[null, 0, SHA, false], 'none'],
      [[undefined, 3, null, true], 'none'],
      [[record({ verdict: 'fail' }), 0, SHA, false], 'failed'],
      [[record({ verdict: 'fail', dirty: true, sha: B }), 2, SHA, true], 'failed'],
      [[record({ dirty: true }), 0, SHA, false], 'dirty'],
      [[record({ dirty: true }), 0, null, false], 'dirty'],
      [[record(), 0, SHA, true], 'dirty'],
      [[record({ sha: B }), 1, SHA, true], 'dirty'],
      [[record({ sha: B }), 1, SHA, false], 'stale'],
      [[record({ sha: B }), 1, null, true], 'open-findings'],
      [[record(), 2, SHA, false], 'open-findings'],
      [[record(), 0, SHA, false], 'ok'],
      [[record({ sha: B }), 0, null, false], 'ok'],
    ];
    for (const [args, state] of cases) expect(reviewState(...args), JSON.stringify(args.slice(1))).toBe(state);
    expect(new Set(cases.map(([, s]) => s))).toEqual(
      new Set(['none', 'failed', 'dirty', 'stale', 'open-findings', 'ok']),
    );
  });

  it('openReviewSubtasks counts review: subtasks that are not done', () => {
    expect(openReviewSubtasks(undefined)).toBe(0);
    expect(openReviewSubtasks({ subtasks: [] })).toBe(0);
    expect(
      openReviewSubtasks({
        subtasks: [
          { title: 'review: a.ts:3 x', status: 'todo' },
          { title: 'review: b.ts y', status: 'blocked' },
          { title: 'review: c.ts z', status: 'done' },
          { title: 'review: d', status: 'todo', deletedAt: '2026-01-01T00:00:00.000Z' },
          { title: 'Review the plan', status: 'todo' },
          { title: 'reviewer: x', status: 'todo' },
        ],
      }),
    ).toBe(2);
  });
});

describe('reviewGateFindings', () => {
  const on = {
    review: { enabled: true, focus: 'security', model: null, maxFindingsSeverity: 'low', steps: ['pr-merge'] },
  };
  const task = (review, subtasks = []) => ({ gateCheck: review === undefined ? null : { review }, subtasks });
  const run = (t, over = {}, g = on) =>
    reviewGateFindings(g, t, { sha: SHA, dirty: false, kind: 'pr-merge', ahead: 2, ...over });

  it('is silent when the review gate is off, missing or not for the step', () => {
    expect(run(task(undefined), {}, {})).toEqual([]);
    expect(run(task(undefined), {}, null)).toEqual([]);
    expect(run(task(undefined), {}, { review: { ...on.review, enabled: false } })).toEqual([]);
    expect(run(task(undefined), { kind: 'push' })).toEqual([]);
  });

  it('no record, stale, dirty, failed and open subtasks have their messages; a fresh pass has none', () => {
    expect(run(task(undefined))).toEqual(['gate review: no review recorded for HEAD aaaaaaa (run /awm:awm-review)']);
    expect(run(task(record({ sha: B })))).toEqual([
      'gate review: reviewed bbbbbbb but HEAD is aaaaaaa (run /awm:awm-review again)',
    ]);
    expect(run(task(record({ dirty: true })))).toEqual([
      'gate review: the review ran on uncommitted changes (commit, then review)',
    ]);
    expect(run(task(record()), { dirty: true })).toEqual([
      'gate review: the review ran on uncommitted changes (commit, then review)',
    ]);
    expect(
      run(task(record({ verdict: 'fail', counts: { confirmed: 2, uncertain: 0, rejected: 0, filed: 2 } }))),
    ).toEqual(['gate review: failed at aaaaaaa: 2 confirmed findings']);
    expect(
      run(
        task(record(), [
          { title: 'review: x', status: 'todo' },
          { title: 'review: y', status: 'in_progress' },
          { title: 'review: z', status: 'done' },
        ]),
      ),
    ).toEqual(['gate review: 2 open review: subtasks']);
    expect(run(task(record(), [{ title: 'review: z', status: 'done' }]))).toEqual([]);
  });

  it('a forced gate model must match the model of the record', () => {
    const forced = { review: { ...on.review, model: 'fable' } };
    const mismatch = [
      'gate review: the gate requires model fable but the review ran on opus (run /awm:awm-review again)',
    ];
    expect(run(task(record()), {}, forced)).toEqual(mismatch);
    expect(run(task(record()), { ahead: 0 }, forced)).toEqual(mismatch);
    expect(run(task(record({ model: 'fable' })), {}, forced)).toEqual([]);
  });

  it('0 commits ahead skips the sha and worktree compare but not the verdict or open subtasks', () => {
    expect(run(task(record({ sha: B })), { ahead: 0, dirty: true })).toEqual([]);
    expect(run(task(undefined), { ahead: 0 })).toEqual([
      'gate review: no review recorded for HEAD aaaaaaa (run /awm:awm-review)',
    ]);
    expect(run(task(record({ verdict: 'fail' })), { ahead: 0 })).toHaveLength(1);
    expect(run(task(record({ sha: B }), [{ title: 'review: x', status: 'todo' }]), { ahead: 0 })).toEqual([
      'gate review: 1 open review: subtasks',
    ]);
  });
});

describe('gateFindingLines', () => {
  it('only failures', () => {
    expect(
      gateFindingLines([
        { gate: 'size', status: 'pass', detail: 'ok' },
        { gate: 'build', status: 'fail', detail: 'exit 1 in 3 s' },
        { gate: 'test', status: 'skip', detail: 'build failed' },
      ]),
    ).toEqual(['gate build: exit 1 in 3 s']);
    expect(gateFindingLines(null)).toEqual([]);
  });
});

describe('commandGateFindings', () => {
  const both = gates({ buildCommand: 'pnpm build', testCommand: 'pnpm test' });
  const check = (patch) => ({
    sha: SHA,
    dirty: false,
    results: [
      { gate: 'size', status: 'pass', detail: '1 lines, 1 files' },
      { gate: 'build', status: 'pass', detail: 'exit 0 in 4 s' },
      { gate: 'test', status: 'pass', detail: 'exit 0 in 9 s' },
    ],
    ...patch,
  });

  it('no command configured → none (also the defaults)', () => {
    expect(commandGateFindings(DEFAULTS, null, SHA)).toEqual([]);
    expect(commandGateFindings(gates({ buildCommand: '  ' }), null, SHA)).toEqual([]);
    expect(commandGateFindings(null, null, SHA)).toEqual([]);
  });
  it('no check → not run', () => {
    expect(commandGateFindings(both, null, SHA)).toEqual([
      'gate build: not run for HEAD aaaaaaa',
      'gate test: not run for HEAD aaaaaaa',
    ]);
  });
  it('a check for another sha → not run', () => {
    expect(commandGateFindings(both, check({ sha: OTHER }), SHA)).toEqual([
      'gate build: not run for HEAD aaaaaaa',
      'gate test: not run for HEAD aaaaaaa',
    ]);
  });
  it('a check without that gate → not run for it only', () => {
    const c = check({ results: [{ gate: 'build', status: 'pass', detail: 'exit 0 in 1 s' }] });
    expect(commandGateFindings(both, c, SHA)).toEqual(['gate test: not run for HEAD aaaaaaa']);
  });
  it('a dirty check → uncommitted changes', () => {
    expect(commandGateFindings(both, check({ dirty: true }), SHA)).toEqual([
      'gate build: ran on uncommitted changes',
      'gate test: ran on uncommitted changes',
    ]);
  });
  it('a failed gate → failed at', () => {
    const c = check();
    c.results[2] = { gate: 'test', status: 'fail', detail: 'exit 1 in 9 s' };
    expect(commandGateFindings(both, c, SHA)).toEqual(['gate test: failed at aaaaaaa: exit 1 in 9 s']);
  });
  it('a check recorded with another command → command changed (per gate); without commands → not judged', () => {
    const commands = { build: 'pnpm build', test: 'pnpm test' };
    expect(commandGateFindings(both, check({ commands }), SHA)).toEqual([]);
    expect(commandGateFindings(both, check({ commands: { ...commands, test: 'pnpm test:unit' } }), SHA)).toEqual([
      'gate test: command changed since the check',
    ]);
    expect(commandGateFindings(both, check({ commands: { build: null, test: null } }), SHA)).toEqual([
      'gate build: command changed since the check',
      'gate test: command changed since the check',
    ]);
    // a check for another sha is "not run" first
    expect(commandGateFindings(both, check({ sha: OTHER, commands: { build: 'x', test: 'y' } }), SHA)).toEqual([
      'gate build: not run for HEAD aaaaaaa',
      'gate test: not run for HEAD aaaaaaa',
    ]);
  });
  it('gateCommands / ranWithOtherCommand', () => {
    expect(gateCommands(gates({ buildCommand: ' pnpm build ', testCommand: '' }))).toEqual({
      build: 'pnpm build',
      test: null,
    });
    expect(gateCommands(null)).toEqual({ build: null, test: null });
    expect(ranWithOtherCommand(null, 'build', 'pnpm build')).toBe(false);
    expect(ranWithOtherCommand({ results: [] }, 'build', 'pnpm build')).toBe(false);
    expect(ranWithOtherCommand({ commands: { build: ' pnpm build', test: null } }, 'build', 'pnpm build')).toBe(false);
    expect(ranWithOtherCommand({ commands: { build: 'make', test: null } }, 'build', 'pnpm build')).toBe(true);
    expect(ranWithOtherCommand({ commands: { build: 'make', test: null } }, 'test', 'pnpm test')).toBe(true);
  });
  it('a 64-hex (SHA-256) HEAD: fresh when the check has the same id, else not run', () => {
    const sha256 = 'c'.repeat(64);
    expect(commandGateFindings(both, check({ sha: sha256 }), sha256)).toEqual([]);
    expect(commandGateFindings(both, check({ sha: 'c'.repeat(40) }), sha256)).toEqual([
      'gate build: not run for HEAD ccccccc',
      'gate test: not run for HEAD ccccccc',
    ]);
  });
  it('fresh and green → none; a skip is no finding; only configured gates count', () => {
    expect(commandGateFindings(both, check(), SHA)).toEqual([]);
    expect(commandGateFindings(both, check({ sha: SHA.toUpperCase() }), SHA)).toEqual([]);
    const skipped = check({
      results: [
        { gate: 'build', status: 'skip', detail: 'disabled' },
        { gate: 'test', status: 'skip', detail: 'disabled' },
      ],
    });
    expect(commandGateFindings(both, skipped, SHA)).toEqual([]);
    expect(commandGateFindings(gates({ testCommand: 'pnpm test' }), check({ sha: OTHER }), SHA)).toEqual([
      'gate test: not run for HEAD aaaaaaa',
    ]);
  });
});

describe('runCommandGate', () => {
  const node = (code) => `node -e ${JSON.stringify(code)}`;

  it('passes on exit 0 with the output', async () => {
    const r = await runCommandGate('build', node('console.log("built ok")'), { cwd: process.cwd(), timeoutSec: 30 });
    expect(r).toMatchObject({ gate: 'build', status: 'pass', output: 'built ok' });
    expect(r.detail).toMatch(/^exit 0 in \d+ s$/);
  });

  it('fails with the exit code and the output tail (stdout + stderr, last 60 lines)', async () => {
    const code = 'for (let i = 1; i <= 100; i++) console.log("line " + i); console.error("boom"); process.exit(2)';
    const r = await runCommandGate('build', node(code), { cwd: process.cwd(), timeoutSec: 30 });
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/^exit 2 in \d+ s$/);
    const lines = r.output.split('\n');
    expect(lines).toHaveLength(60);
    expect(lines.at(-1)).toBe('boom');
    expect(lines[0]).toBe('line 42');
  });

  it('caps the output at 4000 characters', async () => {
    const r = await runCommandGate('build', node('console.log("x".repeat(10000))'), {
      cwd: process.cwd(),
      timeoutSec: 30,
    });
    expect(r.output.length).toBe(4000);
  });

  it('sets CI=1', async () => {
    const r = await runCommandGate('build', node('console.log("CI=" + process.env.CI)'), {
      cwd: process.cwd(),
      timeoutSec: 30,
    });
    expect(r.output).toBe('CI=1');
  });

  it('prepends the parsed test summary for the test gate', async () => {
    const code =
      'console.log(" Test Files  2 passed (2)"); console.log("      Tests  40 passed (40)"); console.log("   Duration  1.50s")';
    const r = await runCommandGate('test', node(code), { cwd: process.cwd(), timeoutSec: 30 });
    expect(r.status).toBe('pass');
    expect(r.detail).toMatch(/^tests: 40 passed, 0 failed \(1\.5 s\) — vitest; exit 0 in \d+ s$/);
  });

  it('times out and kills the command', async () => {
    const started = Date.now();
    const r = await runCommandGate('test', `${node('setTimeout(() => {}, 20000)')} && echo never`, {
      cwd: process.cwd(),
      timeoutSec: 1,
    });
    expect(r).toMatchObject({ gate: 'test', status: 'fail', detail: 'timed out after 1 s' });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15000);

  it('a missing cwd is a fail, not a throw', async () => {
    const r = await runCommandGate('build', 'echo hi', { cwd: '/nonexistent/awm-gates-dir', timeoutSec: 5 });
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/^could not start: /);
  });
});

describe('FULL_SHA_RE', () => {
  it('accepts 40 or 64 lowercase hex only', () => {
    expect(FULL_SHA_RE.test('a'.repeat(40))).toBe(true);
    expect(FULL_SHA_RE.test('a'.repeat(64))).toBe(true);
    for (const bad of [
      'a'.repeat(39),
      'a'.repeat(41),
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(40),
      'g'.repeat(40),
    ]) {
      expect(FULL_SHA_RE.test(bad)).toBe(false);
    }
  });
});

describe.skipIf(!HAS_GIT)('git helpers (SHA-256 repository)', () => {
  let repo;
  beforeAll(() => {
    repo = makeRepo({ objectFormat: 'sha256' });
    repo.run('checkout', '-q', '-b', 'main');
    repo.write('a.txt', 'a\n');
    repo.commit('2026-01-01T10:00:00Z', 'init');
  });
  afterAll(() => {
    if (repo) rmSync(repo.base, { recursive: true, force: true });
  });

  it('headSha and resolveGateBase return the 64-hex ids', () => {
    const sha = headSha(repo.repo);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(resolveGateBase(repo.repo, 'main')).toEqual({ ref: 'main', sha });
  });
});

describe.skipIf(!HAS_GIT)('git helpers (temporary repository)', () => {
  let repo;
  let featureHead;
  let mainSha;

  beforeAll(() => {
    repo = makeRepo();
    repo.run('checkout', '-q', '-b', 'main');
    repo.write('README.md', 'hello\n');
    repo.write('src/a.ts', 'export const a = 1;\n');
    mainSha = repo.commit('2026-01-01T10:00:00Z', 'init');
    repo.run('checkout', '-q', '-b', 'feat/x');
    repo.write('src/a.ts', 'export const a = 2;\nexport const b = 3;\n');
    repo.write('dir with space/file ż.txt', 'one\ntwo\nthree\n');
    repo.write('img.bin', Buffer.from([0, 1, 2, 0, 255, 0]));
    repo.commit('2026-01-02T10:00:00Z', 'change');
    repo.write('src/a.test.ts', 'test\n');
    featureHead = repo.commit('2026-01-03T10:00:00Z', 'test');
  });

  afterAll(() => {
    if (repo) rmSync(repo.base, { recursive: true, force: true });
  });

  it('resolveGateBase: auto falls back to main; configured ref; origin/HEAD first', () => {
    expect(resolveGateBase(repo.repo, null)).toEqual({ ref: 'main', sha: mainSha });
    expect(resolveGateBase(repo.repo, '  ')).toEqual({ ref: 'main', sha: mainSha });
    expect(resolveGateBase(repo.repo, 'main')).toEqual({ ref: 'main', sha: mainSha });
    expect(resolveGateBase(repo.repo, 'develop')).toBeNull();
    expect(resolveGateBase(repo.repo, '--output=x')).toBeNull();
    // a fake remote: origin/trunk as the remote default branch, origin/develop for a configured `develop`
    repo.run('update-ref', 'refs/remotes/origin/trunk', mainSha);
    repo.run('update-ref', 'refs/remotes/origin/develop', mainSha);
    repo.run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    try {
      expect(resolveGateBase(repo.repo, null)).toEqual({ ref: 'origin/trunk', sha: mainSha });
      expect(resolveGateBase(repo.repo, 'develop')).toEqual({ ref: 'origin/develop', sha: mainSha });
    } finally {
      repo.run('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
      repo.run('update-ref', '-d', 'refs/remotes/origin/trunk');
      repo.run('update-ref', '-d', 'refs/remotes/origin/develop');
    }
  });

  it('resolveGateBase: null outside a repository', () => {
    expect(resolveGateBase(repo.base, null)).toBeNull();
  });

  it('diffStats: numstat since the merge base, binary and paths with spaces', () => {
    const stats = diffStats(repo.repo, 'main');
    expect([...stats].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'dir with space/file ż.txt', added: 3, deleted: 0, binary: false },
      { path: 'img.bin', added: 0, deleted: 0, binary: true },
      { path: 'src/a.test.ts', added: 1, deleted: 0, binary: false },
      { path: 'src/a.ts', added: 2, deleted: 1, binary: false },
    ]);
    // from a subdirectory the paths stay repo-relative
    expect(diffStats(`${repo.repo}/src`, mainSha).map((f) => f.path)).toContain('src/a.ts');
    // feeds the static gates
    expect(staticGateResults(gates({ maxLines: 5, requireTestChange: true }), stats)).toEqual([
      { gate: 'size', status: 'fail', detail: '7 changed lines > 5 max (4 files)' },
      { gate: 'testChange', status: 'pass', detail: '1 test file changed' },
    ]);
  });

  it('diffStats: the base side moving on does not count (three-dot)', () => {
    repo.run('checkout', '-q', 'main');
    repo.write('other.txt', 'x\n');
    const moved = repo.commit('2026-01-04T10:00:00Z', 'main moves on');
    repo.run('checkout', '-q', 'feat/x');
    try {
      expect(diffStats(repo.repo, 'main').map((f) => f.path)).not.toContain('other.txt');
      expect(aheadCount(repo.repo, 'main')).toBe(2);
    } finally {
      repo.run('branch', '-q', '-f', 'main', mainSha);
      expect(moved).not.toBe(mainSha);
    }
  });

  it('headSha, aheadCount', () => {
    expect(headSha(repo.repo)).toBe(featureHead);
    expect(aheadCount(repo.repo, 'main')).toBe(2);
    expect(aheadCount(repo.repo, featureHead)).toBe(0);
  });

  it('isDirty: tracked changes only', () => {
    expect(isDirty(repo.repo)).toBe(false);
    repo.write('untracked.txt', 'u\n');
    expect(isDirty(repo.repo)).toBe(false);
    repo.write('src/a.ts', 'changed\n');
    expect(isDirty(repo.repo)).toBe(true);
    repo.run('checkout', '-q', '--', 'src/a.ts');
    rmSync(`${repo.repo}/untracked.txt`);
    expect(isDirty(repo.repo)).toBe(false);
  });

  it('errors throw GitError (unknown ref, not a repository, option-like ref)', () => {
    expect(() => diffStats(repo.repo, 'nope')).toThrow(GitError);
    expect(() => diffStats(repo.repo, '--output=/tmp/x')).toThrow(GitError);
    expect(() => aheadCount(repo.repo, 'nope')).toThrow(GitError);
    expect(() => headSha(repo.base)).toThrow(GitError);
    expect(() => isDirty(repo.base)).toThrow(GitError);
  });
});

describe('awm init --hooks timeouts below the plugin hooks.json (push-gate 5 s -> 10 s)', () => {
  const template = {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/push-gate.mjs"', timeout: 10 },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            { type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/stop-reminder.mjs"', timeout: 5 },
          ],
        },
      ],
    },
  };
  const initCmd = (script) => `node "/home/u/awm/plugin/hooks/scripts/${script}" --awm-source=init`;
  const local = (pushTimeout) => ({
    permissions: { allow: [] },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: initCmd('push-gate.mjs'),
              ...(pushTimeout === undefined ? {} : { timeout: pushTimeout }),
            },
          ],
        },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "/x/hooks/scripts/push-gate.mjs"', timeout: 1 }] }, // foreign: no marker
      ],
      Stop: [{ hooks: [{ type: 'command', command: initCmd('stop-reminder.mjs'), timeout: 5 }] }],
    },
  });

  it('knows a hook of the native client under the same name', () => {
    const client = (args, timeout) => ({
      hooks: { Stop: [{ hooks: [{ command: `exec sh "/p/client/awm.sh" stop-reminder${args}; #'`, timeout }] }] },
    });
    const want = [{ script: 'stop-reminder.mjs', timeout: 5, expected: 20 }];
    expect(lowInitHookTimeouts(local(10), client('', 20))).toEqual(want);
    expect(lowInitHookTimeouts(client(' --awm-source=init ', 5), client('', 20))).toEqual(want);
  });

  it('lists only marker entries with a timeout below the template one', () => {
    expect(lowInitHookTimeouts(local(5), template)).toEqual([{ script: 'push-gate.mjs', timeout: 5, expected: 10 }]);
    expect(lowInitHookTimeouts(local(10), template)).toEqual([]);
    expect(lowInitHookTimeouts(local(30), template)).toEqual([]);
    expect(lowInitHookTimeouts(local(undefined), template)).toEqual([]); // Claude Code's 60 s default
    expect(lowInitHookTimeouts({}, template)).toEqual([]);
    expect(lowInitHookTimeouts(local(5), null)).toEqual([]);
    expect(lowInitHookTimeouts('junk', 'junk')).toEqual([]);
  });

  it('initHookTimeoutLine reads <cwd>/.claude/settings.local.json against <root>/hooks/hooks.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-init-timeouts-'));
    try {
      const cwd = join(dir, 'repo');
      const root = join(dir, 'plugin');
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      mkdirSync(join(root, 'hooks'), { recursive: true });
      writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify(template));
      expect(initHookTimeoutLine(cwd, root)).toBe(''); // no settings.local.json
      writeFileSync(join(cwd, '.claude', 'settings.local.json'), `\uFEFF${JSON.stringify(local(5))}`);
      const line = initHookTimeoutLine(cwd, root);
      expect(line).toContain('push-gate.mjs 5 s (needs 10 s)');
      expect(line).toContain('run `awm init`');
      writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify(local(10)));
      expect(initHookTimeoutLine(cwd, root)).toBe('');
      writeFileSync(join(cwd, '.claude', 'settings.local.json'), '{ broken');
      expect(initHookTimeoutLine(cwd, root)).toBe('');
      expect(initHookTimeoutLine('', root)).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
