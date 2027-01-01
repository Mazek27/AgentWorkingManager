import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  detectRunner,
  formatNote,
  formatSummary,
  isGreen,
  parseCompileFailure,
  parseTestOutput,
  stripAnsi,
} from './helpers/lib.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'test-output');
const fixture = (name) => readFileSync(join(FIXTURES, name), 'utf8');

describe('detectRunner', () => {
  it.each([
    ['pnpm test', 'npm-script'],
    ['npm test', 'npm-script'],
    ['yarn test', 'npm-script'],
    ['npm run test', 'npm-script'],
    ['pnpm run test:unit', 'npm-script'],
    ['pnpm -r test', 'npm-script'],
    ['pnpm --filter @awm/plugin test', 'npm-script'],
    ['pnpm -C packages/server test', 'npm-script'],
    ['pnpm build && pnpm typecheck && pnpm test', 'npm-script'],
    ['cd plugin; pnpm test 2>&1 | tail -20', 'npm-script'],
    ['vitest run', 'vitest'],
    ['npx vitest run test/hooks.test.mjs', 'vitest'],
    ['pnpm exec vitest run', 'vitest'],
    ['./node_modules/.bin/vitest run', 'vitest'],
    ['npx jest --ci', 'jest'],
    ['pytest -q', 'pytest'],
    ['python -m pytest tests/', 'pytest'],
    ['go test ./...', 'go'],
    ['go vet ./... && go test -v ./calc', 'go'],
    ['cargo test', 'cargo'],
    ['cargo +nightly test --workspace', 'cargo'],
    ['pnpm build', ''],
    ['pnpm -r build', ''],
    ['pnpm install test-utils', ''],
    ['pnpm testing', ''],
    ['git commit -m "pnpm test"', ''],
    ["echo 'go test'", ''],
    ['cat vitest.config.mjs', ''],
    ['cat <<<EOF\nvitest\nEOF', 'vitest'],
    ['go build ./...', ''],
    ['cargo build', ''],
    ['', ''],
    [undefined, ''],
  ])('%s -> %s', (command, expected) => {
    expect(detectRunner(command)).toBe(expected);
  });
});

describe('parseTestOutput', () => {
  it('vitest green', () => {
    expect(parseTestOutput(fixture('vitest-green.txt'))).toEqual({
      runner: 'vitest',
      passed: 438,
      failed: 0,
      skipped: 2,
      durationSec: 61.5,
      failures: [],
      unit: 'tests',
    });
  });

  it('vitest red: counts, ms duration, FAIL lines as failures', () => {
    const r = parseTestOutput(fixture('vitest-red.txt'));
    expect(r).toMatchObject({ runner: 'vitest', passed: 20, failed: 1, skipped: 1, unit: 'tests' });
    expect(r.durationSec).toBeCloseTo(0.227);
    expect(r.failures).toEqual(['test/zz.test.mjs > suite a > fails here']);
  });

  it('vitest under pnpm -r: prefixed summaries are summed', () => {
    const r = parseTestOutput(fixture('vitest-pnpm-r-green.txt'));
    expect(r).toMatchObject({ runner: 'vitest', passed: 788 + 1420 + 505, failed: 0, skipped: 3 });
    expect(r.durationSec).toBeCloseTo(75.98); // parallel packages: the longest, not the sum
    const red = parseTestOutput(fixture('vitest-pnpm-r-red.txt'));
    expect(red).toMatchObject({ passed: 788 + 503, failed: 2, skipped: 0 });
    expect(red.failures).toEqual([
      'test/outbox.test.mjs > replayOutbox > a spent budget gives partial',
      'test/outbox.test.mjs > replayOutbox > replay keeps the order',
    ]);
  });

  it('vitest × lines when there is no FAIL line', () => {
    const text =
      '  ❯ a.test.ts (2 tests | 1 failed) 4ms\n    × breaks things 3ms\n      Tests  1 failed | 1 passed (2)\n';
    expect(parseTestOutput(text).failures).toEqual(['breaks things']);
  });

  it('jest green and red (● lines without Console, de-duplicated)', () => {
    expect(parseTestOutput(fixture('jest-green.txt'))).toEqual({
      runner: 'jest',
      passed: 41,
      failed: 0,
      skipped: 1,
      durationSec: 6.012,
      failures: [],
      unit: 'tests',
    });
    expect(parseTestOutput(fixture('jest-red.txt'))).toEqual({
      runner: 'jest',
      passed: 40,
      failed: 1,
      skipped: 2,
      durationSec: 3.2,
      failures: ['math › adds two numbers'],
      unit: 'tests',
    });
  });

  it('pytest green and red (errors count as failed; FAILED / ERROR node ids)', () => {
    expect(parseTestOutput(fixture('pytest-green.txt'))).toEqual({
      runner: 'pytest',
      passed: 120,
      failed: 0,
      skipped: 2,
      durationSec: 4.56,
      failures: [],
      unit: 'tests',
    });
    expect(parseTestOutput(fixture('pytest-red.txt'))).toEqual({
      runner: 'pytest',
      passed: 120,
      failed: 3,
      skipped: 2,
      durationSec: 7.89,
      failures: [
        'tests/test_api.py::test_create_user',
        'tests/test_api.py::test_delete_user[admin]',
        'tests/test_models.py::test_migrate',
      ],
      unit: 'tests',
    });
    expect(parseTestOutput('3 passed in 0.12s')).toMatchObject({ runner: 'pytest', passed: 3, failed: 0 });
  });

  it('go -v: top-level test lines counted (subtests are not), durations from the package lines', () => {
    const green = parseTestOutput(fixture('go-v-green.txt'));
    expect(green).toMatchObject({ runner: 'go', passed: 3, failed: 0, skipped: 0, failures: [], unit: 'tests' });
    expect(green.durationSec).toBeCloseTo(0.042);
    const red = parseTestOutput(fixture('go-v-red.txt'));
    expect(red).toMatchObject({ runner: 'go', passed: 2, failed: 1, skipped: 0, failures: ['TestDiv'], unit: 'tests' });
    expect(red.durationSec).toBeCloseTo(0.045);
  });

  it('go -v: a failing subtest is reported through its parent only', () => {
    const r = parseTestOutput(
      '--- FAIL: TestA (0.00s)\n    --- FAIL: TestA/case_1 (0.00s)\n    --- PASS: TestA/case_2 (0.00s)\n--- PASS: TestB (0.00s)\nFAIL\nFAIL\texample.com/x\t0.01s\n',
    );
    expect(r).toMatchObject({ passed: 1, failed: 1, failures: ['TestA'] });
  });

  it('compile failures of go and cargo are a red run; other output is not', () => {
    expect(
      parseCompileFailure('error[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:3:5', 'cargo'),
    ).toMatchObject({
      runner: 'cargo',
      passed: 0,
      failed: 1,
      failures: ['build failed: error[E0425]: cannot find value `x` in this scope'],
    });
    expect(
      parseCompileFailure('error: could not compile `calc` (lib test) due to 1 previous error', 'cargo').failed,
    ).toBe(1);
    expect(
      parseCompileFailure(
        '# example.com/calc\n./calc.go:7:2: undefined: foo\nFAIL\texample.com/calc [build failed]',
        'go',
      ),
    ).toMatchObject({
      runner: 'go',
      failed: 1,
      failures: ['build failed: ./calc.go:7:2: undefined: foo'],
    });
    expect(parseCompileFailure('error: something odd', 'cargo')).toBeNull();
    expect(parseCompileFailure('Exit code 1\npanic: boom', 'go')).toBeNull();
    expect(parseCompileFailure('error[E0425]: x', 'vitest')).toBeNull();
  });

  it('go package mode: ok / FAIL package lines (unit packages)', () => {
    const green = parseTestOutput(fixture('go-pkg-green.txt'));
    expect(green).toMatchObject({ runner: 'go', passed: 2, failed: 0, failures: [], unit: 'packages' });
    expect(green.durationSec).toBeCloseTo(0.012);
    expect(parseTestOutput(fixture('go-pkg-red.txt'))).toMatchObject({
      passed: 2,
      failed: 2,
      failures: ['example.com/calc2', 'example.com/broken'],
      unit: 'packages',
    });
  });

  it('cargo: every test result line summed; failures from "test x ... FAILED"', () => {
    const green = parseTestOutput(fixture('cargo-green.txt'));
    expect(green).toMatchObject({ runner: 'cargo', passed: 6, failed: 0, skipped: 1, failures: [] });
    expect(green.durationSec).toBeCloseTo(0.38);
    const red = parseTestOutput(fixture('cargo-red.txt'));
    expect(red).toMatchObject({
      runner: 'cargo',
      passed: 3,
      failed: 2,
      skipped: 1,
      failures: ['tests::divides', 'round_trip'],
    });
  });

  it('ANSI escapes are stripped before parsing', () => {
    const text =
      '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m (3)\r\n' +
      '\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m9 passed\x1b[39m\x1b[22m\x1b[90m (10)\x1b[39m\r\n' +
      '\x1b[2m   Duration \x1b[22m 1.50s\r\n' +
      '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m a.test.ts\x1b[2m > \x1b[22mit breaks\r\n';
    expect(stripAnsi('\x1b[31mred\x1b[0m \x1b]8;;https://x\x07link\x1b]8;;\x07')).toBe('red link');
    expect(parseTestOutput(text)).toEqual({
      runner: 'vitest',
      passed: 9,
      failed: 1,
      skipped: 0,
      durationSec: 1.5,
      failures: ['a.test.ts > it breaks'],
      unit: 'tests',
    });
  });

  it('several runners in one output are summed; go package lines are dropped next to test counts', () => {
    const both = parseTestOutput(`${fixture('vitest-green.txt')}\n${fixture('jest-red.txt')}`);
    expect(both).toMatchObject({ runner: 'vitest+jest', passed: 438 + 40, failed: 1, skipped: 4 });
    const mixed = parseTestOutput(`${fixture('vitest-green.txt')}\n${fixture('go-pkg-red.txt')}`);
    expect(mixed).toMatchObject({ runner: 'vitest', passed: 438, failed: 0 });
  });

  it('no summary: null', () => {
    expect(parseTestOutput('')).toBeNull();
    expect(parseTestOutput(undefined)).toBeNull();
    expect(parseTestOutput('Exit code 1\nsh: vitest: command not found')).toBeNull();
    expect(parseTestOutput('Tests passed!')).toBeNull();
  });
});

describe('note format', () => {
  const base = { runner: 'vitest', passed: 751, failed: 0, skipped: 0, durationSec: null, failures: [], unit: 'tests' };

  it('summary line: skipped and duration only when present', () => {
    expect(formatSummary(base)).toBe('tests: 751 passed, 0 failed — vitest');
    expect(formatSummary({ ...base, failed: 3, skipped: 2, durationSec: 12.34 })).toBe(
      'tests: 751 passed, 3 failed, 2 skipped (12.3 s) — vitest',
    );
    expect(formatSummary({ ...base, durationSec: 0.227 })).toBe('tests: 751 passed, 0 failed (0.23 s) — vitest');
    expect(formatSummary({ ...base, runner: 'go', unit: 'packages', passed: 2, durationSec: 0 })).toBe(
      'packages: 2 passed, 0 failed (0 s) — go',
    );
  });

  it('failures: at most 5 names, then "… N more"', () => {
    const failures = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    expect(formatNote({ ...base, failed: 7, failures })).toBe(
      'tests: 751 passed, 7 failed — vitest\nFailures:\n- a\n- b\n- c\n- d\n- e\n- … 2 more',
    );
    expect(formatNote({ ...base, failed: 1, failures: ['x > y'] })).toBe(
      'tests: 751 passed, 1 failed — vitest\nFailures:\n- x > y',
    );
    expect(formatNote(base)).toBe('tests: 751 passed, 0 failed — vitest');
  });

  it('isGreen: no failures and at least one passed', () => {
    expect(isGreen(base)).toBe(true);
    expect(isGreen({ ...base, failed: 1 })).toBe(false);
    expect(isGreen({ ...base, passed: 0 })).toBe(false);
    expect(isGreen(null)).toBe(false);
  });
});
