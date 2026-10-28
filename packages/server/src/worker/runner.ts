/**
 * The Claude runner (`runTask`, task plan.md §3 and §7): one attempt of a worker slot on a claimed task.
 *
 * 1. Start the run (`POST /api/workers/:agentId/runs`; the server computes `attempt`) and note it on the task.
 * 2. Phase `worktree`: a fresh worktree on `awm/<key|id>[-<attempt>]`, then `--setup`.
 * 3. Phase `agent`: `claude -p ... --output-format stream-json` in its own process group, the stream mapped to phases
 *    (`stream.ts`), `lastOutputAt` throttled, the step / run timeouts (waiting and paused excluded), stop / SIGTERM.
 * 4. After the session exits: verify on the board (in_review -> done; open questions -> `waiting` then `--resume`;
 *    paused -> `paused` then `--resume`; stop requested -> stopped; commits but no hand-off -> one nudge; a usage
 *    limit -> usage_limit; else failed).
 * 5. Finish: one PATCH with outcome + error + prUrl + escalated (a finished run is immutable), a task note, release
 *    (unless in_review), escalation after the last attempt (task blocked, worktree kept), else the worktree removed.
 */

import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  type AgentControl,
  agentCredentialOf,
  type TaskDetail,
  type UpdateWorkerRunInput,
  WORKER_COUNTED_OUTCOMES,
  WORKER_ERROR_MAX,
  type WorkerOutcome,
  type WorkerPhase,
  type WorkerRun,
} from '@awm/shared';
import { branchName, worktreePath } from './git.js';
import { buildPrompt, buildSystemPrompt, claudeArgs, loadOrchestratorBody } from './prompt.js';
import {
  buildDockerRun,
  prepareSandboxDir,
  removeContainer,
  removeSandboxDir,
  resolvePluginDir,
  sandboxDir,
  sandboxIds,
} from './sandbox.js';
import { parseUsageReset, type StreamEvent, type StreamResult, StreamTracker, USAGE_LIMIT_RE } from './stream.js';
import type { ExecResult, RunTask, RunTaskContext, RunTaskResult, Slot, WorkerDeps } from './types.js';

export interface RunnerConfig {
  /** Watchdog tick: timeouts, stop and pause checks while the session runs. */
  tickMs: number;
  /** SIGTERM -> SIGKILL grace for the session's process group. */
  killGraceMs: number;
  setupTimeoutMs: number;
  /** Min interval between `lastOutputAt` PATCHes. */
  outputThrottleMs: number;
  /** Sleep after a usage limit whose reset time is unknown. */
  usageLimitWaitMs: number;
  /** Poll interval while waiting for an answer / a resume; undefined = `--poll`. */
  waitPollMs?: number;
  /** Directory of the stream logs; undefined = `$AWM_HOME/worker/logs` (default `~/.awm/worker/logs`). */
  logDir?: string;
}

export const DEFAULT_RUNNER_CONFIG: RunnerConfig = {
  tickMs: 1000,
  killGraceMs: 30_000,
  setupTimeoutMs: 10 * 60_000,
  outputThrottleMs: 60_000,
  usageLimitWaitMs: 30 * 60_000,
};

const RESUME_ANSWERED = 'Your question was answered on the board; read the answer (get_task) and continue the task.';
const RESUME_UNPAUSED = 'The board resumed you after a pause; continue the task.';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const clip = (s: string, max = WORKER_ERROR_MAX) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const tail = (s: string, lines = 5) => s.trim().split('\n').slice(-lines).join('\n');
const isCounted = (o: WorkerOutcome) => (WORKER_COUNTED_OUTCOMES as readonly string[]).includes(o);

/** `$AWM_HOME/worker/logs` (AWM_HOME default `~/.awm`). */
export function workerLogDir(deps: Pick<WorkerDeps, 'env' | 'homedir'>): string {
  return path.join(deps.env.AWM_HOME || path.join(deps.homedir, '.awm'), 'worker', 'logs');
}

/** How one `claude` invocation ended. */
interface SessionEnd {
  kind: 'exited' | 'timeout' | 'interrupted' | 'stopped';
  code: number | null;
  stderr: string;
  /** Why it was killed, or the spawn error. */
  error: string | null;
  result: StreamResult | null;
}

/** Signals the session's whole process group (it was spawned detached); falls back to the child alone. */
function signalChild(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }
}

export function createRunTask(overrides: Partial<RunnerConfig> = {}): RunTask {
  const config: RunnerConfig = { ...DEFAULT_RUNNER_CONFIG, ...overrides };
  return (slot, task, ctx) => new Attempt(config, slot, task, ctx).run();
}

/** The default runner the worker loop injects. */
export const runTask: RunTask = createRunTask();

class Attempt {
  private readonly deps: WorkerDeps;
  private run_!: WorkerRun;
  private attempt = 0;
  /** The last `claude` session of this run (undefined until one ran); feeds `exitCode` in finish(). */
  private lastEnd: SessionEnd | undefined;
  private branch = '';
  private readonly wt: string;
  /** Docker sandbox: the per-task dir (HOME, git-config copy, empty hooks) and the container counter. */
  private readonly sbDir: string;
  private sandboxN = 0;
  private sessionId = '';
  private phase: WorkerPhase = 'claim';
  private prUrl: string | null = null;
  private costUsd = 0;
  private turns = 0;
  private sawCost = false;
  private activeMs = 0;
  private lastOutputPatch = Number.NEGATIVE_INFINITY;
  private logPath = '';
  /** Board writes made from stream handlers, in order; awaited before the verification. */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: RunnerConfig,
    private readonly slot: Slot,
    private readonly task: TaskDetail,
    private readonly ctx: RunTaskContext,
  ) {
    this.deps = ctx.deps;
    this.wt = worktreePath(ctx.opts.root, task.id);
    this.sbDir = sandboxDir(ctx.deps, task.id);
  }

  private log(line: string): void {
    this.deps.log(`${this.slot.agentName}: ${line}`);
  }

  private get api() {
    return this.deps.api;
  }

  private now(): number {
    return this.deps.clock().getTime();
  }

  /** Queues a board write (never rejects; failures are logged). */
  private queue(what: string, fn: () => Promise<unknown>): Promise<unknown> {
    this.writes = this.writes.then(fn).catch((err) => this.log(`${what} failed: ${errText(err)}`));
    return this.writes;
  }

  private patchRun(patch: UpdateWorkerRunInput, what = 'run update'): Promise<unknown> {
    return this.queue(what, () => this.api.updateRun(this.slot.agentId, this.run_.id, patch));
  }

  private setPhase(phase: WorkerPhase, extra: UpdateWorkerRunInput = {}): Promise<unknown> {
    if (phase === this.phase && Object.keys(extra).length === 0) return this.writes;
    this.phase = phase;
    return this.patchRun({ phase, ...extra }, `phase ${phase}`);
  }

  private note(text: string): Promise<unknown> {
    return this.queue('note', () => this.api.addNote(this.slot.agentId, this.task.id, text));
  }

  async run(): Promise<RunTaskResult> {
    const { opts } = this.ctx;
    this.run_ = await this.api.startRun(this.slot.agentId, { taskId: this.task.id });
    this.attempt = this.run_.attempt;
    this.lastEnd = undefined;
    this.phase = this.run_.phase;
    this.branch = branchName(this.task, this.attempt);
    this.logPath = path.join(this.config.logDir ?? workerLogDir(this.deps), `${this.task.id}-${this.attempt}.jsonl`);
    await this.note(
      `Worker ${this.slot.agentName} started attempt ${this.attempt}/${opts.maxAttempts} on \`${this.branch}\` (worktree \`${this.wt}\`).`,
    );

    // 2. Worktree + setup.
    await this.setPhase('worktree', { branch: this.branch, worktree: this.wt });
    try {
      if (opts.sandbox === 'docker') await this.deps.git.addClone(opts.root, this.wt, this.branch, opts.base);
      else await this.deps.git.addWorktree(opts.root, this.wt, this.branch, opts.base);
    } catch (err) {
      return this.finish('failed', `worktree: ${errText(err)}`);
    }
    if (this.ctx.signal.aborted) return this.finish('interrupted', null);
    if (opts.sandbox === 'docker') {
      try {
        prepareSandboxDir(this.sbDir);
      } catch (err) {
        return this.finish('failed', `sandbox: cannot prepare ${this.sbDir}: ${errText(err)}`);
      }
    }
    if (opts.setup) {
      const res = await this.runSetup(opts.setup);
      if (res.code !== 0) {
        return this.finish(
          'failed',
          `setup "${opts.setup}" failed${res.code === null ? '' : ` (exit ${res.code})`}: ${tail(res.stderr || res.stdout) || 'no output'}`,
        );
      }
    }
    if (this.ctx.signal.aborted) return this.finish('interrupted', null);

    // 3. The session.
    const previousError = this.attempt > 1 ? await this.previousError() : null;
    const prompt = buildPrompt({
      task: this.task,
      attempt: this.attempt,
      maxAttempts: opts.maxAttempts,
      previousError,
      ...(this.ctx.recover ? { recover: true } : {}),
    });
    const system = buildSystemPrompt({
      orchestrator: loadOrchestratorBody(opts, this.deps),
      taskId: this.task.id,
      branch: this.branch,
      worktree: this.wt,
      base: opts.base,
      pr: opts.pr,
    });
    this.sessionId = randomUUID();
    await this.setPhase('agent', { sessionId: this.sessionId });

    let next: { prompt: string; resume: boolean } = { prompt, resume: false };
    let nudged = false;
    for (;;) {
      const end = await this.session(next.prompt, system, next.resume);
      this.lastEnd = end;
      await this.writes;
      if (end.kind === 'interrupted') return this.finish('interrupted', null);
      if (end.kind === 'stopped') return this.finish('stopped', null);
      if (end.kind === 'timeout') return this.finish('timeout', end.error);
      if (this.ctx.signal.aborted) return this.finish('interrupted', null);

      // 4. Verify.
      let current: TaskDetail;
      try {
        current = await this.api.getTask(this.task.id);
      } catch (err) {
        return this.finish('failed', `cannot read the task after the session: ${errText(err)}`);
      }
      const handedOff = current.status === 'in_review' || current.status === 'done';
      let incomplete: string | null = null;
      if (handedOff) {
        this.prUrl ??= current.prs[0] ?? null;
        if (opts.pr === 'none') {
          const pushed = await this.deps.git
            .remoteHasBranch(opts.sandbox === 'docker' ? opts.root : this.wt, this.branch)
            .catch(() => false);
          if (pushed) return this.finish('in_review', null);
          incomplete = `the task is ${current.status} but origin has no branch ${this.branch}`;
        } else if (this.prUrl) {
          return this.finish('in_review', null);
        } else {
          incomplete = `the task is ${current.status} but no pull request was opened`;
        }
      }
      const control = await this.ctx.refreshControl();
      if (control?.stopRequested) return this.finish('stopped', null);
      if (current.assignedAgentId !== this.slot.agentId && !handedOff) {
        return this.finish('failed', `the task is no longer held by ${this.slot.agentName}`);
      }
      const limit = this.usageLimit(end);
      if (limit) return this.finish('usage_limit', limit.error, { sleepUntil: limit.until });
      if (current.openQuestions > 0 && !handedOff) {
        const waited = await this.waitUntil(
          'waiting',
          async (ctl) => !ctl?.paused && (await this.api.getTask(this.task.id)).openQuestions === 0,
        );
        if (waited !== 'ok') return this.finish(waited, null);
        next = { prompt: RESUME_ANSWERED, resume: true };
        continue;
      }
      if (control?.paused) {
        const waited = await this.waitUntil('paused', async (ctl) => !ctl?.paused);
        if (waited !== 'ok') return this.finish(waited, null);
        next = { prompt: RESUME_UNPAUSED, resume: true };
        continue;
      }
      if (!nudged) {
        const ahead = await this.aheadCount().catch(() => 0);
        if (ahead > 0 || incomplete) {
          nudged = true;
          this.log(`${ahead} commit(s) ahead but not handed off: one nudge`);
          next = { prompt: this.nudgeText(), resume: true };
          continue;
        }
      }
      return this.finish('failed', incomplete ?? this.failure(end));
    }
  }

  private gitObjects(): string {
    return this.ctx.gitObjects ?? path.join(this.ctx.opts.root, '.git', 'objects');
  }

  /** Commits ahead of `origin/<base>`: on the host, or (docker) in a throwaway container: the host never runs git in the clone. */
  private async aheadCount(): Promise<number> {
    const { opts } = this.ctx;
    if (opts.sandbox !== 'docker') return this.deps.git.aheadCount(this.wt, opts.base);
    const cmd = buildDockerRun({
      opts,
      taskId: this.task.id,
      attempt: this.attempt,
      n: ++this.sandboxN,
      worktree: this.wt,
      ...sandboxIds(this.deps),
      sandboxDir: this.sbDir,
      gitObjects: this.gitObjects(),
      hostEnv: this.deps.env,
      command: ['git', 'rev-list', '--count', `origin/${opts.base}..HEAD`],
      kind: 'ahead',
    });
    try {
      const res = await this.deps.exec(opts.dockerBin, cmd.args, { cwd: this.wt, env: cmd.env, timeoutMs: 60_000 });
      return res.code === 0 ? Number(res.stdout.trim()) || 0 : 0;
    } finally {
      await removeContainer(this.deps.exec, opts.dockerBin, cmd.name, this.deps.env);
    }
  }

  /** `--setup` on the host, or in a container (`docker run ... sh -c <setup>`) in docker mode. */
  private async runSetup(setup: string): Promise<ExecResult> {
    const { opts } = this.ctx;
    if (opts.sandbox !== 'docker') {
      return this.deps.exec('sh', ['-c', setup], {
        cwd: this.wt,
        env: this.deps.env,
        timeoutMs: this.config.setupTimeoutMs,
      });
    }
    const cmd = buildDockerRun({
      opts,
      taskId: this.task.id,
      attempt: this.attempt,
      n: 0,
      worktree: this.wt,
      ...sandboxIds(this.deps),
      sandboxDir: this.sbDir,
      gitObjects: this.gitObjects(),
      hostEnv: this.deps.env,
      ghToken: this.ctx.ghToken,
      command: ['sh', '-c', setup],
      kind: 'setup',
    });
    try {
      return await this.deps.exec(opts.dockerBin, cmd.args, {
        cwd: this.wt,
        env: cmd.env,
        timeoutMs: this.config.setupTimeoutMs,
      });
    } finally {
      await removeContainer(this.deps.exec, opts.dockerBin, cmd.name, this.deps.env);
    }
  }

  private nudgeText(): string {
    return this.ctx.opts.pr === 'none'
      ? `Finish now: commit, push the branch (git push -u origin ${this.branch}) and set the task in_review with summary and dodConfirmed.`
      : `Finish now: commit, push the branch (git push -u origin ${this.branch}), open the PR (gh pr create --base ${this.ctx.opts.base}, [awm:${this.task.id}] in the title) and set the task in_review with summary and dodConfirmed.`;
  }

  private async previousError(): Promise<string | null> {
    try {
      const runs = await this.api.runsOf(this.task.id);
      return runs.find((r) => r.id !== this.run_.id && r.error && r.outcome && isCounted(r.outcome))?.error ?? null;
    } catch (err) {
      this.log(`cannot read earlier runs: ${errText(err)}`);
      return null;
    }
  }

  /** Error text of a session that ended without handing the task off. */
  private failure(end: SessionEnd): string {
    if (end.error) return end.error;
    const r = end.result;
    if (r?.isError) return clip(`claude ${r.subtype ?? 'error'}: ${r.text || tail(end.stderr) || 'no output'}`);
    if (end.code !== 0 && end.code !== null)
      return clip(`claude exited with code ${end.code}: ${tail(end.stderr) || r?.text || 'no output'}`);
    if (!r) return clip(`claude exited without a result${end.stderr ? `: ${tail(end.stderr)}` : ''}`);
    return clip(
      `the session ended without setting the task in_review${r.text ? `: ${r.text.trim().slice(0, 500)}` : ''}`,
    );
  }

  private usageLimit(end: SessionEnd): { error: string; until: Date } | null {
    const texts = [end.result?.isError || !end.result ? (end.result?.text ?? '') : '', end.stderr];
    const hit = texts.find((t) => USAGE_LIMIT_RE.test(t));
    if (!hit) return null;
    const now = this.deps.clock();
    const until = parseUsageReset(hit, now) ?? new Date(now.getTime() + this.config.usageLimitWaitMs);
    return { error: clip(`usage limit: ${tail(hit, 3)}`), until };
  }

  /**
   * Phase `waiting` / `paused` with the clocks stopped: polls until `done(control)` holds. A stop request or a
   * shutdown signal ends the wait.
   */
  private async waitUntil(
    phase: 'waiting' | 'paused',
    done: (ctl: AgentControl | null) => Promise<boolean>,
  ): Promise<'ok' | 'stopped' | 'interrupted'> {
    await this.setPhase(phase);
    this.log(phase === 'waiting' ? 'waiting for an answer on the board' : 'paused from the board');
    const pollMs = this.config.waitPollMs ?? this.ctx.opts.pollSec * 1000;
    for (;;) {
      await this.deps.sleep(pollMs, this.ctx.signal);
      if (this.ctx.signal.aborted) return 'interrupted';
      const ctl = await this.ctx.refreshControl();
      if (ctl?.stopRequested) return 'stopped';
      try {
        if (await done(ctl)) break;
      } catch (err) {
        this.log(`${phase}: ${errText(err)}`);
      }
    }
    await this.setPhase('agent');
    return 'ok';
  }

  private openLog(): WriteStream | null {
    try {
      mkdirSync(path.dirname(this.logPath), { recursive: true });
      const stream = createWriteStream(this.logPath, { flags: 'a' });
      stream.on('error', (err) => this.log(`log ${this.logPath}: ${errText(err)}`));
      return stream;
    } catch (err) {
      this.log(`cannot open the log ${this.logPath}: ${errText(err)}`);
      return null;
    }
  }

  private onEvent(ev: StreamEvent, progress: () => void, wait: (waiting: boolean) => void): void {
    switch (ev.type) {
      case 'progress':
        progress();
        break;
      case 'wait':
        wait(ev.waiting);
        break;
      case 'phase':
        if (ev.prUrl) this.prUrl = ev.prUrl;
        if (this.phase !== 'paused' && this.phase !== 'waiting')
          void this.setPhase(ev.phase, ev.prUrl ? { prUrl: ev.prUrl } : {});
        else if (ev.prUrl) void this.patchRun({ prUrl: ev.prUrl }, 'prUrl');
        break;
      case 'gatesRejected':
        void this.note(`Worker ${this.slot.agentName}: gates rejected push: ${ev.excerpt}`);
        break;
      case 'result':
        if (ev.result.costUsd !== null) {
          this.costUsd += ev.result.costUsd;
          this.sawCost = true;
        }
        if (ev.result.turns !== null) this.turns += ev.result.turns;
        break;
    }
  }

  /** One `claude` invocation, until it exits or is killed (timeout, stop, shutdown). */
  private session(prompt: string, system: string, resume: boolean): Promise<SessionEnd> {
    const { opts } = this.ctx;
    const { deps } = this;
    const docker = opts.sandbox === 'docker';
    // In the container the plugin sits at the same absolute path; resolve the installed one now so it can be mounted.
    const pluginDir = docker ? (resolvePluginDir(opts, deps) ?? undefined) : opts.pluginDir;
    const args = claudeArgs(docker ? { ...opts, pluginDir } : opts, {
      prompt,
      system,
      sessionId: this.sessionId,
      resume,
    });
    const env: Record<string, string | undefined> = {
      ...deps.env,
      // The compound credential `<agentId>.<secret>` (CONTRACT "Agent credentials"): the session passes it as its agentId.
      AWM_AGENT_ID: this.slot.agentSecret
        ? agentCredentialOf(this.slot.agentId, this.slot.agentSecret)
        : this.slot.agentId,
      ...(this.slot.agentSecret ? { AWM_AGENT_SECRET: this.slot.agentSecret } : {}),
      AWM_PROJECT_ID: this.slot.projectId,
      AWM_AGENT_NAME: this.slot.agentName,
      AWM_URL: this.api.baseUrl,
      // the plugin's .mcp.json reads it, so the session's MCP tools hit the same board as the worker
      AWM_MCP_URL: `${this.api.baseUrl}/mcp`,
      AWM_WORKER_RUN: this.run_.id,
      AWM_TASK_ID: this.task.id,
    };
    if (this.api.token) env.AWM_TOKEN = this.api.token;
    // `--gh-bin /some/dir/gh`: the session runs plain `gh`, so its directory goes first on PATH.
    if (path.isAbsolute(opts.ghBin)) env.PATH = `${path.dirname(opts.ghBin)}${path.delimiter}${env.PATH ?? ''}`;
    // The child is a top-level session of its own, even when the worker itself was started from a Claude session.
    delete env.CLAUDECODE;
    let spawnCmd = opts.claudeBin;
    let spawnArgs = args;
    let spawnEnv: Record<string, string | undefined> = env;
    let container: string | null = null;
    if (docker) {
      // The image's own claude runs inside; `claudeBin` and the host PATH are irrelevant there.
      const built = buildDockerRun({
        opts,
        taskId: this.task.id,
        attempt: this.attempt,
        n: ++this.sandboxN,
        worktree: this.wt,
        ...sandboxIds(deps),
        sandboxDir: this.sbDir,
        gitObjects: this.gitObjects(),
        hostEnv: deps.env,
        runnerEnv: env,
        ghToken: this.ctx.ghToken,
        pluginDir,
        command: ['claude', ...args],
        kind: 'session',
      });
      spawnCmd = opts.dockerBin;
      spawnArgs = built.args;
      spawnEnv = built.env;
      container = built.name;
    }
    this.log(
      `${resume ? 'resuming' : 'starting'} claude session ${this.sessionId}${resume ? `: ${prompt.slice(0, 80)}` : ''}`,
    );

    const ended = new Promise<SessionEnd>((resolve) => {
      const tracker = new StreamTracker();
      const logStream = this.openLog();
      let stderr = '';
      let settled = false;
      let killed: { kind: SessionEnd['kind']; error: string | null } | null = null;
      const exited = new AbortController();
      let idleMs = 0;
      let lastTick = this.now();
      let phaseBeforePause: WorkerPhase = this.phase === 'paused' || this.phase === 'waiting' ? 'agent' : this.phase;
      /** Inside `wait_for_answer`: phase `waiting`, the clocks stopped. */
      let waitingInSession = false;
      let child: ChildProcess;

      const cleanup: Array<() => void> = [];
      const settle = (code: number | null, spawnError: string | null = null) => {
        if (settled) return;
        settled = true;
        exited.abort();
        for (const fn of cleanup) fn();
        logStream?.end();
        resolve({
          kind: killed?.kind ?? 'exited',
          code,
          stderr,
          error: killed?.error ?? spawnError,
          result: tracker.result,
        });
      };

      try {
        child = deps.spawn(spawnCmd, spawnArgs, {
          cwd: this.wt,
          env: spawnEnv as NodeJS.ProcessEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        settle(null, `cannot start ${spawnCmd}: ${errText(err)}`);
        return;
      }

      const kill = (kind: SessionEnd['kind'], error: string | null) => {
        if (killed || settled) return;
        killed = { kind, error };
        this.log(`stopping the claude session (${error ?? kind})`);
        signalChild(child, 'SIGTERM');
        void deps.sleep(this.config.killGraceMs, exited.signal).then(() => {
          if (!settled) signalChild(child, 'SIGKILL');
        });
      };

      const onAbort = () => kill('interrupted', 'worker shut down');
      if (this.ctx.signal.aborted) onAbort();
      else {
        this.ctx.signal.addEventListener('abort', onAbort, { once: true });
        cleanup.push(() => this.ctx.signal.removeEventListener('abort', onAbort));
      }

      const stepMs = opts.stepTimeoutMin * 60_000;
      const runMs = opts.runTimeoutMin * 60_000;
      const tick = () => {
        if (settled || killed) return;
        const now = this.now();
        const delta = Math.max(0, now - lastTick);
        lastTick = now;
        const ctl = this.ctx.control();
        if (ctl?.stopRequested) {
          kill('stopped', `stop requested from the board${ctl.stopReason ? `: ${ctl.stopReason}` : ''}`);
          return;
        }
        if (ctl?.paused) {
          if (this.phase !== 'paused') {
            if (this.phase !== 'waiting') phaseBeforePause = this.phase;
            void this.setPhase('paused');
          }
          return;
        }
        if (this.phase === 'paused') void this.setPhase(waitingInSession ? 'waiting' : phaseBeforePause);
        if (waitingInSession) return;
        this.activeMs += delta;
        idleMs += delta;
        if (idleMs >= stepMs) kill('timeout', `step timeout: no progress for ${opts.stepTimeoutMin} min`);
        else if (this.activeMs >= runMs) kill('timeout', `run timeout: ${opts.runTimeoutMin} min of work`);
      };
      cleanup.push(deps.every(this.config.tickMs, tick));

      const progress = () => {
        idleMs = 0;
      };
      const wait = (waiting: boolean) => {
        if (waiting === waitingInSession) return;
        waitingInSession = waiting;
        idleMs = 0;
        lastTick = this.now();
        if (this.phase === 'paused') return;
        if (waiting) {
          phaseBeforePause = this.phase;
          void this.setPhase('waiting');
        } else void this.setPhase(phaseBeforePause);
      };
      if (child.stdout) {
        const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
        rl.on('line', (line) => {
          logStream?.write(`${line}\n`);
          const now = this.now();
          if (now - this.lastOutputPatch >= this.config.outputThrottleMs) {
            this.lastOutputPatch = now;
            void this.patchRun({ lastOutputAt: new Date(now).toISOString() }, 'lastOutputAt');
          }
          for (const ev of tracker.feed(line)) this.onEvent(ev, progress, wait);
        });
      }
      child.stderr?.setEncoding('utf8').on('data', (d: string) => {
        stderr = (stderr + d).slice(-20_000);
      });
      // Without a pid the spawn itself failed (missing binary); a later error (a failed kill) is only logged.
      child.on('error', (err) => {
        if (child.pid === undefined) settle(null, `cannot start ${spawnCmd}: ${err.message}`);
        else this.log(`claude session: ${err.message}`);
      });
      child.on('close', (code) => settle(code));
    });
    if (container === null) return ended;
    // A SIGKILLed docker CLI can leave the container running: remove it after every session, killed or not.
    const name = container;
    return ended.then(async (end) => {
      await removeContainer(deps.exec, opts.dockerBin, name, deps.env);
      return end;
    });
  }

  /** 5. Finish the run and hand the task back (or keep it in review). */
  private async finish(
    outcome: WorkerOutcome,
    error: string | null,
    extra: { sleepUntil?: Date } = {},
  ): Promise<RunTaskResult> {
    await this.writes;
    const { opts } = this.ctx;
    const escalate = isCounted(outcome) && this.attempt >= opts.maxAttempts;
    const patch: UpdateWorkerRunInput = { outcome };
    if (outcome === 'in_review') patch.phase = 'review';
    // Only when a session ran in this run; a killed session (timeout/interrupted/stopped) has no meaningful code.
    if (this.lastEnd) patch.exitCode = this.lastEnd.kind === 'exited' ? this.lastEnd.code : null;
    if (error) patch.error = clip(error);
    if (this.prUrl) patch.prUrl = this.prUrl;
    if (escalate) patch.escalated = true;
    await this.patchRun(patch, `finish (${outcome})`);

    const parts = [`Worker ${this.slot.agentName} attempt ${this.attempt}/${opts.maxAttempts}: **${outcome}**.`];
    if (this.prUrl) parts.push(`PR: ${this.prUrl}`);
    if (error) parts.push(`Error: ${clip(error, 500)}`);
    if (this.sawCost || this.turns)
      parts.push(`Cost: ${this.sawCost ? `$${this.costUsd.toFixed(2)}` : 'n/a'}, turns: ${this.turns}.`);
    if (this.sessionId) parts.push(`Log: \`${this.logPath}\``);
    await this.note(parts.join('\n'));

    let released = false;
    if (outcome !== 'in_review') {
      if (escalate) await this.escalate();
      try {
        await this.api.release(this.slot.agentId, this.task.id, this.releaseNote(outcome, error, escalate));
        released = true;
      } catch (err) {
        this.log(`release failed: ${errText(err)}`);
      }
    }
    if (outcome === 'stopped') {
      try {
        await this.api.stopAck(this.slot.agentId, released ? [this.task.id] : []);
      } catch (err) {
        this.log(`stop-ack failed: ${errText(err)}`);
      }
    }
    if (!escalate) {
      try {
        if (opts.sandbox === 'docker') await this.deps.git.removeClone(opts.root, this.wt);
        else await this.deps.git.removeWorktree(opts.root, this.wt);
      } catch (err) {
        this.log(`cannot remove the worktree ${this.wt}: ${errText(err)}`);
      }
      if (opts.sandbox === 'docker') removeSandboxDir(this.sbDir);
    }
    return {
      outcome,
      runId: this.run_.id,
      prUrl: this.prUrl,
      error,
      ...(outcome === 'stopped' ? { exitWorker: true } : {}),
      ...(extra.sleepUntil ? { sleepUntil: extra.sleepUntil } : {}),
    };
  }

  private releaseNote(outcome: WorkerOutcome, error: string | null, escalated: boolean): string {
    const who = `awm worker ${this.slot.agentName}`;
    if (outcome === 'interrupted') return `${who}: worker shut down; requeued`;
    if (outcome === 'stopped') {
      const reason = this.ctx.control()?.stopReason;
      return `${who}: stopped from the board${reason ? `: ${reason}` : ''}`;
    }
    if (outcome === 'usage_limit') return `${who}: usage limit reached; requeued (not counted as an attempt)`;
    if (escalated) return `${who}: escalated after ${this.attempt} attempts; blocked for a human`;
    return `${who}: attempt ${this.attempt}/${this.ctx.opts.maxAttempts} ${outcome}${error ? `: ${clip(error, 300)}` : ''}; requeued`;
  }

  /** The last allowed attempt failed: block the task, list the errors, keep the worktree. */
  private async escalate(): Promise<void> {
    try {
      await this.api.updateTask(this.slot.agentId, this.task.id, { status: 'blocked' });
    } catch (err) {
      this.log(`cannot block the task: ${errText(err)}`);
    }
    let runs: WorkerRun[] = [];
    try {
      runs = (await this.api.runsOf(this.task.id))
        .filter((r) => r.outcome && isCounted(r.outcome))
        .slice(0, this.attempt);
    } catch (err) {
      this.log(`cannot read the runs: ${errText(err)}`);
    }
    const lines = runs
      .slice()
      .reverse()
      .map((r) => `- attempt ${r.attempt} (${r.outcome}): ${clip(r.error ?? 'no error recorded', 300)}`);
    await this.note(
      [
        `**Escalated:** awm worker gave up after ${this.attempt} attempt${this.attempt === 1 ? '' : 's'}; the task is blocked for a human.`,
        ...(lines.length ? ['', ...lines] : []),
        '',
        `Worktree of the last attempt kept for debugging: \`${this.wt}\` (branch \`${this.branch}\`).`,
      ].join('\n'),
    );
  }
}
