/**
 * Integration test of the Claude runner: a real AWM server on an ephemeral port, a temp git repo with a bare `origin`,
 * the real git / spawn wiring of `defaultWorkerDeps`, and `fixtures/fake-claude.mjs` (via `--claude-bin`) plus
 * `fixtures/fake-gh.mjs` (as `gh` on PATH) standing in for Claude Code and the GitHub CLI.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentControl, TaskDetail } from '@awm/shared';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { CliContext } from '../cli/client.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { defaultWorkerDeps } from './loop.js';
import { parseWorkerOptions } from './options.js';
import { createRunTask } from './runner.js';
import type { RunTask, RunTaskContext, Slot, WorkerDeps, WorkerOptions } from './types.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

let services: Services;
let baseUrl: string;
let closeServer: () => Promise<void>;
let tmp: string;
let root: string;
let binDir: string;
let logDir: string;
let slot: Slot;
let deps: WorkerDeps;
let opts: WorkerOptions;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let control: AgentControl | null = null;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

/** An executable shell wrapper `name` in `binDir` running `node <script>`. */
function wrapper(name: string, script: string): string {
  const file = path.join(binDir, name);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

beforeAll(async () => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  // The Host allowlist needs the real port, so the app is built once the server listens.
  let app: ReturnType<typeof createApp> | undefined;
  const { server, port } = await new Promise<{ server: ReturnType<typeof serve>; port: number }>((resolve) => {
    const s = serve({ fetch: (req) => app!.fetch(req), port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve({ server: s, port: info.port }),
    );
  });
  app = createApp({ services, bus, mcp, port, staticDir: '/nonexistent-awm-static-dir' });
  baseUrl = `http://localhost:${port}`;
  closeServer = async () => {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await mcp.close();
    sqlite.close();
  };

  tmp = mkdtempSync(path.join(os.tmpdir(), 'awm-worker-it-'));
  const origin = path.join(tmp, 'origin.git');
  root = path.join(tmp, 'repo');
  binDir = path.join(tmp, 'bin');
  logDir = path.join(tmp, 'logs');
  mkdirSync(binDir);
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, root);
  writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git(root, 'checkout', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  git(root, 'push', '-q', '-u', 'origin', 'main');
  wrapper('gh', path.join(FIXTURES, 'fake-gh.mjs'));
  wrapper('fake-claude', path.join(FIXTURES, 'fake-claude.mjs'));
}, 30_000);

afterAll(async () => {
  await closeServer?.();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  const env: Record<string, string | undefined> = {
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: tmp,
    AWM_HOME: path.join(tmp, 'awm-home'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const ctx: CliContext = {
    fetch: (url, init) => fetch(url, init),
    cwd: root,
    env,
    stdout: () => {},
    stderr: () => {},
    readStdin: async () => '',
  };
  deps = defaultWorkerDeps(ctx, { url: baseUrl });
  deps.homedir = tmp;
  const reg = await deps.api.register({ project: 'itproj', host: 'box', slot: 1, version: '1.0.0', rootPath: root });
  await deps.api.setReviewGate(reg.projectId);
  slot = { slot: 1, agentId: reg.agentId, agentName: reg.agentName, projectId: reg.projectId, labelId: 'none' };
  opts = {
    ...parseWorkerOptions({ root, claudeBin: path.join(binDir, 'fake-claude'), poll: '1' }, null, {}, root),
    // Generous by default: node start-up of the fake claude must not trip it on a loaded machine; only the
    // step-timeout test shortens it.
    stepTimeoutMin: 5,
    runTimeoutMin: 1,
  };
  control = null;
  heartbeat = setInterval(() => {
    deps.api.heartbeat(slot.agentId).then(
      (c) => (control = c),
      () => {},
    );
  }, 50);
});

afterEach(() => {
  clearInterval(heartbeat);
});

/** Built per call: `logDir` is set in beforeAll. */
const runner: RunTask = (...a) => createRunTask({ tickMs: 50, killGraceMs: 2000, waitPollMs: 100, logDir })(...a);

async function claimedTask(title: string): Promise<TaskDetail> {
  const task = services.tasks.create({ projectId: slot.projectId, title });
  await deps.api.claim(slot.agentId, task.id);
  return deps.api.getTask(task.id);
}

function context(
  mode: string,
  signal = new AbortController().signal,
  over: Partial<WorkerOptions> = {},
): RunTaskContext {
  deps.env.FAKE_CLAUDE_MODE = mode;
  return {
    opts: { ...opts, ...over },
    deps,
    project: { id: slot.projectId, name: 'itproj' },
    signal,
    control: () => control,
    refreshControl: async () => (control = await deps.api.heartbeat(slot.agentId)),
  };
}

const ref = (t: TaskDetail) => t.key || t.id;
const wt = (taskId: string) => path.join(root, '.claude', 'worktrees', `awm-worker-${taskId}`);
const remoteBranches = () => git(root, 'ls-remote', '--heads', 'origin');
const taskOf = (taskId: string) => services.tasks.get(taskId)!;
const notesOf = (taskId: string) => taskOf(taskId).noteEntries.map((e) => e.body);

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('awm worker runner (integration)', () => {
  it('success: commits, pushes, opens a PR, hands off in_review; worktree removed', async () => {
    const task = await claimedTask('Success');
    const res = await runner(slot, task, context('success'));
    expect(res.outcome).toBe('in_review');
    expect(res.prUrl).toMatch(/^https:\/\/github\.com\/awm-test\/repo\/pull\/\d+$/);
    const [run] = services.workers.runsOf(task.id);
    expect(run).toMatchObject({
      attempt: 1,
      outcome: 'in_review',
      phase: 'review',
      branch: `awm/${ref(task)}`,
      prUrl: res.prUrl,
      escalated: false,
    });
    expect(run!.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(run!.lastOutputAt).not.toBeNull();
    const phases = taskOf(task.id)
      .activity.filter((a) => a.type === 'worker.phase')
      .map((a) => (a.payload as { phase: string }).phase);
    expect(phases).toEqual(expect.arrayContaining(['worktree', 'agent', 'gates', 'push', 'pr', 'review']));
    const detail = taskOf(task.id);
    expect(detail.status).toBe('in_review');
    expect(detail.assignedAgentId).toBe(slot.agentId);
    expect(remoteBranches()).toContain(`refs/heads/awm/${ref(task)}`);
    expect(notesOf(task.id).at(-1)).toMatch(/\*\*in_review\*\*[\s\S]*Cost: \$0\.01, turns: 2\.[\s\S]*Log: /);
    expect(readFileSync(path.join(logDir, `${task.id}-1.jsonl`), 'utf8')).toContain('"type":"result"');
    expect(git(root, 'worktree', 'list')).not.toContain(wt(task.id));
  }, 30_000);

  it('step timeout: the hanging session is killed; outcome timeout, task requeued', async () => {
    const task = await claimedTask('Timeout');
    const res = await runner(slot, task, context('hang', undefined, { stepTimeoutMin: 0.02 }));
    expect(res).toMatchObject({ outcome: 'timeout', error: 'step timeout: no progress for 0.02 min' });
    const detail = taskOf(task.id);
    expect(detail.status).toBe('todo');
    expect(detail.assignedAgentId).toBeNull();
    expect(services.workers.runsOf(task.id)[0]).toMatchObject({ outcome: 'timeout', escalated: false });
  }, 30_000);

  it('retry then escalation: attempt 2 of 2 fails -> blocked, escalated, worktree kept', async () => {
    const task = await claimedTask('Escalate');
    const first = await runner(slot, task, context('fail', undefined, { maxAttempts: 2 }));
    expect(first).toMatchObject({ outcome: 'failed', error: 'claude error_during_execution: something broke' });
    expect(taskOf(task.id).status).toBe('todo');
    await deps.api.claim(slot.agentId, task.id);
    const second = await runner(slot, await deps.api.getTask(task.id), context('fail', undefined, { maxAttempts: 2 }));
    expect(second.outcome).toBe('failed');
    const runs = services.workers.runsOf(task.id);
    expect(runs.map((r) => [r.attempt, r.outcome, r.escalated, r.branch])).toEqual([
      [2, 'failed', true, `awm/${ref(task)}-2`],
      [1, 'failed', false, `awm/${ref(task)}`],
    ]);
    const detail = taskOf(task.id);
    expect(detail.status).toBe('blocked');
    expect(detail.assignedAgentId).toBeNull();
    expect(notesOf(task.id).find((n) => n.startsWith('**Escalated:**'))).toContain(
      '- attempt 1 (failed): claude error_during_execution: something broke',
    );
    expect(git(root, 'worktree', 'list')).toContain(wt(task.id));
    git(root, 'worktree', 'remove', '--force', wt(task.id));
  }, 30_000);

  it('usage limit: outcome usage_limit (not counted), released, sleeps until the reset', async () => {
    const task = await claimedTask('Usage');
    const before = Date.now();
    const res = await runner(slot, task, context('usage'));
    expect(res.outcome).toBe('usage_limit');
    expect(res.sleepUntil!.getTime()).toBeGreaterThan(before + 3500_000);
    expect(taskOf(task.id).assignedAgentId).toBeNull();
    // Not counted: the next run is attempt 1 again.
    await deps.api.claim(slot.agentId, task.id);
    const next = await deps.api.startRun(slot.agentId, { taskId: task.id });
    expect(next.attempt).toBe(1);
    await deps.api.updateRun(slot.agentId, next.id, { outcome: 'interrupted' });
  }, 30_000);

  it('waiting -> resume: an open question parks the run in waiting; the answer resumes the session', async () => {
    const task = await claimedTask('Ask');
    const q = services.questions.ask(task.id, { question: 'Which colour?' }, { agentId: slot.agentId });
    const p = runner(slot, task, context('ask'));
    await until(() => services.workers.runsOf(task.id)[0]?.phase === 'waiting');
    services.questions.answer(q.id, { answer: 'blue' });
    const res = await p;
    expect(res.outcome).toBe('in_review');
    const phases = taskOf(task.id)
      .activity.filter((a) => a.type === 'worker.phase')
      .map((a) => (a.payload as { phase: string }).phase);
    expect(phases).toEqual(expect.arrayContaining(['waiting', 'agent', 'push', 'review']));
  }, 30_000);

  it('stop from the board: the session is killed; outcome stopped, released, stop acknowledged', async () => {
    const task = await claimedTask('Stop');
    const p = runner(slot, task, context('hang', undefined, { stepTimeoutMin: 5 }));
    await until(() => services.workers.runsOf(task.id)[0]?.phase === 'agent');
    services.agents.requestStop(slot.agentId, 'enough', undefined);
    const res = await p;
    expect(res).toMatchObject({ outcome: 'stopped', exitWorker: true });
    expect(taskOf(task.id).assignedAgentId).toBeNull();
    expect(services.agents.mustGet(slot.agentId).stopRequestedAt).toBeNull();
  }, 30_000);

  it('shutdown (SIGTERM of the worker): outcome interrupted, requeued', async () => {
    const task = await claimedTask('Shutdown');
    const abort = new AbortController();
    const p = runner(slot, task, context('hang', abort.signal, { stepTimeoutMin: 5 }));
    await until(() => services.workers.runsOf(task.id)[0]?.phase === 'agent');
    abort.abort();
    const res = await p;
    expect(res.outcome).toBe('interrupted');
    expect(notesOf(task.id)).toContain('awm worker worker-box-1: worker shut down; requeued');
  }, 30_000);
});
