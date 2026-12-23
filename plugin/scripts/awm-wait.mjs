#!/usr/bin/env node
// One wait = one background command owned by the waiting agent (docs/plans/park-and-wake.md, section 1a): it ends
// when the thing waited for does, and its last lines tell the agent the outcome and what to do next.
// With --agent it is the agent's one wait: it keeps the agent alive with heartbeats and, with a task (--task or the
// plugin's state), shows a park record on the board until it ends. Without a board it just waits.
// Exit: the command's code (signal: 128+n) | 0 condition met | 2 usage / unknown task or question | 3 timed out |
// 4 pid gone without the status file | 5 stop requested | 6 parent process gone | 130 SIGINT | 143 SIGTERM.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchTask, parseArgs, UsageError } from './lib/cli.mjs';
import { beat, claimWait, findAgent, park, redactor, releaseWait } from './lib/park.mjs';

const USAGE = `usage: awm-wait.mjs --timeout <sec> [--label <text>] [--resume <text>] [--agent <id>] [--task <id>] [--subtask <id>] <what>
  <what>: -- <command> [args...]
        | --status-file <path> [--pid <pid>]
        | --until-task <id> --status <s,...>
        | --question <id> --task <taskId>
  --label and --resume are shown on the shared board: put no secrets in them.`;

const STATUSES = ['todo', 'in_progress', 'blocked', 'in_review', 'done'];
const WIN = process.platform === 'win32';
const KILL_GRACE_MS = 3000;

function options(argv) {
  const cut = argv.indexOf('--');
  const values = [
    'agent',
    'task',
    'subtask',
    'timeout',
    'label',
    'resume',
    'status-file',
    'pid',
    'until-task',
    'status',
  ];
  const o = parseArgs(cut < 0 ? argv : argv.slice(0, cut), { values: [...values, 'question'] });
  o.command = cut < 0 ? null : argv.slice(cut + 1);
  if (o._.length) throw new UsageError(`unknown argument ${o._[0]}`);
  const forms = [o.command, o['status-file'], o['until-task'], o.question].filter((f) => f != null);
  if (forms.length !== 1) throw new UsageError('give exactly one of --, --status-file, --until-task, --question');
  if (o.command && !o.command.length) throw new UsageError('no command after --');
  o.timeout = Number(o.timeout);
  // setTimeout holds at most 2^31 ms
  if (!(o.timeout > 0 && o.timeout <= 2147483)) throw new UsageError('--timeout <seconds> is required');
  if (o.pid !== undefined) {
    if (!o['status-file']) throw new UsageError('--pid needs --status-file');
    o.pid = Number(o.pid);
    if (!Number.isInteger(o.pid) || o.pid <= 0) throw new UsageError('--pid needs a process id');
  }
  if ((o.status !== undefined) !== (o['until-task'] !== undefined))
    throw new UsageError('--until-task and --status go together');
  if (o.status !== undefined) {
    o.status = o.status.split(',').map((s) => s.trim());
    const bad = o.status.find((s) => !STATUSES.includes(s));
    if (bad !== undefined) throw new UsageError(`unknown status "${bad}" (${STATUSES.join(', ')})`);
  }
  o.mapping = o.agent ? findAgent(o.agent) : {};
  if (o.question) o.task ||= o.mapping.taskId;
  if (o.question && !o.task) throw new UsageError('--question needs --task');
  return o;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

let child = null;

/** Ends the command and everything it started: SIGTERM to its process group, SIGKILL for what is left. */
async function killTree() {
  if (!child?.pid) return;
  if (WIN) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
    return;
  }
  const signal = (sig) => {
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!signal('SIGTERM')) return;
  for (const end = Date.now() + KILL_GRACE_MS; Date.now() < end; await sleep(50)) if (!signal(0)) return;
  signal('SIGKILL');
}

let opts;
let ended = false;
const startedAt = Date.now();
let parked = null;
let redact;

/** The one end of every wait: stops the command when asked, prints the outcome and the resume text, exits. */
async function finish(code, outcome, { kill = false } = {}) {
  if (ended) return;
  ended = true;
  if (kill) await killTree();
  await parked?.end();
  if (opts.agent) releaseWait(opts.agent);
  // the command's output may not end with a newline
  const lines = [child ? `\n${outcome}` : outcome, ...(opts.resume ? [opts.resume] : [])];
  process.stdout.write(redact(`${lines.join('\n')}\n`), () => process.exit(code));
}

const after = () => `after ${Math.round((Date.now() - startedAt) / 1000)} s`;

/** The program's name as far as it is safe to show: argv[0] may be `NAME_SECRET=x` (no shell). */
function programName(cmd) {
  const name = basename(cmd);
  // the whole argv[0]: the basename of `NAME_SECRET=a/b` looks like a program
  return !cmd.includes('=') && /^[\w.+-]+$/.test(name) ? name.slice(0, 40) : 'command';
}

function runCommand([cmd, ...args]) {
  // its own process group (posix), so that the whole tree can be killed
  child = spawn(cmd, args, { stdio: 'inherit', detached: !WIN });
  // not err.message: it quotes argv[0]
  child.on('error', (err) => finish(127, `exit 127: ${programName(cmd)} ${err.code}`));
  child.on('exit', (code, signal) => {
    const exit = code ?? 128 + constants.signals[signal];
    finish(exit, `exit ${exit}${signal ? ` (${signal})` : ''} ${after()}`);
  });
}

/** The park record's `kind` and `target`. It is shown on the shared board: never the arguments or a directory. */
function waited(o) {
  const as = (kind, target) => ({ kind, target: o.label || target });
  if (o.command) return as('command', programName(o.command[0]));
  if (o['status-file']) return as('file', basename(o['status-file']));
  if (o['until-task']) return as('task', `task ${o['until-task']} is ${o.status.join(' or ')}`);
  return as('question', `question ${o.question}`);
}

function heartbeats() {
  setInterval(
    async () => {
      const control = await beat(opts.agent, opts.mapping.sessionId);
      if (control?.stopRequested)
        finish(5, `stop requested${control.stopReason ? `: ${control.stopReason}` : ''}`, { kill: true });
    },
    Number(process.env.AWM_WAIT_HEARTBEAT_MS) || 5 * 60 * 1000,
  );
}

/** One look at what is waited for: `[exitCode, outcome]` when the wait is over, else null. */
async function check(o) {
  const file = o['status-file'];
  if (file) {
    const found = [0, `status file ${file} exists ${after()}`];
    if (existsSync(file)) return found;
    if (o.pid === undefined || alive(o.pid)) return null;
    // the process may have written the file between the two looks
    return existsSync(file) ? found : [4, `process ${o.pid} is gone without the status file ${file} ${after()}`];
  }
  const id = o['until-task'] ?? o.task;
  let task;
  try {
    task = await fetchTask(id);
  } catch (err) {
    // the board refuses the request: waiting will not help. Anything else (down, 5xx, busy): keep polling.
    if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return [2, err.message];
    return null;
  }
  if (o['until-task']) return o.status.includes(task.status) ? [0, `task ${id} is ${task.status} ${after()}`] : null;
  const q = task.questions?.find((x) => x.id === o.question);
  if (!q) return [2, `unknown question ${o.question} on task ${id}`];
  if (q.status === 'answered') return [0, `answered: ${q.answer}`];
  if (q.status === 'cancelled') return [0, `cancelled: question ${q.id}`];
  return null;
}

async function main() {
  try {
    opts = options(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`awm-wait: ${err.message}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  // a gone parent may have closed the pipe: still end with our own code
  process.stdout.on('error', () => {});
  if (opts.agent) {
    const other = claimWait(opts.agent);
    if (other) {
      process.stderr.write(`awm-wait: this agent already waits (pid ${other}); one wait per agent\n`);
      process.exitCode = 2;
      return;
    }
  }
  redact = redactor(opts.agent, opts.mapping);

  process.on('SIGINT', () => finish(130, `interrupted (SIGINT) ${after()}`, { kill: true }));
  process.on('SIGTERM', () => finish(143, `terminated (SIGTERM) ${after()}`, { kill: true }));
  setTimeout(() => finish(3, `timed out ${after()}`, { kill: true }), opts.timeout * 1000);
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent || !alive(parent)) finish(6, `parent process gone ${after()}`, { kill: true });
  }, Number(process.env.AWM_WAIT_PARENT_MS) || 2000);

  if (opts.agent) {
    // not awaited: a slow board must not delay the command
    parked = park('awm-wait', {
      ...waited(opts),
      agent: opts.agent,
      mapping: opts.mapping,
      task: opts.task,
      subtask: opts.subtask,
      resume: opts.resume,
      deadline: startedAt + opts.timeout * 1000,
    });
    heartbeats();
  }

  if (opts.command) return runCommand(opts.command);
  const pollMs = Number(process.env.AWM_WAIT_POLL_MS) || (opts['status-file'] ? 1000 : 15000);
  while (!ended) {
    const result = await check(opts);
    if (result) return finish(...result);
    await sleep(pollMs);
  }
}

await main();
