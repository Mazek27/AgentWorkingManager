/**
 * Shared types of `awm worker` (CONTRACT "Workers", task plan.md §3): the parsed options, the injectable
 * dependencies and the `runTask` seam between the slot loop (`loop.ts`) and the Claude runner (`runner.ts`).
 */
import type { spawn as nodeSpawn } from 'node:child_process';
import type { AgentControl, TaskDetail, WorkerOutcome } from '@awm/shared';
import type { WorkerApi } from './api.js';
import type { WorkerGit } from './git.js';

/** `--permission-mode` values Claude Code accepts; the worker default is `auto` (WORKER_DEFAULTS). */
export const PERMISSION_MODES = ['auto', 'acceptEdits', 'default', 'plan', 'dontAsk', 'bypassPermissions'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PR_MODES = ['github', 'none'] as const;
export type PrMode = (typeof PR_MODES)[number];

/** Tools the headless run never gets, whatever the permission mode: a worker stops at in_review. */
export const DEFAULT_DISALLOWED_TOOLS = ['Bash(gh pr merge:*)', 'Bash(node scripts/deploy.mjs:*)'] as const;

/** Where the headless Claude run (and `--setup`) executes: on the host, or in a disposable docker container. */
export const SANDBOX_MODES = ['none', 'docker'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export const DEFAULT_SANDBOX_IMAGE = 'awm-worker:local';

export const DEFAULT_BASE_BRANCH = 'main';
export const DEFAULT_MAX_TURNS = 200;

/** The effective options of one `awm worker` process (`parseWorkerOptions`: flags > `.claude/awm.json` `worker` > defaults). */
export interface WorkerOptions {
  /** Project id or name (`--project`, else `.claude/awm.json`, else `AWM_PROJECT`); undefined = resolve by `root`. */
  project: string | undefined;
  /** Marker label name. */
  label: string;
  /** Absolute path of the repository (main checkout) the worktrees branch from. */
  root: string;
  base: string;
  concurrency: number;
  model: string | undefined;
  permissionMode: PermissionMode;
  /** Passed as `--allowedTools` (empty = none passed). */
  allowedTools: string[];
  /** Passed as `--disallowedTools`. */
  disallowedTools: string[];
  maxTurns: number;
  maxBudgetUsd: number | undefined;
  maxAttempts: number;
  stepTimeoutMin: number;
  runTimeoutMin: number;
  pollSec: number;
  pr: PrMode;
  /** Shell command run in a fresh worktree before the agent starts. */
  setup: string | undefined;
  pluginDir: string | undefined;
  claudeBin: string;
  ghBin: string;
  /** `docker`: claude and `--setup` run in a container (`sandbox.ts`); `none` (default) = on the host. */
  sandbox: SandboxMode;
  sandboxImage: string;
  /** `--network` of the container (undefined = docker's default bridge). */
  sandboxNetwork: string | undefined;
  /** Egress proxy URL set as HTTP(S)_PROXY in the container. */
  sandboxProxy: string | undefined;
  dockerBin: string;
  once: boolean;
  dryRun: boolean;
  setReviewGate: boolean;
}

/** Result of a finished child process (`exec`). `code` null = it could not start (stderr holds why) or was killed. */
export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Text written to stdin (then closed). */
  input?: string;
}

/** Runs a command to completion; never rejects on a non-zero exit or a missing binary. */
export type ExecFn = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** One slot of the worker: its own board agent `worker-<host>-<slot>`. */
export interface Slot {
  slot: number;
  agentId: string;
  agentName: string;
  projectId: string;
  /** Id of the marker label. */
  labelId: string;
  /** The slot agent's secret (CONTRACT "Agent credentials"), in memory only; absent = none issued to this process. */
  agentSecret?: string;
}

/** What `runTask` gets besides the slot and the task. */
export interface RunTaskContext {
  opts: WorkerOptions;
  deps: WorkerDeps;
  project: { id: string; name: string };
  /** Aborted on SIGTERM / SIGINT: the runner stops its child and finishes the run as `interrupted`. */
  signal: AbortSignal;
  /** The slot agent's last known pause / stop state (heartbeat answer; null = none / older server). */
  control: () => AgentControl | null;
  /** Heartbeats now and returns the fresh state. */
  refreshControl: () => Promise<AgentControl | null>;
  /** The task was taken over from a stale agent: the prompt starts with `/awm:awm-resume --recover`. */
  recover?: boolean;
  /** Docker sandbox only: the GitHub token resolved once at startup (preflight), injected as GH_TOKEN. */
  ghToken?: string;
  /** Docker sandbox only: the host repo's object database, resolved once at startup (preflight). */
  gitObjects?: string;
}

/** How one task run ended, as seen by the slot loop. */
export interface RunTaskResult {
  outcome: WorkerOutcome;
  runId?: string;
  prUrl?: string | null;
  error?: string | null;
  /** The whole worker should wind down (e.g. a stop request was acknowledged); other slots finish their task first. */
  exitWorker?: boolean;
  /** The slot sleeps until then before polling again (a usage limit). */
  sleepUntil?: Date;
}

/** Runs one claimed task to its outcome (step 5, `runner.ts`). The task is claimed by `slot.agentId`. */
export type RunTask = (slot: Slot, task: TaskDetail, ctx: RunTaskContext) => Promise<RunTaskResult>;

/** Everything the worker touches outside its own logic; `defaultWorkerDeps()` wires it to the process. */
export interface WorkerDeps {
  api: WorkerApi;
  git: WorkerGit;
  /** Run a command to completion (preflight checks, `--setup`). */
  exec: ExecFn;
  /** Raw spawn for the long-running Claude child (the runner). */
  spawn: typeof nodeSpawn;
  clock: () => Date;
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Repeats `fn` every `ms` until the returned function is called (heartbeats). */
  every: (ms: number, fn: () => void) => () => void;
  /** Progress lines (stderr). */
  log: (line: string) => void;
  /** Command output (stdout: `--dry-run`). */
  out: (text: string) => void;
  runTask: RunTask;
  env: Record<string, string | undefined>;
  host: string;
  pid: number;
  version: string;
  homedir: string;
  /** uid / gid the sandbox container runs as (the worker's own); undefined = `process.getuid()` / `getgid()`. */
  ids?: () => { uid: number; gid: number };
  /** File reads for the preflight (plugin registry, plugin dir). */
  fs: { exists: (p: string) => boolean; readText: (p: string) => string | null };
  /** Subscribes to SIGTERM / SIGINT; returns the unsubscribe. */
  onSignal: (handler: (signal: NodeJS.Signals) => void) => () => void;
  /** Hard exit (a second signal). */
  exit: (code: number) => void;
}
