/**
 * `awm worker` main loop (task plan.md §3): preflight, one board agent per slot (`POST /api/workers/register`),
 * startup worktree cleanup, then per slot: heartbeat / control check -> poll -> pick -> claim -> `runTask` -> repeat.
 * Pause / stop follow the CONTRACT "Agent pause and stop" worker contract; SIGTERM / SIGINT abort the signal handed
 * to `runTask` (the runner stops its child), a second signal exits at once. Every slot reports `stopped` on exit.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type AgentControl, AWM_PROTOCOL_VERSION, type RegisterWorkerResult, type TaskDetail } from '@awm/shared';
import type { CliContext, CommonOptions } from '../cli/client.js';
import { serverVersion } from '../util.js';
import { createWorkerApi, httpStatus } from './api.js';
import { nodeExec } from './exec.js';
import { createGit, worktreeTaskId } from './git.js';
import { displayConfig } from './options.js';
import { candidateReason, claimNext, pickCandidates } from './pick.js';
import { type PreflightResult, preflight } from './preflight.js';
import { runTask as defaultRunTask } from './runner.js';
import { removeSandboxDir, sandboxDir } from './sandbox.js';
import type { RunTaskContext, RunTaskResult, Slot, WorkerDeps, WorkerOptions } from './types.js';

/** Heartbeat interval of every slot agent (well inside the 2-minute live window). */
export const HEARTBEAT_MS = 60_000;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const taskRef = (t: { id: string; key?: string | null }) => t.key || t.id;

interface SlotState {
  slot: Slot;
  control: AgentControl | null;
}

interface Shared {
  opts: WorkerOptions;
  deps: WorkerDeps;
  project: { id: string; name: string };
  abort: AbortController;
  /** Set when a signal arrived (its name). */
  signalName: string | null;
  /** Set when a slot asked the whole worker to wind down (no new work; running tasks finish). */
  windDown: string | null;
  /** Docker sandbox: GitHub token resolved by the preflight. */
  ghToken?: string;
  /** Docker sandbox: object database of the repo, resolved by the preflight. */
  gitObjects?: string;
}

interface SlotEnd {
  reason: string;
  /** `--once` only: 0 = the task reached in_review, 1 = anything else. */
  exitCode?: number;
}

async function beat(state: SlotState, deps: WorkerDeps): Promise<AgentControl | null> {
  try {
    state.control = await deps.api.heartbeat(state.slot.agentId);
  } catch (err) {
    deps.log(`${state.slot.agentName}: heartbeat failed: ${errText(err)}`);
  }
  return state.control;
}

/**
 * Removes the `awm-worker-*` worktrees left by an earlier process whose task is no longer held by one of this host's
 * slot agents. Kept: tasks a slot still holds (the runner recreates the worktree on the next attempt) and blocked
 * tasks (an escalation keeps the last attempt's worktree for debugging).
 */
export async function cleanupWorktrees(
  opts: WorkerOptions,
  deps: WorkerDeps,
  slotAgentIds: ReadonlySet<string>,
): Promise<string[]> {
  const removed: string[] = [];
  try {
    await deps.git.prune(opts.root);
    const worktrees: Array<{ path: string; clone?: boolean }> = await deps.git.listWorktrees(opts.root);
    if (opts.sandbox === 'docker') {
      // Sandbox checkouts are shared clones, not registered worktrees: scan the directories too.
      const known = new Set(worktrees.map((w) => path.resolve(w.path)));
      for (const dir of await deps.git.listWorkerDirs(opts.root))
        if (!known.has(path.resolve(dir))) worktrees.push({ path: dir, clone: true });
    }
    for (const wt of worktrees) {
      const taskId = worktreeTaskId(opts.root, wt.path);
      if (!taskId) continue;
      let task: TaskDetail | null = null;
      try {
        task = await deps.api.getTask(taskId);
      } catch (err) {
        if (httpStatus(err) !== 404) {
          deps.log(`cleanup: cannot read task ${taskId}: ${errText(err)}`);
          continue;
        }
      }
      if (task?.assignedAgentId && slotAgentIds.has(task.assignedAgentId)) continue;
      if (task?.status === 'blocked') continue;
      try {
        if (wt.clone) await deps.git.removeClone(opts.root, wt.path);
        else await deps.git.removeWorktree(opts.root, wt.path);
        if (opts.sandbox === 'docker') removeSandboxDir(sandboxDir(deps, taskId));
        removed.push(wt.path);
        deps.log(
          `cleanup: removed worktree ${wt.path}${task ? ` (task ${taskRef(task)} is ${task.status}, not held by this worker)` : ' (task gone)'}`,
        );
      } catch (err) {
        deps.log(`cleanup: cannot remove ${wt.path}: ${errText(err)}`);
      }
    }
  } catch (err) {
    deps.log(`cleanup: ${errText(err)}`);
  }
  return removed;
}

/** `--dry-run`: the candidates every slot of this host would pick from, best first. Writes nothing. */
async function dryRun(shared: Shared, pre: PreflightResult): Promise<number> {
  const { deps, opts } = shared;
  const workers = await deps.api.listWorkers(pre.project.id).catch(() => []);
  const mine = new Set(workers.filter((w) => w.host === deps.host).map((w) => w.agent.id));
  const tasks = await deps.api.listTasks(pre.project.id, pre.label.id);
  const candidates = pickCandidates(tasks, mine);
  const lines = [
    `project ${pre.project.name}, label ${pre.label.name}: ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}`,
  ];
  for (const t of candidates) {
    lines.push(
      `  ${taskRef(t).padEnd(12)} ${t.priority} ${t.status.padEnd(11)} ${(candidateReason(t, mine) ?? '').padEnd(10)} ${t.title}`,
    );
  }
  if (!pre.project.reviewRequired)
    lines.push(`(review gate off: --set-review-gate turns it on when the worker starts)`);
  if (opts.concurrency > 1) lines.push(`(${opts.concurrency} slots would take them in this order)`);
  deps.out(`${lines.join('\n')}\n`);
  return 0;
}

/** Tasks the slot agent still holds in the label list, released on a stop request (worker contract (3)). */
async function releaseHeld(shared: Shared, state: SlotState, note: string): Promise<string[]> {
  const { deps } = shared;
  const released: string[] = [];
  try {
    const tasks = await deps.api.listTasks(state.slot.projectId, state.slot.labelId);
    for (const t of tasks.filter((x) => x.assignedAgentId === state.slot.agentId)) {
      try {
        await deps.api.release(state.slot.agentId, t.id, note);
        released.push(t.id);
      } catch (err) {
        deps.log(`${state.slot.agentName}: release ${taskRef(t)} failed: ${errText(err)}`);
      }
    }
  } catch (err) {
    deps.log(`${state.slot.agentName}: ${errText(err)}`);
  }
  return released;
}

async function runOne(shared: Shared, state: SlotState, task: TaskDetail, recover = false): Promise<RunTaskResult> {
  const { deps, opts } = shared;
  const { slot } = state;
  const ctx: RunTaskContext = {
    opts,
    deps,
    project: shared.project,
    signal: shared.abort.signal,
    ...(recover ? { recover: true } : {}),
    control: () => state.control,
    refreshControl: () => beat(state, deps),
    ...(shared.ghToken ? { ghToken: shared.ghToken } : {}),
    ...(shared.gitObjects ? { gitObjects: shared.gitObjects } : {}),
  };
  deps.log(`${slot.agentName}: claimed ${taskRef(task)} "${task.title}"`);
  let result: RunTaskResult;
  try {
    result = await deps.runTask(slot, task, ctx);
  } catch (err) {
    const msg = errText(err);
    deps.log(`${slot.agentName}: run of ${taskRef(task)} failed: ${msg}`);
    try {
      await deps.api.release(
        slot.agentId,
        task.id,
        `awm worker ${slot.agentName}: the run failed before it finished: ${msg}`,
      );
    } catch (releaseErr) {
      deps.log(`${slot.agentName}: release ${taskRef(task)} failed: ${errText(releaseErr)}`);
    }
    result = { outcome: 'failed', error: msg };
  }
  deps.log(
    `${slot.agentName}: ${taskRef(task)} -> ${result.outcome}${result.prUrl ? ` ${result.prUrl}` : ''}${result.error ? ` (${result.error})` : ''}`,
  );
  return result;
}

async function slotLoop(shared: Shared, state: SlotState): Promise<SlotEnd> {
  const { deps, opts } = shared;
  const { slot } = state;
  const signal = shared.abort.signal;
  const pollMs = opts.pollSec * 1000;
  let pausedShown = false;
  let idleShown = false;
  for (;;) {
    if (signal.aborted)
      return { reason: `${shared.signalName ?? 'signal'} received`, ...(opts.once ? { exitCode: 1 } : {}) };
    if (shared.windDown) return { reason: shared.windDown, ...(opts.once ? { exitCode: 1 } : {}) };
    const control = await beat(state, deps);
    if (control?.stopRequested) {
      const why = control.stopReason ? `: ${control.stopReason}` : '';
      deps.log(`${slot.agentName}: stop requested${why}`);
      const released = await releaseHeld(shared, state, `stopped from the board${why}`);
      try {
        await deps.api.stopAck(slot.agentId, released);
      } catch (err) {
        deps.log(`${slot.agentName}: stop-ack failed: ${errText(err)}`);
      }
      return { reason: `stop requested${why}`, ...(opts.once ? { exitCode: 1 } : {}) };
    }
    if (control?.paused) {
      if (!pausedShown)
        deps.log(
          `${slot.agentName}: paused${control.pausedBy ? ` by ${control.pausedBy}` : ''}${control.pauseReason ? `: ${control.pauseReason}` : ''}`,
        );
      pausedShown = true;
      await deps.sleep(pollMs, signal);
      continue;
    }
    if (pausedShown) deps.log(`${slot.agentName}: resumed`);
    pausedShown = false;

    let claimed: Awaited<ReturnType<typeof claimNext>>;
    try {
      const tasks = await deps.api.listTasks(slot.projectId, slot.labelId);
      claimed = await claimNext(deps.api, slot.agentId, pickCandidates(tasks, slot.agentId), (l) =>
        deps.log(`${slot.agentName}: ${l}`),
      );
    } catch (err) {
      deps.log(`${slot.agentName}: poll failed: ${errText(err)}`);
      await deps.sleep(pollMs, signal);
      continue;
    }
    if (!claimed) {
      if (!idleShown) deps.log(`${slot.agentName}: no task to take; polling every ${opts.pollSec}s`);
      idleShown = true;
      await deps.sleep(pollMs, signal);
      continue;
    }
    idleShown = false;
    const result = await runOne(shared, state, claimed.task, claimed.recover);
    if (opts.once) return { reason: `--once: ${result.outcome}`, exitCode: result.outcome === 'in_review' ? 0 : 1 };
    if (result.exitWorker) {
      shared.windDown ??= `${slot.agentName} asked the worker to exit (${result.outcome})`;
      return { reason: shared.windDown };
    }
    if (result.sleepUntil) {
      const ms = result.sleepUntil.getTime() - deps.clock().getTime();
      if (ms > 0) {
        deps.log(`${slot.agentName}: sleeping until ${result.sleepUntil.toISOString()}`);
        await deps.sleep(ms, signal);
      }
    } else if (result.outcome !== 'in_review') {
      await deps.sleep(pollMs, signal);
    }
  }
}

/**
 * The slot agent's secret (CONTRACT "Agent credentials"): the one registration issued, else (withheld: the agent is
 * still live from an earlier process) a new one from `POST /api/agents/:id/secret`, which needs an admin token or the
 * local owner. Remembered by the API client for every later call of the slot. Undefined when there is none (an older
 * server, or no right to rotate: the board's `AWM_AGENT_AUTH` decides whether calls without it still pass).
 */
async function slotSecret(deps: WorkerDeps, reg: RegisterWorkerResult): Promise<string | undefined> {
  let secret = reg.agentSecret;
  if (!secret && reg.credential === 'withheld' && deps.api.rotateAgentSecret) {
    try {
      secret = (await deps.api.rotateAgentSecret(reg.agentId)).agentSecret;
    } catch (err) {
      deps.log(`${reg.agentName}: the board withheld the agent secret and issuing a new one failed: ${errText(err)}`);
    }
  }
  if (secret) deps.api.useAgentSecret?.(reg.agentId, secret);
  return secret;
}

/** Runs the worker until a signal, a stop request on every slot, or (`--once`) one task. Returns the exit code. */
export async function runWorker(opts: WorkerOptions, deps: WorkerDeps): Promise<number> {
  const pre = await preflight(opts, deps);
  const shared: Shared = {
    opts,
    deps,
    project: { id: pre.project.id, name: pre.project.name },
    abort: new AbortController(),
    signalName: null,
    windDown: null,
    ...(pre.ghToken ? { ghToken: pre.ghToken } : {}),
    ...(pre.gitObjects ? { gitObjects: pre.gitObjects } : {}),
  };
  if (opts.dryRun) return dryRun(shared, pre);

  const slotCount = opts.once ? 1 : opts.concurrency;
  if (opts.once && opts.concurrency > 1) deps.log('--once runs a single slot; --concurrency ignored');
  const states: SlotState[] = [];
  const stopAll = async (reasons: Map<string, string>) => {
    for (const s of states) {
      try {
        await deps.api.stopped(s.slot.agentId, reasons.get(s.slot.agentId) ?? 'worker exited');
      } catch (err) {
        deps.log(`${s.slot.agentName}: stopped call failed: ${errText(err)}`);
      }
    }
  };
  let repoUrl = '';
  try {
    repoUrl = (await deps.git.originUrl(opts.root)).trim();
  } catch {
    // no origin remote: the project is resolved by name
  }
  try {
    for (let n = 1; n <= slotCount; n++) {
      const reg = await deps.api.register({
        project: pre.project.id,
        host: deps.host,
        slot: n,
        pid: deps.pid,
        version: deps.version,
        label: pre.label.name,
        config: displayConfig(opts),
        rootPath: opts.root,
        ...(repoUrl ? { repoUrl } : {}),
        protocolVersion: AWM_PROTOCOL_VERSION,
      });
      const agentSecret = await slotSecret(deps, reg);
      states.push({
        slot: {
          slot: n,
          agentId: reg.agentId,
          agentName: reg.agentName,
          projectId: reg.projectId,
          labelId: reg.labelId ?? pre.label.id,
          ...(agentSecret ? { agentSecret } : {}),
        },
        control: null,
      });
    }
  } catch (err) {
    await stopAll(new Map(states.map((s) => [s.slot.agentId, `registration failed: ${errText(err)}`])));
    throw err;
  }
  deps.log(
    `awm worker ${deps.version} on ${deps.host}: project ${pre.project.name}, label ${pre.label.name}, ` +
      `${slotCount} slot${slotCount === 1 ? '' : 's'} (${states.map((s) => s.slot.agentName).join(', ')}), root ${opts.root}`,
  );

  await cleanupWorktrees(opts, deps, new Set(states.map((s) => s.slot.agentId)));

  let signals = 0;
  const offSignal = deps.onSignal((sig) => {
    signals += 1;
    if (signals > 1) {
      deps.log(`${sig} again: exiting now`);
      deps.exit(130);
      return;
    }
    shared.signalName = sig;
    deps.log(`${sig}: finishing (running tasks are interrupted and requeued); send it again to exit at once`);
    shared.abort.abort();
  });
  const stopHeartbeats = states.map((s) => deps.every(HEARTBEAT_MS, () => void beat(s, deps)));
  const reasons = new Map<string, string>();
  let ends: SlotEnd[];
  try {
    ends = await Promise.all(
      states.map(async (s) => {
        try {
          const end = await slotLoop(shared, s);
          reasons.set(s.slot.agentId, end.reason);
          return end;
        } catch (err) {
          reasons.set(s.slot.agentId, `error: ${errText(err)}`);
          deps.log(`${s.slot.agentName}: ${errText(err)}`);
          return { reason: errText(err), exitCode: 1 };
        }
      }),
    );
  } finally {
    for (const stop of stopHeartbeats) stop();
    offSignal();
    await stopAll(reasons);
  }
  if (opts.once) return ends[0]?.exitCode ?? 1;
  return ends.some((e) => e.exitCode === 1) ? 1 : 0;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Short host name (before the first dot): the `<host>` in the slot agents' names `worker-<host>-<slot>`. */
export function shortHostname(name: string = os.hostname()): string {
  return (name.split('.')[0] || name || 'host').slice(0, 100);
}

/** Wires the worker to the process: REST via `ctx.fetch`, real git and child processes, stderr log lines. */
export function defaultWorkerDeps(ctx: CliContext, common: CommonOptions): WorkerDeps {
  return {
    api: createWorkerApi(ctx, common),
    git: createGit(nodeExec, ctx.env),
    exec: nodeExec,
    spawn,
    clock: () => new Date(),
    sleep: abortableSleep,
    every: (ms, fn) => {
      const t = setInterval(fn, ms);
      t.unref();
      return () => clearInterval(t);
    },
    log: (line) => ctx.stderr(`${new Date().toISOString()} ${line}\n`),
    out: (text) => ctx.stdout(text),
    runTask: defaultRunTask,
    env: ctx.env,
    host: shortHostname(),
    pid: process.pid,
    version: serverVersion(),
    homedir: os.homedir(),
    fs: {
      exists: (p) => existsSync(p),
      readText: (p) => {
        try {
          return readFileSync(p, 'utf8');
        } catch {
          return null;
        }
      },
    },
    onSignal: (handler) => {
      const onTerm = () => handler('SIGTERM');
      const onInt = () => handler('SIGINT');
      process.on('SIGTERM', onTerm);
      process.on('SIGINT', onInt);
      return () => {
        process.off('SIGTERM', onTerm);
        process.off('SIGINT', onInt);
      };
    },
    exit: (code) => process.exit(code),
  };
}
