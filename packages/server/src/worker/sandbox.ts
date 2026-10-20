/**
 * The docker sandbox of `awm worker` (`--sandbox docker`): builds the `docker run` command line for one claude session
 * or one `--setup` run, and manages the per-task sandbox directory. Only what runs model-chosen commands moves into
 * the container; the worker itself (board API, git worktree handling, preflight) stays on the host.
 *
 * The task checkout is a `git clone --shared` (see `WorkerGit.addClone`), not a worktree: the container owns the
 * clone's `.git`, reads the repo's object database (`<git common dir>/objects`, alternates; `--root` may be a linked worktree) read-only and has no write access to the host repo.
 *
 * Secrets never appear in argv: they are passed as `-e NAME` and their values live in the docker CLI's environment
 * (`SandboxCommand.env`). Only an allowlist reaches the container, never the whole host environment.
 */
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { installedPluginsPath } from './preflight.js';
import { installedPluginDir } from './prompt.js';
import type { ExecFn, WorkerDeps, WorkerOptions } from './types.js';

export const SANDBOX_HOME = '/home/awm';
export const HOST_GATEWAY = 'host.docker.internal';
export const SANDBOX_LABEL = 'awm.worker.task';
export const PIDS_LIMIT = 4096;

/** The non-secret variables the runner sets for the session (values built by the runner; URLs are rewritten here). */
export const RUNNER_ENV_KEYS = [
  'AWM_AGENT_ID',
  'AWM_PROJECT_ID',
  'AWM_AGENT_NAME',
  'AWM_URL',
  'AWM_MCP_URL',
  'AWM_WORKER_RUN',
  'AWM_TASK_ID',
] as const;

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;

export interface SandboxCommand {
  /** Container name (`awm-worker-<taskId>-<attempt>-<n>`). */
  name: string;
  /** Arguments for the docker binary (starting with `run`). */
  args: string[];
  /** Environment of the docker CLI process: the host env plus the secret values named by `-e NAME`. */
  env: Record<string, string | undefined>;
}

export interface SandboxRunInput {
  opts: Pick<WorkerOptions, 'root' | 'sandboxImage' | 'sandboxNetwork' | 'sandboxProxy'>;
  taskId: string;
  attempt: number;
  /** Counter within the attempt (0 = the setup run, 1.. = claude sessions). */
  n: number;
  worktree: string;
  uid: number;
  gid: number;
  /** `$AWM_HOME/worker/sandbox/<taskId>` (see `sandboxDir`). */
  sandboxDir: string;
  /** Env of the docker CLI process on the host (never copied wholesale into the container). */
  hostEnv: Record<string, string | undefined>;
  /** Session variables of the runner (`RUNNER_ENV_KEYS` and `AWM_TOKEN`); ignored for a setup run. */
  runnerEnv?: Record<string, string | undefined>;
  ghToken?: string;
  /** The host repo's object database (`WorkerGit.objectsDir`), mounted read-only at the same path for the clone's alternates. */
  gitObjects: string;
  /** Session only: the plugin dir, mounted read-only at the same path. */
  pluginDir?: string;
  /** Command and arguments after the image name. */
  command: string[];
  /**
   * `session` gets the runner and Claude credentials and the plugin; `setup` only HOME, git, proxy and GH_TOKEN;
   * `ahead` (a throwaway `git rev-list`) gets no secrets, no proxy, `--network none`, the worktree read-only.
   */
  kind: 'session' | 'setup' | 'ahead';
}

export const containerName = (taskId: string, attempt: number, n: number): string =>
  `awm-worker-${taskId}-${attempt}-${n}`;

/** `$AWM_HOME/worker/sandbox/<taskId>` (AWM_HOME default `~/.awm`). */
export function sandboxDir(deps: Pick<WorkerDeps, 'env' | 'homedir'>, taskId: string): string {
  return path.join(deps.env.AWM_HOME || path.join(deps.homedir, '.awm'), 'worker', 'sandbox', taskId);
}

/** A localhost / 127.0.0.1 / [::1] host in a URL becomes `host.docker.internal`. */
export function rewriteLoopbackUrl(url: string): { url: string; rewritten: boolean } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { url, rewritten: false };
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return { url, rewritten: false };
  u.hostname = HOST_GATEWAY;
  const out = u.toString();
  // `URL#toString` adds a trailing slash to a bare origin; keep the caller's spelling.
  return { url: url.endsWith('/') || u.pathname !== '/' ? out : out.replace(/\/$/, ''), rewritten: true };
}

/** `GIT_CONFIG_COUNT/KEY_n/VALUE_n`: HTTPS credentials through `gh`, ssh remotes of GitHub rewritten to https. */
export function gitConfigEnv(): Record<string, string> {
  const entries: Array<[string, string]> = [
    ['credential.https://github.com.helper', '!gh auth git-credential'],
    ['url.https://github.com/.insteadOf', 'git@github.com:'],
    ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/** Builds the `docker run` command line and the docker CLI environment. Pure. */
export function buildDockerRun(input: SandboxRunInput): SandboxCommand {
  const { opts, taskId, hostEnv } = input;
  const name = containerName(taskId, input.attempt, input.n);
  const objects = input.gitObjects;
  const args = [
    'run',
    '--rm',
    '--init',
    '--name',
    name,
    '--label',
    `${SANDBOX_LABEL}=${taskId}`,
    '--user',
    `${input.uid}:${input.gid}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(PIDS_LIMIT),
  ];
  if (input.kind === 'ahead') args.push('--network', 'none');
  else if (opts.sandboxNetwork) args.push('--network', opts.sandboxNetwork);

  // Container environment: literals (non-secret) and `-e NAME` (secret; the value lives in the CLI env).
  const literal: Record<string, string> = { HOME: SANDBOX_HOME };
  const cliEnv: Record<string, string | undefined> = { ...hostEnv };
  const secretNames: string[] = [];
  const secret = (key: string, value: string | undefined) => {
    if (value === undefined || value === '') return;
    cliEnv[key] = value;
    secretNames.push(key);
  };
  let gateway = false;
  if (input.kind === 'session') {
    const runnerEnv = input.runnerEnv ?? {};
    for (const key of RUNNER_ENV_KEYS) {
      let value = runnerEnv[key];
      if (value === undefined) continue;
      if (key === 'AWM_URL' || key === 'AWM_MCP_URL') {
        const r = rewriteLoopbackUrl(value);
        value = r.url;
        gateway ||= r.rewritten;
      }
      literal[key] = value;
    }
    secret('AWM_TOKEN', runnerEnv.AWM_TOKEN);
    secret('ANTHROPIC_API_KEY', hostEnv.ANTHROPIC_API_KEY);
    secret('CLAUDE_CODE_OAUTH_TOKEN', hostEnv.CLAUDE_CODE_OAUTH_TOKEN);
  }
  if (input.kind !== 'ahead') {
    secret('GH_TOKEN', input.ghToken);
    Object.assign(literal, gitConfigEnv());
  }
  if (opts.sandboxProxy && input.kind !== 'ahead') {
    for (const key of PROXY_KEYS) secret(key, opts.sandboxProxy);
    literal.NO_PROXY = 'localhost,127.0.0.1';
    literal.no_proxy = 'localhost,127.0.0.1';
    literal.NODE_USE_ENV_PROXY = '1';
  }
  if (gateway) args.push('--add-host', `${HOST_GATEWAY}:host-gateway`);

  const mount = (src: string, dst: string, ro = false) => args.push('-v', `${src}:${dst}${ro ? ':ro' : ''}`);
  mount(input.worktree, input.worktree, input.kind === 'ahead');
  // The clone borrows its objects through alternates; the container can read them but never write to the host repo.
  mount(objects, objects, true);
  if (input.kind !== 'ahead') mount(path.join(input.sandboxDir, 'home'), SANDBOX_HOME);
  if (input.kind === 'session' && input.pluginDir) mount(input.pluginDir, input.pluginDir, true);
  args.push('-w', input.worktree);
  for (const [k, v] of Object.entries(literal)) args.push('-e', `${k}=${v}`);
  for (const k of secretNames) args.push('-e', k);
  args.push(opts.sandboxImage, ...input.command);
  return { name, args, env: cliEnv };
}

/** Creates the per-task sandbox dir with the container's HOME. */
export function prepareSandboxDir(dir: string): void {
  mkdirSync(path.join(dir, 'home'), { recursive: true });
}

/** Removes the per-task sandbox dir (best effort). */
export function removeSandboxDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // a leftover dir is harmless
  }
}

/** `docker rm -f <name>`, best effort: a SIGKILLed docker CLI may leave the container running. */
export async function removeContainer(
  exec: ExecFn,
  dockerBin: string,
  name: string,
  env?: Record<string, string | undefined>,
): Promise<void> {
  try {
    await exec(dockerBin, ['rm', '-f', name], { env, timeoutMs: 30_000 });
  } catch {
    // best effort
  }
}

/** The AWM plugin dir: `--plugin-dir`, else the installed `awm@awm` path; null when neither resolves. */
export function resolvePluginDir(
  opts: Pick<WorkerOptions, 'pluginDir'>,
  deps: Pick<WorkerDeps, 'fs' | 'env' | 'homedir'>,
): string | null {
  if (opts.pluginDir) return opts.pluginDir;
  return installedPluginDir(deps.fs.readText(installedPluginsPath(deps.env, deps.homedir)));
}

/** GH_TOKEN / GITHUB_TOKEN, else `gh auth token` on the host; undefined when there is none. */
export async function resolveGhToken(
  env: Record<string, string | undefined>,
  exec: ExecFn,
  ghBin: string,
): Promise<string | undefined> {
  const fromEnv = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const res = await exec(ghBin, ['auth', 'token'], { timeoutMs: 30_000 });
  const token = res.code === 0 ? res.stdout.trim() : '';
  return token || undefined;
}

/** uid / gid the container runs as. */
export function sandboxIds(deps: Pick<WorkerDeps, 'ids'>): { uid: number; gid: number } {
  if (deps.ids) return deps.ids();
  return { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
}
