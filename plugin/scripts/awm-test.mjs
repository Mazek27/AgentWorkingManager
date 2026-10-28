#!/usr/bin/env node
// Runs a test / lint / typecheck / check command, parses what failed (and which tests passed only on a retry) and
// reports it to the board (`POST /api/tasks/:id/checks`, CONTRACT "Task checks"), so flaky tests become visible.
//   node awm-test.mjs <test|lint|typecheck|check> --task <taskId> [--agent <agentId>] [--subtask <id>] [--cwd <dir>]
//     [--awm-url <url>] [--no-report] [-- <command...>]
// Defaults: `lint` = `pnpm lint`, `check` = `pnpm check`; `test` and `typecheck` need the command after `--`.
// For a vitest command the awm reporter (lib/vitest-reporter.mjs) is added, so failures and retried passes are exact;
// otherwise (or when the reporter file is missing) the output is parsed as text. The child's output streams through.
// Fail-open: a board error prints a warning, the exit code is always the command's own exit code (1 for bad usage).
// Dependency-free Node >= 20 ESM; the parse functions are exported for tests.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentHeaders, api } from '../hooks/scripts/lib.mjs';
import { parseArgs, UsageError } from './lib/cli.mjs';

const USAGE =
  'usage: node awm-test.mjs <test|lint|typecheck|check> --task <taskId> [--agent <agentId>] [--subtask <id>] [--cwd <dir>] [--awm-url <url>] [--no-report] [-- <command...>]';
const KINDS = ['test', 'lint', 'typecheck', 'check'];
const DEFAULT_COMMANDS = { lint: 'pnpm lint', check: 'pnpm check' };
export const MAX_ITEMS = 200;
const MESSAGE_MAX = 2000;
const COMMAND_MAX = 1000;
const OUTPUT_KEEP = 2_000_000;
const REPORTER = fileURLToPath(new URL('./lib/vitest-reporter.mjs', import.meta.url));

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** A path relative to `cwd` when it lies inside it, with forward slashes. */
export function relFile(file, cwd) {
  if (!file) return undefined;
  const rel = isAbsolute(file) && cwd ? relative(cwd, file) : file;
  return (rel.startsWith('..') ? file : rel).replace(/\\/g, '/');
}

/**
 * Parses vitest JSON (the json reporter, or lib/vitest-reporter.mjs with `retryCount`) into
 * `{total, failures: [{file, name, message}], retriedPass: [{file, name}]}`. A passed test with `retryCount > 0`
 * (or `flaky: true`) is a retried pass. Returns null when `json` is not that shape.
 */
export function parseVitestJson(json, cwd) {
  const data = typeof json === 'string' ? safeParse(json) : json;
  if (!data || !Array.isArray(data.testResults)) return null;
  const failures = [];
  const retriedPass = [];
  let total = 0;
  for (const file of data.testResults) {
    const rel = relFile(file.name, cwd);
    const tests = file.assertionResults ?? [];
    for (const t of tests) {
      if (t.status === 'skipped' || t.status === 'pending' || t.status === 'todo') continue;
      total++;
      const name = t.fullName || t.title || '(unnamed)';
      if (t.status === 'failed') {
        const message = stripAnsi((t.failureMessages ?? []).join('\n'));
        failures.push({ file: rel, name, ...(message ? { message: clip(message, MESSAGE_MAX) } : {}) });
      } else if (t.status === 'passed' && (t.retryCount > 0 || t.flaky === true)) {
        retriedPass.push({ file: rel ?? '', name });
      }
    }
    if (file.status === 'failed' && !tests.some((t) => t.status === 'failed')) {
      // The file failed without a failing test (import error, syntax error).
      const message = clip(stripAnsi(file.message || ''), MESSAGE_MAX);
      failures.push({ file: rel, name: '(test file failed to run)', ...(message ? { message } : {}) });
    }
  }
  return { total, failures: failures.slice(0, MAX_ITEMS), retriedPass: retriedPass.slice(0, MAX_ITEMS) };
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((i) => {
    const k = `${i.file ?? ''}\u0000${i.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** vitest text output: ` FAIL  file > suite > test` lines. */
export function parseVitestText(text) {
  const failures = [];
  for (const raw of stripAnsi(text).split('\n')) {
    const m = /^\s*FAIL\s+(\S+?)(?:\s+>\s+(.+?))?(?:\s+\d+ms)?\s*$/.exec(raw);
    if (m) failures.push({ file: m[1], name: m[2] || m[1] });
  }
  return dedupe(failures).slice(0, MAX_ITEMS);
}

/** `pnpm check` (scripts/check-consistency.mjs): `error: ...` lines. */
export function parseCheckOutput(text) {
  const failures = [];
  for (const raw of stripAnsi(text).split('\n')) {
    const m = /^\s*error:\s*(.+?)\s*$/.exec(raw);
    if (m) failures.push({ name: clip(m[1], 200), message: clip(m[1], MESSAGE_MAX) });
  }
  return dedupe(failures).slice(0, MAX_ITEMS);
}

/** Biome diagnostics: `path/file.ts:12:3 lint/style/useConst ━━━` (also format, assist, parse). */
export function parseBiomeOutput(text) {
  const failures = [];
  for (const raw of stripAnsi(text).split('\n')) {
    const m = /^\s*(\S+?):(\d+):(\d+)\s+((?:lint|format|assist|parse|organizeImports|check)\S*)/.exec(raw);
    if (m) failures.push({ file: m[1], name: `${m[4]} ${m[1]}:${m[2]}:${m[3]}` });
  }
  return dedupe(failures).slice(0, MAX_ITEMS);
}

/** tsc: `file(12,3): error TS2322: msg` and the pretty form `file:12:3 - error TS2322: msg`. */
export function parseTscOutput(text) {
  const failures = [];
  for (const raw of stripAnsi(text).split('\n')) {
    const m =
      /^\s*(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.*)$/.exec(raw) ??
      /^\s*(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(.*)$/.exec(raw);
    if (m) failures.push({ file: m[1], name: `${m[4]} ${m[1]}:${m[2]}:${m[3]}`, message: clip(m[5], MESSAGE_MAX) });
  }
  return dedupe(failures).slice(0, MAX_ITEMS);
}

/** Failures of a run from its text output (first parser of the kind that finds something). */
export function parseTextFailures(kind, output, cwd) {
  const parsers = {
    check: [parseCheckOutput, parseBiomeOutput, parseTscOutput],
    lint: [parseBiomeOutput, parseCheckOutput, parseTscOutput],
    typecheck: [parseTscOutput, parseBiomeOutput],
    test: [parseVitestText, parseTscOutput],
  }[kind];
  for (const p of parsers) {
    const found = p(output);
    if (found.length > 0) return found.map((f) => (f.file ? { ...f, file: relFile(f.file, cwd) } : f));
  }
  return [];
}

/** Builds the check body from a finished run. `reporterJson` is the reporter file's content (or null). */
export function buildCheck({ kind, command, exitCode, output, durationMs, cwd, reporterJson, subtaskId }) {
  const passed = exitCode === 0;
  let failures = [];
  let retriedPass = [];
  let total;
  const parsed = kind === 'test' && reporterJson ? parseVitestJson(reporterJson, cwd) : null;
  if (parsed) {
    ({ failures, retriedPass, total } = parsed);
  } else if (!passed) {
    failures = parseTextFailures(kind, output, cwd);
  }
  if (!passed && failures.length === 0) {
    const tail = clip(stripAnsi(output).trim().split('\n').slice(-20).join('\n'), MESSAGE_MAX);
    failures = [{ name: `exit code ${exitCode}`, ...(tail ? { message: tail } : {}) }];
  }
  return {
    ...(subtaskId ? { subtaskId } : {}),
    kind,
    status: passed ? 'passed' : 'failed',
    command: clip(command, COMMAND_MAX),
    durationMs: Math.round(durationMs),
    ...(total !== undefined ? { total } : {}),
    failures: failures.slice(0, MAX_ITEMS).map((f) => ({ ...f, name: clip(f.name || '(unnamed)', 500) })),
    retriedPass: retriedPass.slice(0, MAX_ITEMS),
  };
}

/** Adds the awm reporter to a vitest command that sets no reporter of its own. */
export function withReporter(command) {
  if (!/\bvitest\b/.test(command) || /--reporter\b/.test(command)) return command;
  return `${command} --reporter=default --reporter=${JSON.stringify(REPORTER)}`;
}

/** Splits argv at the first `--`: [ownArgs, commandTokens]. */
export function splitArgv(argv) {
  const i = argv.indexOf('--');
  return i < 0 ? [argv, []] : [argv.slice(0, i), argv.slice(i + 1)];
}

const quote = (t) => (/^[\w@%+=:,./-]+$/.test(t) ? t : JSON.stringify(t));

function runCommand(command, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env, shell: true, stdio: ['inherit', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk) => {
      output += chunk;
      if (output.length > OUTPUT_KEEP) output = output.slice(-OUTPUT_KEEP);
    };
    child.stdout.on('data', (c) => {
      process.stdout.write(c);
      keep(c);
    });
    child.stderr.on('data', (c) => {
      process.stderr.write(c);
      keep(c);
    });
    child.on('error', (err) => resolve({ exitCode: 127, output: `${output}\n${err.message}` }));
    child.on('close', (code, signal) => resolve({ exitCode: code ?? (signal ? 128 : 1), output }));
  });
}

/** Parses the arguments: `{kind, command, args}`; throws UsageError. */
export function parseCli(argv) {
  const [own, rest] = splitArgv(argv);
  const args = parseArgs(own, { values: ['task', 'agent', 'subtask', 'cwd', 'awm-url'], booleans: ['no-report'] });
  const kind = args._[0];
  if (!KINDS.includes(kind)) throw new UsageError(`the first argument must be one of ${KINDS.join(', ')}`);
  if (args._.length > 1) throw new UsageError(`unexpected argument ${args._[1]}`);
  if (!args['no-report'] && !args.task) throw new UsageError('--task is required (or pass --no-report)');
  const command = rest.length > 0 ? rest.map(quote).join(' ') : DEFAULT_COMMANDS[kind];
  if (!command) throw new UsageError(`${kind} needs the command after --`);
  return { kind, command, args };
}

export async function main(argv) {
  let cli;
  try {
    cli = parseCli(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`awm-test: ${err.message}\n${USAGE}\n`);
    return 1;
  }
  const { kind, command, args } = cli;
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const cwd = args.cwd || process.cwd();
  const agentId = args.agent || process.env.AWM_AGENT_ID || undefined;

  let tmp = null;
  let reporterFile = null;
  let runnable = command;
  const env = { ...process.env };
  if (kind === 'test') {
    const withR = withReporter(command);
    if (withR !== command) {
      tmp = mkdtempSync(join(tmpdir(), 'awm-test-'));
      reporterFile = join(tmp, 'report.json');
      env.AWM_TEST_REPORT_FILE = reporterFile;
      runnable = withR;
    }
  }
  const started = Date.now();
  const { exitCode, output } = await runCommand(runnable, cwd, env);
  const durationMs = Date.now() - started;
  let reporterJson = null;
  if (reporterFile) {
    try {
      reporterJson = readFileSync(reporterFile, 'utf8');
    } catch {
      reporterJson = null;
    }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });

  const body = buildCheck({ kind, command, exitCode, output, durationMs, cwd, reporterJson, subtaskId: args.subtask });
  const nf = body.failures.length;
  const nr = body.retriedPass.length;
  const parts = [
    `${kind} ${body.status}`,
    `${nf} failure${nf === 1 ? '' : 's'}`,
    `${nr} retried pass${nr === 1 ? '' : 'es'}`,
  ];
  let tail = '';
  if (!args['no-report']) {
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(args.task)}/checks`, {
        method: 'POST',
        body,
        headers: agentHeaders(agentId),
        timeoutMs: 10000,
      });
      const flaky = Array.isArray(res?.flaky) ? res.flaky.length : 0;
      tail = `, reported check ${res?.check?.id ?? '?'}${flaky > 0 ? ` (${flaky} flaky)` : ''}`;
    } catch (err) {
      tail = `, NOT reported (${err?.message ?? err})`;
    }
  }
  process.stderr.write(`awm-test: ${parts.join(' ')}${tail}\n`);
  return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
