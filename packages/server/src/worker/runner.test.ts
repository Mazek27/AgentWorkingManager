import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentControl, TaskDetail, UpdateWorkerRunInput, WorkerRun } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerApi } from './api.js';
import type { WorkerGit } from './git.js';
import { parseWorkerOptions } from './options.js';
import { createRunTask } from './runner.js';
import type { RunTaskContext, Slot, WorkerDeps, WorkerOptions } from './types.js';

const ROOT = path.resolve('/repo');
const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();
const NORMAL: AgentControl = {
  paused: false,
  pauseReason: null,
  pausedBy: null,
  pausedAt: null,
  stopRequested: false,
  stopReason: null,
  stopRequestedAt: null,
};

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = undefined;
  signals: string[] = [];
  /** Exit on SIGTERM (default) or ignore it (then SIGKILL ends it). */
  ignoreTerm = false;

  kill(sig: string): boolean {
    this.signals.push(sig);
    if (sig === 'SIGKILL' || !this.ignoreTerm) this.exit(null);
    return true;
  }
  line(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
  bash(id: string, command: string, output: string, isError = false): void {
    this.line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
    });
    this.line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: isError }] },
    });
  }
  result(text: string, isError = false, extra: Record<string, unknown> = {}): void {
    this.line({
      type: 'result',
      subtype: isError ? 'error_during_execution' : 'success',
      is_error: isError,
      result: text,
      total_cost_usd: 0.5,
      num_turns: 3,
      ...extra,
    });
  }
  private exited = false;
  exit(code: number | null, stderr = ''): void {
    if (this.exited) return;
    this.exited = true;
    if (stderr) this.stderr.write(stderr);
    this.stderr.end();
    this.stdout.once('end', () => setImmediate(() => this.emit('close', code)));
    this.stdout.end();
  }
}

type Script = (child: FakeChild, args: string[], env: Record<string, string | undefined>) => void;

interface Harness {
  deps: WorkerDeps;
  ctx: RunTaskContext;
  api: Record<keyof WorkerApi, ReturnType<typeof vi.fn>>;
  git: Record<keyof WorkerGit, ReturnType<typeof vi.fn>>;
  patches: UpdateWorkerRunInput[];
  notes: string[];
  spawns: Array<{
    cmd: string;
    args: string[];
    opts: { cwd: string; env: Record<string, string | undefined>; detached: boolean };
  }>;
  children: FakeChild[];
  task: TaskDetail & { status: string };
  control: { value: AgentControl | null };
  advance: (ms: number) => void;
  tick: () => void;
  spawned: (n: number) => Promise<FakeChild>;
  abort: AbortController;
  logDir: string;
}

let logDir: string;
beforeEach(() => {
  logDir = mkdtempSync(path.join(os.tmpdir(), 'awm-runner-'));
});
afterEach(() => rmSync(logDir, { recursive: true, force: true }));

function harness(
  scripts: Script[],
  setup: { attempt?: number; opts?: Partial<WorkerOptions>; runs?: WorkerRun[]; ahead?: number } = {},
): Harness {
  let now = T0;
  const ticks: Array<() => void> = [];
  const patches: UpdateWorkerRunInput[] = [];
  const notes: string[] = [];
  const spawns: Harness['spawns'] = [];
  const children: FakeChild[] = [];
  const waiters: Array<{ n: number; resolve: (c: FakeChild) => void }> = [];
  const control = { value: { ...NORMAL } as AgentControl | null };
  const task = {
    id: 'T1',
    key: null,
    title: 'Do it',
    status: 'in_progress',
    assignedAgentId: 'A1',
    openQuestions: 0,
    prs: [] as string[],
  } as unknown as Harness['task'];
  const run: WorkerRun = {
    id: 'R1',
    agentId: 'A1',
    projectId: 'P1',
    taskId: 'T1',
    attempt: setup.attempt ?? 1,
    phase: 'claim',
    phaseAt: new Date(T0).toISOString(),
    lastOutputAt: null,
    branch: null,
    worktree: null,
    sessionId: null,
    prUrl: null,
    outcome: null,
    exitCode: null,
    error: null,
    escalated: false,
    startedAt: new Date(T0).toISOString(),
    finishedAt: null,
  };
  const api = {
    baseUrl: 'http://awm.test',
    token: 'tok',
    startRun: vi.fn(async () => run),
    updateRun: vi.fn(async (_a: string, _r: string, patch: UpdateWorkerRunInput) => {
      patches.push(patch);
      return run;
    }),
    addNote: vi.fn(async (_a: string, _t: string, text: string) => {
      notes.push(text);
    }),
    getTask: vi.fn(async () => ({ ...task })),
    release: vi.fn(async () => ({ ...task, assignedAgentId: null })),
    updateTask: vi.fn(async () => ({ ...task })),
    runsOf: vi.fn(async () => setup.runs ?? []),
    stopAck: vi.fn(async () => undefined),
    heartbeat: vi.fn(async () => control.value),
  } as unknown as Harness['api'];
  const git = {
    addWorktree: vi.fn(async () => {}),
    removeWorktree: vi.fn(async () => {}),
    addClone: vi.fn(async () => {}),
    removeClone: vi.fn(async () => {}),
    aheadCount: vi.fn(async () => setup.ahead ?? 0),
    remoteHasBranch: vi.fn(async () => true),
  } as unknown as Harness['git'];
  const opts = { ...parseWorkerOptions({}, null, {}, ROOT), ...setup.opts };
  const deps = {
    api: api as unknown as WorkerApi,
    git: git as unknown as WorkerGit,
    exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
    spawn: ((cmd: string, args: string[], o: Harness['spawns'][number]['opts']) => {
      spawns.push({ cmd, args, opts: o });
      const child = new FakeChild();
      children.push(child);
      const script = scripts[children.length - 1];
      setImmediate(() => script?.(child, args, o.env));
      for (const w of waiters.filter((x) => x.n === children.length)) w.resolve(child);
      return child;
    }) as unknown as WorkerDeps['spawn'],
    clock: () => new Date(now),
    // Resolves on abort, else after a short real delay (so a child that exits on SIGTERM beats the SIGKILL grace).
    sleep: (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(resolve, 20);
        signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      }),
    every: (_ms: number, fn: () => void) => {
      ticks.push(fn);
      return () => {
        const i = ticks.indexOf(fn);
        if (i >= 0) ticks.splice(i, 1);
      };
    },
    log: () => {},
    out: () => {},
    runTask: async () => ({ outcome: 'failed' }),
    env: { PATH: '/bin', CLAUDECODE: '1' },
    host: 'box',
    pid: 1,
    version: '1.0.0',
    homedir: '/home/u',
    fs: { exists: () => false, readText: () => null },
    onSignal: () => () => {},
    exit: () => {},
  } as unknown as WorkerDeps;
  const abort = new AbortController();
  const ctx: RunTaskContext = {
    opts,
    deps,
    project: { id: 'P1', name: 'proj' },
    signal: abort.signal,
    control: () => control.value,
    refreshControl: async () => control.value,
  };
  return {
    deps,
    ctx,
    api,
    git,
    patches,
    notes,
    spawns,
    children,
    task,
    control,
    abort,
    logDir,
    advance: (ms) => {
      now += ms;
    },
    tick: () => {
      for (const fn of [...ticks]) fn();
    },
    spawned: (n) =>
      new Promise((resolve) => {
        if (children.length >= n) resolve(children[n - 1]!);
        else waiters.push({ n, resolve });
      }),
  };
}

const flush = () => new Promise((r) => setImmediate(r));

const SLOT: Slot = { slot: 1, agentId: 'A1', agentName: 'worker-box-1', projectId: 'P1', labelId: 'L1' };
const runner = () => createRunTask({ logDir });
const go = (h: Harness, slot: Slot = SLOT) => runner()(slot, h.task, h.ctx);

/** A session that does the whole job: commit, push, PR, in_review. */
const success =
  (h: () => Harness): Script =>
  (child) => {
    child.bash('c', 'git commit -m "x"', '[awm/T1 abc] x');
    child.bash('p', 'git push -u origin awm/T1', 'To origin\n * [new branch]');
    child.bash('g', 'gh pr create --base main --title "x [awm:T1]"', 'https://github.com/o/r/pull/7');
    h().task.status = 'in_review';
    child.result('done');
    child.exit(0);
  };

describe('runTask', () => {
  it('hands the slot credential to the session: AWM_AGENT_ID=<agentId>.<secret> and AWM_AGENT_SECRET', async () => {
    let hh: Harness;
    const h = (hh = harness([success(() => hh)]));
    await go(h, { ...SLOT, agentSecret: 'S'.repeat(22) });
    expect(h.spawns[0]!.opts.env).toMatchObject({
      AWM_AGENT_ID: `A1.${'S'.repeat(22)}`,
      AWM_AGENT_SECRET: 'S'.repeat(22),
    });
  });

  it('success: run start note, worktree, claude args + env, phases, finish in_review with PR, no release', async () => {
    let hh: Harness;
    const h = (hh = harness([success(() => hh)]));
    const res = await go(h);
    expect(res).toMatchObject({ outcome: 'in_review', runId: 'R1', prUrl: 'https://github.com/o/r/pull/7' });
    expect(h.notes[0]).toBe(
      'Worker worker-box-1 started attempt 1/3 on `awm/T1` (worktree `' +
        path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1') +
        '`).',
    );
    expect(h.git.addWorktree).toHaveBeenCalledWith(
      ROOT,
      path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1'),
      'awm/T1',
      'main',
    );
    const { cmd, args, opts } = h.spawns[0]!;
    expect(cmd).toBe('claude');
    expect(args.slice(0, 2)).toEqual(['-p', expect.stringMatching(/^AWM-Delegate: task=T1 role=implementer/)]);
    expect(args).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--verbose',
        '--session-id',
        '--permission-mode',
        'auto',
      ]),
    );
    expect(args.at(-1)).toMatch(/# AWM worker rules/);
    expect(opts.detached).toBe(true);
    expect(opts.cwd).toBe(path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1'));
    expect(opts.env).toMatchObject({
      AWM_AGENT_ID: 'A1',
      AWM_PROJECT_ID: 'P1',
      AWM_AGENT_NAME: 'worker-box-1',
      AWM_URL: 'http://awm.test',
      AWM_MCP_URL: 'http://awm.test/mcp',
      AWM_TOKEN: 'tok',
      AWM_WORKER_RUN: 'R1',
      PATH: '/bin',
    });
    expect(opts.env.CLAUDECODE).toBeUndefined();
    expect(opts.env.AWM_AGENT_SECRET).toBeUndefined();
    const phases = h.patches.map((p) => p.phase).filter(Boolean);
    expect(phases).toEqual(['worktree', 'agent', 'gates', 'push', 'pr', 'review']);
    expect(h.patches[0]).toMatchObject({ branch: 'awm/T1' });
    expect(h.patches.find((p) => p.phase === 'agent')?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.patches.at(-1)).toEqual({
      outcome: 'in_review',
      phase: 'review',
      exitCode: 0,
      prUrl: 'https://github.com/o/r/pull/7',
    });
    expect(h.patches.some((p) => p.lastOutputAt)).toBe(true);
    expect(h.notes.at(-1)).toMatch(
      /attempt 1\/3: \*\*in_review\*\*.*\nPR: https:\/\/github.com\/o\/r\/pull\/7\nCost: \$0\.50, turns: 3\.\nLog: `.*T1-1\.jsonl`/s,
    );
    expect(h.api.release).not.toHaveBeenCalled();
    expect(h.git.removeWorktree).toHaveBeenCalled();
    expect(readFileSync(path.join(logDir, 'T1-1.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(7);
  });

  it('--setup runs in the worktree; a failing setup fails the attempt and releases', async () => {
    const h = harness([], { opts: { setup: 'pnpm install' } });
    (h.deps.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'boom' });
    const res = await go(h);
    expect(h.deps.exec).toHaveBeenCalledWith(
      'sh',
      ['-c', 'pnpm install'],
      expect.objectContaining({ cwd: path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1') }),
    );
    expect(res).toMatchObject({ outcome: 'failed', error: 'setup "pnpm install" failed (exit 1): boom' });
    expect(h.spawns).toHaveLength(0);
    expect(h.patches.at(-1)).toEqual({ outcome: 'failed', error: 'setup "pnpm install" failed (exit 1): boom' });
    expect(h.api.release).toHaveBeenCalledWith(
      'A1',
      'T1',
      expect.stringMatching(/attempt 1\/3 failed: setup .*; requeued/),
    );
  });

  it('step timeout: no progress for --step-timeout -> SIGTERM, SIGKILL after the grace, outcome timeout', async () => {
    const h = harness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    child.ignoreTerm = true;
    h.advance(29 * 60_000);
    h.tick();
    expect(child.signals).toEqual([]);
    h.advance(60_000);
    h.tick();
    const res = await p;
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(res).toMatchObject({ outcome: 'timeout', error: 'step timeout: no progress for 30 min' });
    expect(h.patches.at(-1)).toEqual({
      outcome: 'timeout',
      exitCode: null,
      error: 'step timeout: no progress for 30 min',
    });
    expect(h.api.release).toHaveBeenCalledWith('A1', 'T1', expect.stringMatching(/attempt 1\/3 timeout/));
  });

  it('progress resets the step timer; the run timeout excludes paused time', async () => {
    const h = harness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    h.advance(25 * 60_000);
    h.tick();
    child.bash('c', 'git commit -m x', 'ok');
    await flush();
    h.advance(25 * 60_000);
    h.tick();
    expect(child.signals).toEqual([]);
    h.control.value = { ...NORMAL, paused: true };
    h.advance(5 * 60 * 60_000);
    h.tick();
    await flush();
    expect(child.signals).toEqual([]);
    expect(h.patches.at(-1)).toEqual({ phase: 'paused' });
    h.control.value = { ...NORMAL };
    h.tick();
    await flush();
    expect(h.patches.at(-1)).toEqual({ phase: 'agent' });
    // Active time so far: 50 min of the 90; 20 more without progress hits the step timeout first (30), so commit again.
    child.bash('c2', 'git commit -m y', 'ok');
    await flush();
    h.advance(29 * 60_000);
    h.tick();
    child.bash('c3', 'git commit -m z', 'ok');
    await flush();
    h.advance(12 * 60_000);
    h.tick();
    const res = await p;
    expect(res).toMatchObject({ outcome: 'timeout', error: 'run timeout: 90 min of work' });
  });

  it('retry: attempt 2 gets the previous error in the prompt and a suffixed branch', async () => {
    const h = harness([(c) => (c.result('nope', true), c.exit(1))], {
      attempt: 2,
      runs: [{ id: 'R0', attempt: 1, outcome: 'timeout', error: 'step timeout: no progress for 30 min' } as WorkerRun],
    });
    const res = await go(h);
    expect(h.spawns[0]!.args[1]).toContain('The previous attempt failed with:\nstep timeout: no progress for 30 min');
    expect(h.git.addWorktree.mock.calls[0]![2]).toBe('awm/T1-2');
    expect(res).toMatchObject({ outcome: 'failed', error: 'claude error_during_execution: nope' });
    expect(h.patches.at(-1)).toEqual({ outcome: 'failed', exitCode: 1, error: 'claude error_during_execution: nope' });
    expect(h.api.updateTask).not.toHaveBeenCalled();
  });

  it('escalation: the last attempt fails -> escalated in the finishing PATCH, task blocked, errors listed, worktree kept', async () => {
    const runs = [
      { id: 'R1', attempt: 3, outcome: 'failed', error: 'claude exited with code 2: bad' },
      { id: 'R0b', attempt: 2, outcome: 'timeout', error: 'step timeout' },
      { id: 'R0a', attempt: 1, outcome: 'failed', error: 'first' },
    ] as WorkerRun[];
    const h = harness([(c) => c.exit(2, 'bad')], { attempt: 3, runs });
    const res = await go(h);
    expect(res).toMatchObject({ outcome: 'failed', error: 'claude exited with code 2: bad' });
    expect(h.patches.at(-1)).toEqual({
      outcome: 'failed',
      exitCode: 2,
      error: 'claude exited with code 2: bad',
      escalated: true,
    });
    expect(h.api.updateTask).toHaveBeenCalledWith('A1', 'T1', { status: 'blocked' });
    const escalation = h.notes.find((n) => n.startsWith('**Escalated:**'))!;
    expect(escalation).toContain(
      '- attempt 1 (failed): first\n- attempt 2 (timeout): step timeout\n- attempt 3 (failed): claude exited with code 2: bad',
    );
    expect(escalation).toContain('awm-worker-T1');
    expect(h.api.release).toHaveBeenCalledWith(
      'A1',
      'T1',
      'awm worker worker-box-1: escalated after 3 attempts; blocked for a human',
    );
    expect(h.git.removeWorktree).not.toHaveBeenCalled();
  });

  it('usage limit: outcome usage_limit, released, sleeps until the reset time', async () => {
    const h = harness([(c) => (c.result('Claude AI usage limit reached|1767232800', true), c.exit(1))]);
    const res = await go(h);
    expect(res.outcome).toBe('usage_limit');
    expect(res.sleepUntil?.toISOString()).toBe('2026-01-01T02:00:00.000Z');
    expect(h.patches.at(-1)?.escalated).toBeUndefined();
    expect(h.api.release).toHaveBeenCalledWith('A1', 'T1', expect.stringMatching(/usage limit reached; requeued/));
  });

  it('usage limit without a reset time sleeps the default 30 min', async () => {
    const h = harness([(c) => c.exit(1, 'API Error: 429 Too Many Requests')]);
    const res = await go(h);
    expect(res.outcome).toBe('usage_limit');
    expect(res.sleepUntil?.getTime()).toBe(T0 + 30 * 60_000);
  });

  it('waiting: open questions after the session -> phase waiting until answered, then --resume, then in_review', async () => {
    let hh: Harness;
    const h = (hh = harness([
      (c) => {
        hh.task.openQuestions = 1;
        c.result('waiting for the human');
        c.exit(0);
      },
      success(() => hh),
    ]));
    let polls = 0;
    h.deps.sleep = vi.fn(async () => {
      polls += 1;
      if (polls === 2) hh.task.openQuestions = 0;
    });
    const res = await go(h);
    expect(res.outcome).toBe('in_review');
    expect(polls).toBe(2);
    expect(h.spawns).toHaveLength(2);
    const second = h.spawns[1]!.args;
    expect(second[1]).toMatch(/question was answered/);
    expect(second.slice(5, 7)).toEqual(['--resume', h.spawns[0]!.args[6]]);
    expect(h.patches.map((p) => p.phase).filter(Boolean)).toEqual([
      'worktree',
      'agent',
      'waiting',
      'agent',
      'gates',
      'push',
      'pr',
      'review',
    ]);
  });

  it('wait_for_answer inside the session: phase waiting and the clocks stop', async () => {
    const h = harness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    child.line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'w', name: 'mcp__awm__wait_for_answer', input: {} }] },
    });
    await flush();
    expect(h.patches.at(-1)).toEqual({ phase: 'waiting' });
    h.advance(10 * 60 * 60_000);
    h.tick();
    expect(child.signals).toEqual([]);
    child.line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'w', content: 'answered' }] },
    });
    await flush();
    expect(h.patches.at(-1)).toEqual({ phase: 'agent' });
    h.task.status = 'in_review';
    h.task.prs = ['https://github.com/o/r/pull/9'];
    child.exit(0);
    expect(await p).toMatchObject({ outcome: 'in_review', prUrl: 'https://github.com/o/r/pull/9' });
  });

  it('paused after the session: phase paused until resumed, then --resume', async () => {
    let hh: Harness;
    const h = (hh = harness([(c) => ((hh.control.value = { ...NORMAL, paused: true }), c.exit(0)), success(() => hh)]));
    h.deps.sleep = vi.fn(async () => {
      hh.control.value = { ...NORMAL };
    });
    const res = await go(h);
    expect(res.outcome).toBe('in_review');
    expect(h.spawns[1]!.args[1]).toMatch(/resumed you after a pause/);
    expect(h.patches.map((p) => p.phase)).toContain('paused');
  });

  it('nudge: commits ahead but not handed off -> one --resume "Finish now", then re-verify', async () => {
    let hh: Harness;
    const h = (hh = harness([(c) => (c.result('done?'), c.exit(0)), success(() => hh)], { ahead: 2 }));
    const res = await go(h);
    expect(res.outcome).toBe('in_review');
    expect(h.spawns[1]!.args[1]).toMatch(/^Finish now: commit, push the branch/);
  });

  it('only one nudge: still not handed off -> failed', async () => {
    const h = harness([(c) => (c.result('a'), c.exit(0)), (c) => (c.result('b'), c.exit(0))], { ahead: 1 });
    const res = await go(h);
    expect(h.spawns).toHaveLength(2);
    expect(res).toMatchObject({ outcome: 'failed', error: 'the session ended without setting the task in_review: b' });
  });

  it('in_review without a PR (--pr github) is nudged, then fails', async () => {
    let hh: Harness;
    const h = (hh = harness([(c) => ((hh.task.status = 'in_review'), c.exit(0)), (c) => c.exit(0)]));
    const res = await go(h);
    expect(h.spawns).toHaveLength(2);
    expect(res).toMatchObject({ outcome: 'failed', error: 'the task is in_review but no pull request was opened' });
  });

  it('--pr none: in_review counts once the branch is on origin', async () => {
    let hh: Harness;
    const h = (hh = harness([(c) => ((hh.task.status = 'in_review'), c.exit(0))], { opts: { pr: 'none' } }));
    expect((await go(h)).outcome).toBe('in_review');
    expect(h.git.remoteHasBranch).toHaveBeenCalledWith(
      path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1'),
      'awm/T1',
    );
  });

  it('stop requested during the session: SIGTERM, outcome stopped, release, stop-ack, exitWorker', async () => {
    const h = harness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    h.control.value = { ...NORMAL, stopRequested: true, stopReason: 'enough' };
    h.tick();
    const res = await p;
    expect(child.signals).toEqual(['SIGTERM']);
    expect(res).toMatchObject({ outcome: 'stopped', exitWorker: true });
    expect(h.patches.at(-1)).toEqual({ outcome: 'stopped', exitCode: null });
    expect(h.api.release).toHaveBeenCalledWith('A1', 'T1', 'awm worker worker-box-1: stopped from the board: enough');
    expect(h.api.stopAck).toHaveBeenCalledWith('A1', ['T1']);
  });

  it('SIGTERM of the worker (ctx.signal): outcome interrupted, released "worker shut down; requeued"', async () => {
    const h = harness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    h.abort.abort();
    const res = await p;
    expect(child.signals).toEqual(['SIGTERM']);
    expect(res.outcome).toBe('interrupted');
    expect(h.api.release).toHaveBeenCalledWith('A1', 'T1', 'awm worker worker-box-1: worker shut down; requeued');
    expect(h.git.removeWorktree).toHaveBeenCalled();
  });

  it('a gates rejection becomes a task note; a missing claude binary fails the attempt', async () => {
    const h = harness([(c) => (c.bash('p', 'git push', 'push gate: lint failed', true), c.exit(0))]);
    const res = await go(h);
    expect(h.notes.some((n) => n.includes('gates rejected push: push gate: lint failed'))).toBe(true);
    expect(res.outcome).toBe('failed');

    const h2 = harness([(c) => c.emit('error', new Error('spawn claude ENOENT'))]);
    const res2 = await go(h2);
    expect(res2).toMatchObject({ outcome: 'failed', error: 'cannot start claude: spawn claude ENOENT' });
  });

  it('a worktree failure fails the attempt before any session', async () => {
    const h = harness([]);
    h.git.addWorktree.mockRejectedValueOnce(new Error('git fetch failed'));
    const res = await go(h);
    expect(res).toMatchObject({ outcome: 'failed', error: 'worktree: git fetch failed' });
    expect(h.spawns).toHaveLength(0);
  });
});

describe('runTask in the docker sandbox', () => {
  const WT = path.join(ROOT, '.claude', 'worktrees', 'awm-worker-T1');
  let awmHome: string;
  beforeEach(() => {
    awmHome = mkdtempSync(path.join(os.tmpdir(), 'awm-sbx-home-'));
  });
  afterEach(() => rmSync(awmHome, { recursive: true, force: true }));

  const dockerHarness = (
    scripts: Script[],
    opts: Partial<WorkerOptions> = {},
    setup: { attempt?: number; ahead?: number } = {},
  ): Harness => {
    const h = harness(scripts, {
      ...setup,
      opts: {
        sandbox: 'docker',
        sandboxImage: 'awm-worker:local',
        pluginDir: '/plugins/awm',
        setup: undefined,
        ...opts,
      },
    });
    Object.assign(h.deps.env, {
      AWM_HOME: awmHome,
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      GH_TOKEN: 'host-gh',
      UNRELATED: 'leak',
    });
    h.deps.ids = () => ({ uid: 1000, gid: 1001 });
    h.ctx.ghToken = 'ghp_resolved';
    return h;
  };
  const rms = (h: Harness) =>
    (h.deps.exec as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'docker' && c[1][0] === 'rm');

  it('none (default) is unchanged: claude is spawned directly, no docker calls', async () => {
    let hh: Harness;
    const h = (hh = harness([success(() => hh)]));
    await go(h);
    expect(h.spawns[0]!.cmd).toBe('claude');
    expect(h.deps.exec).not.toHaveBeenCalled();
  });

  it('spawns docker run instead of claude; secrets only as -e NAME with values in the CLI env; docker rm -f afterwards', async () => {
    let hh: Harness;
    const h = (hh = dockerHarness([success(() => hh)]));
    const res = await go(h);
    expect(res.outcome).toBe('in_review');
    const { cmd, args, opts } = h.spawns[0]!;
    expect(cmd).toBe('docker');
    expect(opts.detached).toBe(true);
    expect(args.slice(0, 5)).toEqual(['run', '--rm', '--init', '--name', 'awm-worker-T1-1-1']);
    expect(args).toEqual(expect.arrayContaining(['--user', '1000:1001', '--cap-drop', 'ALL', 'no-new-privileges']));
    const image = args.indexOf('awm-worker:local');
    expect(args[image + 1]).toBe('claude');
    expect(args.slice(image + 2, image + 4)).toEqual(['-p', expect.stringMatching(/^AWM-Delegate: task=T1/)]);
    expect(args[args.indexOf('--plugin-dir') + 1]).toBe('/plugins/awm');
    expect(args).toContain(`${WT}:${WT}`);
    expect(args).toContain('/plugins/awm:/plugins/awm:ro');
    expect(args).toEqual(expect.arrayContaining(['-e', 'ANTHROPIC_API_KEY', '-e', 'AWM_TOKEN', '-e', 'GH_TOKEN']));
    const text = args.join('\n');
    expect(text).not.toMatch(/sk-ant-secret|ghp_resolved|host-gh|leak/);
    expect(args).not.toContain('AWM_TOKEN=tok');
    expect(opts.env.ANTHROPIC_API_KEY).toBe('sk-ant-secret');
    expect(opts.env.GH_TOKEN).toBe('ghp_resolved');
    expect(opts.env.AWM_TOKEN).toBe('tok');
    expect(rms(h).map((c) => c[1])).toEqual([['rm', '-f', 'awm-worker-T1-1-1']]);
  });

  it('--setup runs through docker run ... sh -c and the container is removed', async () => {
    const h = dockerHarness([], { setup: 'pnpm install' });
    (h.deps.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'boom' });
    const res = await go(h);
    const [bin, args, o] = (h.deps.exec as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(bin).toBe('docker');
    expect(args.slice(-3)).toEqual(['sh', '-c', 'pnpm install']);
    expect(args).toContain('awm-worker-T1-1-0');
    expect(args.join(' ')).not.toMatch(/ANTHROPIC|AWM_TOKEN|ghp_resolved/);
    expect(o.cwd).toBe(WT);
    expect(res).toMatchObject({ outcome: 'failed', error: 'setup "pnpm install" failed (exit 1): boom' });
    expect(rms(h).map((c) => c[1])).toEqual([['rm', '-f', 'awm-worker-T1-1-0']]);
    expect(h.spawns).toHaveLength(0);
  });

  it('a killed session still gets docker rm -f', async () => {
    const h = dockerHarness([() => {}]);
    const p = go(h);
    const child = await h.spawned(1);
    h.advance(31 * 60_000);
    h.tick();
    const res = await p;
    expect(child.signals).toContain('SIGTERM');
    expect(res.outcome).toBe('timeout');
    expect(rms(h).map((c) => c[1])).toEqual([['rm', '-f', 'awm-worker-T1-1-1']]);
  });

  it('removes the sandbox dir with the worktree on finish, keeps it on escalation', async () => {
    const dir = path.join(awmHome, 'worker', 'sandbox', 'T1');
    const ok = dockerHarness([(c) => c.exit(2, 'bad')], {}, { attempt: 1 });
    await go(ok);
    expect(ok.git.removeClone).toHaveBeenCalledWith(ROOT, WT);
    expect(ok.git.removeWorktree).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);

    const esc = dockerHarness([(c) => c.exit(2, 'bad')], {}, { attempt: 3 });
    await go(esc);
    expect(esc.git.removeClone).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, 'home'))).toBe(true);
  });

  it('uses a shared clone instead of a worktree, checks the remote branch from root and counts commits in a throwaway container', async () => {
    const h = dockerHarness([(c) => c.exit(0), (c) => c.exit(0)], {}, { ahead: 5 });
    (h.deps.exec as ReturnType<typeof vi.fn>).mockImplementation(async (_b: string, args: string[]) =>
      args[0] === 'run' ? { code: 0, stdout: '2\n', stderr: '' } : { code: 0, stdout: '', stderr: '' },
    );
    h.task.status = 'in_review';
    h.task.prs = [];
    h.ctx.opts.pr = 'none';
    const res = await go(h);
    expect(res.outcome).toBe('in_review');
    expect(h.git.addClone).toHaveBeenCalledWith(ROOT, WT, 'awm/T1', 'main');
    expect(h.git.addWorktree).not.toHaveBeenCalled();
    expect(h.git.remoteHasBranch).toHaveBeenCalledWith(ROOT, 'awm/T1');
    expect(h.git.aheadCount).not.toHaveBeenCalled();
  });

  it('aheadCount runs in a container with --network none and docker rm -f; the nudge uses its result', async () => {
    const h = dockerHarness([(c) => c.exit(0), (c) => c.exit(1)]);
    const calls = h.deps.exec as ReturnType<typeof vi.fn>;
    calls.mockImplementation(async (_b: string, args: string[]) =>
      args[0] === 'run' ? { code: 0, stdout: '3\n', stderr: '' } : { code: 0, stdout: '', stderr: '' },
    );
    await go(h);
    const run = calls.mock.calls.find((c) => c[1][0] === 'run')!;
    expect(run[1]).toContain('none');
    expect(run[1].slice(-4)).toEqual(['git', 'rev-list', '--count', 'origin/main..HEAD']);
    expect(h.spawns).toHaveLength(2);
    expect(h.git.aheadCount).not.toHaveBeenCalled();
    expect(rms(h).length).toBeGreaterThanOrEqual(3);
  });
});
