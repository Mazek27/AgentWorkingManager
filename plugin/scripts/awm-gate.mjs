#!/usr/bin/env node
// Runs the project's gates (`Project.gates`, CONTRACT "Gates") for the current branch and records the check on the board.
//   node awm-gate.mjs --task <taskId> [--agent <agentId>] [--step push|pr-create|pr-merge|manual] [--cwd <dir>] [--awm-url <url>] [--no-record]
// Flow: fetch the task and its project; gates missing (older server) or off -> "gates off for project <name>", exit 0.
// Else resolve the base branch, read HEAD / dirty / the diff, evaluate the static gates (size, protectedPaths,
// testChange), then run the build and test commands in the repository root (skipped when `.claude/awm.json` has
// `gateCommands: false`; the test gate is skipped after a failed build). Unless --no-record, the check is POSTed to
// `/api/tasks/:id/gate-check` (the latest check is what push-gate.mjs requires for the HEAD sha).
// Output: one line per gate, the output tails of failed command gates in fenced blocks, the last line is the JSON
// `{ok, sha, base, results, recorded}`.
// Exit 0 = every gate passed or was skipped (or gates off), 1 = bad usage (nothing sent), 2 = server, network or git
// error (also: no base branch found), 3 = a gate failed (the check is recorded all the same).
// Dependency-free Node >= 20 ESM; shares the REST helpers and the gate logic with the hooks.
import {
  diffStats,
  GitError,
  gateCommands,
  headSha,
  isDirty,
  resolveGateBase,
  runCommandGate,
  staticGateResults,
} from '../hooks/scripts/gates.mjs';
import { agentHeaders, api, readRepoSettings } from '../hooks/scripts/lib.mjs';
import { fetchProject, fetchTask, parseArgs, runCli, UsageError } from './lib/cli.mjs';
import { repoRoot } from './lib/git.mjs';

const USAGE =
  'usage: node awm-gate.mjs --task <taskId> [--agent <agentId>] [--step push|pr-create|pr-merge|manual] [--cwd <dir>] [--awm-url <url>] [--no-record]';
const STEPS = ['push', 'pr-create', 'pr-merge', 'manual'];
/** GateResult.detail is capped at 500 chars by the shared schema; gates.mjs clips already, this is the last guard. */
const DETAIL_MAX = 500;
/** RecordGateCheckInput caps each output at GATE_LIMITS.outputMax (4000); keep the end (the failure is usually last). */
const OUTPUT_MAX = 4000;
const clipTail = (s, n) => (s.length > n ? `…${s.slice(s.length - n + 1)}` : s);

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The command a command gate runs: the trimmed `buildCommand` / `testCommand`, or null when it is off. */
const commandOf = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function report(results, outputs, base, sha) {
  const lines = [`gates for ${sha.slice(0, 7)} against ${base}:`];
  for (const r of results)
    lines.push(`${r.status === 'pass' ? 'ok  ' : r.status === 'fail' ? 'FAIL' : 'skip'} ${r.gate}: ${r.detail}`);
  if (results.length === 0) lines.push('no gate is configured');
  for (const [gate, output] of Object.entries(outputs)) lines.push('', `output of ${gate}:`, '```', output, '```');
  return lines;
}

async function run(argv) {
  const args = parseArgs(argv, { values: ['task', 'agent', 'step', 'cwd', 'awm-url'], booleans: ['no-record'] });
  if (!args.task) throw new UsageError('--task is required');
  if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}`);
  const step = args.step ?? 'manual';
  if (!STEPS.includes(step)) throw new UsageError(`--step must be one of ${STEPS.join(', ')}`);
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const agentId = args.agent || process.env.AWM_AGENT_ID || undefined;
  const top = repoRoot(args.cwd || process.cwd());
  if (!top) throw new UsageError('not inside a git repository');

  const task = await fetchTask(args.task);
  const project = task.projectId ? await fetchProject(task.projectId) : null;
  const gates = project?.gates;
  if (!gates || typeof gates !== 'object' || gates.enabled !== true)
    return `gates off for project ${project?.name ?? '?'}`;

  const base = resolveGateBase(top, gates.baseBranch);
  if (!base) throw new GitError(`base branch ${gates.baseBranch || '(auto: origin/HEAD, main, master)'} not found`);
  const sha = headSha(top);
  const dirty = isDirty(top);
  const stats = diffStats(top, base.ref);

  const results = staticGateResults(gates, stats);
  const outputs = {};
  const commandsOff = readRepoSettings(top).gateCommands === false;
  let buildFailed = false;
  for (const [gate, command] of [
    ['build', commandOf(gates.buildCommand)],
    ['test', commandOf(gates.testCommand)],
  ]) {
    if (!command) continue;
    if (commandsOff) {
      results.push({ gate, status: 'skip', detail: 'disabled in .claude/awm.json' });
      continue;
    }
    if (gate === 'test' && buildFailed) {
      results.push({ gate, status: 'skip', detail: 'build failed' });
      continue;
    }
    process.stderr.write(`$ ${command}\n`);
    const r = await runCommandGate(gate, command, { cwd: top, timeoutSec: gates.commandTimeoutSec });
    results.push({ gate, status: r.status, detail: clip(r.detail, DETAIL_MAX) });
    if (r.status === 'fail') {
      buildFailed = buildFailed || gate === 'build';
      if (r.output) outputs[gate] = clipTail(r.output, OUTPUT_MAX);
    }
  }

  const failed = results.some((r) => r.status === 'fail');
  const lines = report(results, outputs, base.ref, sha);
  let recorded = false;
  if (!args['no-record']) {
    const body = { step, sha, base: base.ref, dirty, mode: gates.mode, results, commands: gateCommands(gates) };
    if (Object.keys(outputs).length > 0) body.outputs = outputs;
    try {
      await api('/api/tasks/' + encodeURIComponent(args.task) + '/gate-check', {
        method: 'POST',
        body,
        headers: agentHeaders(agentId),
        timeoutMs: 10000,
      });
      recorded = true;
    } catch (err) {
      process.stderr.write(`${lines.join('\n')}\n`); // the gate run itself is not lost
      throw err;
    }
  }
  if (failed) process.exitCode = 3;
  lines.push(JSON.stringify({ ok: !failed, sha, base: base.ref, results, recorded }));
  return lines.join('\n');
}

await runCli('awm-gate', USAGE, run);
