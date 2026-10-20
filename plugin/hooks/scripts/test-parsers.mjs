// Test runner detection and output parsing for test-result.mjs. Pure functions, no I/O, dependency-free.
// detectRunner(command) says whether a shell command runs tests; parseTestOutput(text) reads the counts from any
// runner's summary lines (an npm script may run any runner), summing several summaries (`pnpm -r test`).
import { blankQuoted } from './lib.mjs';

// Same command boundaries as the git / gh matchers in lib.mjs, plus `/` (node_modules/.bin/vitest).
const B = String.raw`(?:^|[\s;&|({\`/])`;
const END = String.raw`(?![\w.-])`;
// Package-manager options before the script name: `-r`, `--filter <x>`, `-C dir`, `--workspace=x`, ...
const PM_OPTS = String.raw`(?:\s+-{1,2}[\w-]+(?:=\S+)?(?:\s+(?!(?:run|test)(?![\w:-]))[^\s;&|-]\S*)?)*`;

const RUNNERS = [
  ['vitest', new RegExp(`${B}vitest${END}`)],
  ['jest', new RegExp(`${B}jest${END}`)],
  ['pytest', new RegExp(`${B}(?:pytest|py\\.test)${END}`)],
  ['go', new RegExp(`${B}go\\s+test${END}`)],
  ['cargo', new RegExp(`${B}cargo(?:\\s+\\+\\S+)?\\s+test${END}`)],
  [
    'npm-script',
    new RegExp(`${B}(?:pnpm|npm|yarn)${PM_OPTS}\\s+(?:run(?:-script)?${PM_OPTS}\\s+)?test(?::[\\w:-]+)?(?![\\w-])`),
  ],
];

/**
 * The test runner a shell command runs: 'vitest' | 'jest' | 'pytest' | 'go' | 'cargo' | 'npm-script'
 * (`pnpm|npm|yarn [run] test[:x]`, also `pnpm -r test`, `pnpm --filter x test`), or '' for anything else.
 * Quoted text and heredoc bodies never match (`git commit -m "pnpm test"`).
 */
export function detectRunner(command) {
  if (typeof command !== 'string' || !command) return '';
  const text = blankQuoted(command);
  for (const [name, re] of RUNNERS) if (re.test(text)) return name;
  return '';
}

// CSI (colours, cursor) and OSC (hyperlinks, titles) escape sequences.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** The text without ANSI escapes and with `\r\n` / lone `\r` turned into `\n`. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n?/g, '\n');
}

const num = (v) => Number(v) || 0;
const seconds = (value, unit) => (unit === 'ms' ? num(value) / 1000 : num(value));
const allMatches = (re, text) => [...text.matchAll(re)];

/** Counts of `<n> <word>` segments (`3 failed | 751 passed`, `1 failed, 40 passed`), by word. */
function segments(text) {
  const out = {};
  for (const m of text.matchAll(/(\d+)\s+([a-z]+(?: fail)?)/g)) out[m[2]] = (out[m[2]] || 0) + num(m[1]);
  return out;
}

const result = (runner, unit = 'tests') => ({
  runner,
  passed: 0,
  failed: 0,
  skipped: 0,
  durationSec: null,
  failures: [],
  unit,
});
const addDuration = (r, s) => {
  r.durationSec = (r.durationSec ?? 0) + s;
};
// Wall time of parallel runs (`pnpm -r`: one summary per package): the longest one, not the sum.
const maxDuration = (r, s) => {
  r.durationSec = Math.max(r.durationSec ?? 0, s);
};

/** vitest: `Tests  3 failed | 751 passed | 2 skipped (756)`, `Duration  12.34s`; failures ` FAIL  file > name` / `×`. */
function parseVitest(text) {
  const sums = allMatches(
    /(?:^|\s)Tests\s+(\d+\s+[a-z]+(?: fail)?(?:\s*\|\s*\d+\s+[a-z]+(?: fail)?)*)\s*\(\d+\)\s*$/gm,
    text,
  );
  if (sums.length === 0) return null;
  const r = result('vitest');
  for (const m of sums) {
    const s = segments(m[1]);
    r.passed += num(s.passed);
    r.failed += num(s.failed);
    r.skipped += num(s.skipped) + num(s.todo);
  }
  for (const m of allMatches(/(?:^|\s)Duration\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/gm, text))
    maxDuration(r, seconds(m[1], m[2]));
  const fails = allMatches(/(?:^|\s)FAIL\s+(\S.*?)\s*$/gm, text).map((m) => m[1]);
  r.failures =
    fails.length > 0 ? fails : allMatches(/^.*?\s×\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?\s*$/gm, text).map((m) => m[1]);
  return r;
}

/** jest: `Tests:       1 failed, 2 skipped, 40 passed, 43 total`, `Time:        3.2 s`; failures `● Suite › name`. */
function parseJest(text) {
  const sums = allMatches(/(?:^|\s)Tests:\s+(.*?\d+ total)\s*$/gm, text);
  if (sums.length === 0) return null;
  const r = result('jest');
  for (const m of sums) {
    const s = segments(m[1]);
    r.passed += num(s.passed);
    r.failed += num(s.failed);
    r.skipped += num(s.skipped) + num(s.todo) + num(s.pending);
  }
  for (const m of allMatches(/(?:^|\s)Time:\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/gm, text)) maxDuration(r, seconds(m[1], m[2]));
  r.failures = allMatches(/^\s*●\s+(.+?)\s*$/gm, text)
    .map((m) => m[1])
    .filter((name) => !/^Console\b/.test(name));
  return r;
}

const PYTEST_WORDS = 'failed|passed|skipped|errors?|xfailed|xpassed|deselected|warnings?|rerun';

/** pytest: `=== 3 failed, 120 passed, 2 skipped in 4.56s ===` (also -q without `=`); failures `FAILED <nodeid>`. */
function parsePytest(text) {
  const re = new RegExp(String.raw`(?:^|[=\s])((?:\d+ (?:${PYTEST_WORDS})(?:, )?)+) in (\d+(?:\.\d+)?)s\b`, 'gm');
  const sums = allMatches(re, text);
  if (sums.length === 0) return null;
  const r = result('pytest');
  for (const m of sums) {
    const s = segments(m[1]);
    r.passed += num(s.passed) + num(s.xpassed);
    r.failed += num(s.failed) + num(s.error) + num(s.errors);
    r.skipped += num(s.skipped) + num(s.xfailed);
    maxDuration(r, num(m[2]));
  }
  r.failures = allMatches(/^(?:FAILED|ERROR) (\S+)/gm, text).map((m) => m[1]);
  return r;
}

/**
 * go: `--- PASS|FAIL|SKIP: Name` lines (go test -v) when present, else the package lines `ok  pkg 0.01s` /
 * `FAIL pkg 0.02s` (unit 'packages'). Durations come from the package lines.
 */
function parseGo(text) {
  // Subtests (`TestX/case`, indented `---` lines) are not counted: their parent test carries the verdict.
  const tests = allMatches(/^\s*--- (PASS|FAIL|SKIP): (\S+)/gm, text).filter((m) => !m[2].includes('/'));
  const pkgs = allMatches(/^(ok|FAIL)\s+(\S+)\s+(?:(\d+(?:\.\d+)?)s\b|\(cached\)|\[[^\]\n]*\])/gm, text);
  if (tests.length === 0 && pkgs.length === 0) return null;
  const r = result('go', tests.length > 0 ? 'tests' : 'packages');
  for (const m of pkgs) if (m[3]) addDuration(r, num(m[3]));
  const failedPkgs = pkgs.filter((m) => m[1] === 'FAIL').map((m) => m[2]);
  if (tests.length > 0) {
    for (const m of tests) {
      if (m[1] === 'PASS') r.passed++;
      else if (m[1] === 'SKIP') r.skipped++;
      else {
        r.failed++;
        r.failures.push(m[2]);
      }
    }
    // A package that failed without a failing test (build or setup failure) still makes the run red.
    if (r.failed === 0 && failedPkgs.length > 0) {
      r.failed = failedPkgs.length;
      r.failures = failedPkgs;
    }
  } else {
    r.passed = pkgs.length - failedPkgs.length;
    r.failed = failedPkgs.length;
    r.failures = failedPkgs;
  }
  return r;
}

/**
 * A compile / build failure of `go test` or `cargo test` (no test ran, so no summary): a red run
 * `{runner, passed: 0, failed: 1, failures: ['build failed: <first error line>']}`, else null. Only for the commands
 * detectRunner names `go` / `cargo`.
 */
export function parseCompileFailure(text, runner) {
  const clean = stripAnsi(text);
  let line = null;
  if (runner === 'cargo') {
    const m = /^(error(?:\[E\d+\])?: .+|error: could not compile .+)$/m.exec(clean);
    if (m && (/^error\[E\d+\]/m.test(clean) || /could not compile/.test(clean))) line = m[1];
  } else if (runner === 'go') {
    const m = /^(?:FAIL\s+\S+\s+\[(?:build|setup) failed\]|(?:vet: .+)|(?:\S+\.go:\d+(?::\d+)?: .+))$/m.exec(clean);
    if (m && (/^#\s+\S+/m.test(clean) || /\[(?:build|setup) failed\]/.test(clean))) line = m[0];
  }
  if (!line) return null;
  const r = result(runner);
  r.failed = 1;
  r.failures = [`build failed: ${line.trim()}`];
  return r;
}

/** cargo: every `test result: ok|FAILED. N passed; M failed; K ignored; ... finished in 0.03s`; failures `test x ... FAILED`. */
function parseCargo(text) {
  const sums = allMatches(
    /test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;[^\n]*?finished in (\d+(?:\.\d+)?)s/g,
    text,
  );
  if (sums.length === 0) return null;
  const r = result('cargo');
  for (const m of sums) {
    r.passed += num(m[1]);
    r.failed += num(m[2]);
    r.skipped += num(m[3]);
    addDuration(r, num(m[4]));
  }
  r.failures = allMatches(/^test (\S+) \.\.\. FAILED\s*$/gm, text).map((m) => m[1]);
  return r;
}

const PARSERS = [parseVitest, parseJest, parsePytest, parseGo, parseCargo];

/**
 * The test counts in a command's output: `{runner, passed, failed, skipped, durationSec, failures, unit}` or null
 * when no runner summary is found. Every parser is tried (an npm script may run any runner, `pnpm -r` several);
 * the summaries are summed and `runner` names the ones found (`vitest`, `vitest+jest`). go package lines alone count
 * packages (`unit: 'packages'`) and are ignored next to another runner's test counts. `failures` is de-duplicated.
 */
export function parseTestOutput(text) {
  const clean = stripAnsi(text);
  if (!clean.trim()) return null;
  let found = PARSERS.map((p) => p(clean)).filter(Boolean);
  if (found.length > 1) found = found.filter((r) => r.unit === 'tests');
  if (found.length === 0) return null;
  const out = result(found.map((r) => r.runner).join('+'), found[0].unit);
  for (const r of found) {
    out.passed += r.passed;
    out.failed += r.failed;
    out.skipped += r.skipped;
    if (r.durationSec !== null) maxDuration(out, r.durationSec);
    out.failures.push(...r.failures);
  }
  out.failures = [...new Set(out.failures.map((f) => f.trim()).filter(Boolean))];
  return out;
}

/** True for a green run: no failures and at least one passed test (or package). */
export function isGreen(r) {
  return Boolean(r) && r.failed === 0 && r.passed > 0;
}

const FAILURES_MAX = 5;
const FAILURE_NAME_MAX = 200;

function durationText(sec) {
  return String(Number(sec.toFixed(sec < 1 ? 2 : 1)));
}

/** One line: `tests: 751 passed, 3 failed, 2 skipped (12.3 s) — vitest` (skipped / duration only when known). */
export function formatSummary(r) {
  const skipped = r.skipped > 0 ? `, ${r.skipped} skipped` : '';
  const time = r.durationSec !== null && r.durationSec !== undefined ? ` (${durationText(r.durationSec)} s)` : '';
  return `${r.unit}: ${r.passed} passed, ${r.failed} failed${skipped}${time} — ${r.runner}`;
}

/** The board note: the summary line, plus `Failures:` with at most 5 names and `- … N more`. */
export function formatNote(r) {
  const lines = [formatSummary(r)];
  if (r.failures.length > 0) {
    lines.push('Failures:');
    for (const f of r.failures.slice(0, FAILURES_MAX)) {
      lines.push(`- ${f.length > FAILURE_NAME_MAX ? `${f.slice(0, FAILURE_NAME_MAX - 1)}…` : f}`);
    }
    if (r.failures.length > FAILURES_MAX) lines.push(`- … ${r.failures.length - FAILURES_MAX} more`);
  }
  return lines.join('\n');
}
