/**
 * Git side of `awm worker`: one worktree per task under `<root>/.claude/worktrees/awm-worker-<taskId>` (the plugin's
 * link normaliser already maps paths there), branch `awm/<task key ?? id>` (`-<attempt>` from the second attempt).
 * All commands of one process go through a mutex: slots share the main checkout's `.git`, and concurrent
 * `worktree add` / `fetch` calls race on its lock files.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { ExecFn, ExecResult } from './types.js';

export const WORKTREE_DIR = path.join('.claude', 'worktrees');
export const WORKTREE_PREFIX = 'awm-worker-';

export function worktreePath(root: string, taskId: string): string {
  return path.join(root, WORKTREE_DIR, `${WORKTREE_PREFIX}${taskId}`);
}

/** Task id of a worker worktree path, else null. */
export function worktreeTaskId(root: string, worktree: string): string | null {
  const dir = path.join(root, WORKTREE_DIR);
  if (path.dirname(path.resolve(worktree)) !== path.resolve(dir)) return null;
  const name = path.basename(worktree);
  return name.startsWith(WORKTREE_PREFIX) && name.length > WORKTREE_PREFIX.length
    ? name.slice(WORKTREE_PREFIX.length)
    : null;
}

export function branchName(task: { id: string; key?: string | null }, attempt: number): string {
  const base = `awm/${task.key || task.id}`;
  return attempt > 1 ? `${base}-${attempt}` : base;
}

/** Serialises async sections (FIFO). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly result: ExecResult,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export interface WorktreeInfo {
  path: string;
  /** `refs/heads/...` stripped; null = detached. */
  branch: string | null;
}

export interface WorkerGit {
  /** True when `dir` is inside a git work tree. */
  isRepo(dir: string): Promise<boolean>;
  /** Object database of the repo `dir` belongs to (`<git common dir>/objects`, also for a linked worktree); null = not a repo or no such dir. */
  objectsDir(dir: string): Promise<string | null>;
  hasRemote(dir: string, remote: string): Promise<boolean>;
  /** `git remote get-url origin` of `dir`; '' when there is none or git fails. */
  originUrl(dir: string): Promise<string>;
  /** Whether `origin` has `branch` (asks the remote: `git ls-remote`). */
  remoteHasBranch(dir: string, branch: string): Promise<boolean>;
  /** `git fetch origin <base>`, then a fresh worktree on `branch` at `origin/<base>` (an old worktree at `wtPath` is removed first). */
  addWorktree(root: string, wtPath: string, branch: string, base: string): Promise<void>;
  /** `git worktree remove --force` (no-op when it is not a worktree any more), then prune. */
  removeWorktree(root: string, wtPath: string): Promise<void>;
  /**
   * Docker sandbox: `git fetch origin <base>` in `root`, then a `git clone --shared --no-checkout` of `root` at `wtPath`
   * with origin set to root's origin, `refs/remotes/origin/<base>` at root's fetched sha and `branch` checked out
   * there. An old worktree / directory at `wtPath` is removed first. The clone's `.git` is the container's afterwards.
   */
  addClone(root: string, wtPath: string, branch: string, base: string): Promise<void>;
  /** Removes a clone made by `addClone` (`worktree remove` first when `wtPath` happens to be a registered worktree), then `rm -rf`. */
  removeClone(root: string, wtPath: string): Promise<void>;
  /** Directories `<root>/.claude/worktrees/awm-worker-*` (registered worktrees or not). */
  listWorkerDirs(root: string): Promise<string[]>;
  prune(root: string): Promise<void>;
  listWorktrees(root: string): Promise<WorktreeInfo[]>;
  /** Commits on HEAD of `dir` that `origin/<base>` does not have. */
  aheadCount(dir: string, base: string): Promise<number>;
}

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' };
const GIT_TIMEOUT_MS = 5 * 60_000;

/** `git worktree list --porcelain` -> entries. */
export function parseWorktreeList(text: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length), branch: null };
      out.push(cur);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  return out;
}

export function createGit(
  exec: ExecFn,
  env: Record<string, string | undefined> = process.env,
  gitBin = 'git',
): WorkerGit {
  const mutex = new Mutex();
  const raw = (cwd: string, args: string[]) =>
    mutex.run(() => exec(gitBin, args, { cwd, env: { ...env, ...GIT_ENV }, timeoutMs: GIT_TIMEOUT_MS }));
  const run = async (cwd: string, args: string[]): Promise<string> => {
    const res = await raw(cwd, args);
    if (res.code !== 0) {
      const why = (res.stderr || res.stdout).trim().split('\n').slice(-3).join(' ');
      throw new GitError(
        `git ${args.join(' ')} failed${res.code === null ? '' : ` (exit ${res.code})`}: ${why || 'no output'}`,
        res,
      );
    }
    return res.stdout;
  };
  const isWorktree = async (root: string, wtPath: string) => {
    const want = path.resolve(wtPath);
    return parseWorktreeList(await run(root, ['worktree', 'list', '--porcelain'])).some(
      (w) => path.resolve(w.path) === want,
    );
  };

  const git: WorkerGit = {
    isRepo: async (dir) => (await raw(dir, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true',
    objectsDir: async (dir) => {
      const res = await raw(dir, ['rev-parse', '--git-common-dir']);
      const common = res.code === 0 ? res.stdout.trim() : '';
      if (!common) return null;
      const objects = path.join(path.resolve(dir, common), 'objects');
      return existsSync(objects) ? objects : null;
    },
    hasRemote: async (dir, remote) => (await raw(dir, ['remote', 'get-url', remote])).code === 0,
    originUrl: async (dir) => {
      const res = await raw(dir, ['remote', 'get-url', 'origin']);
      return res.code === 0 ? res.stdout.trim() : '';
    },
    remoteHasBranch: async (dir, branch) => {
      const res = await raw(dir, ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`]);
      if (res.code === 0) return true;
      if (res.code === 2) return false;
      throw new GitError(
        `git ls-remote origin failed: ${(res.stderr || res.stdout).trim() || `exit ${res.code}`}`,
        res,
      );
    },
    addWorktree: async (root, wtPath, branch, base) => {
      await run(root, ['fetch', '--quiet', 'origin', base]);
      if (await isWorktree(root, wtPath)) await run(root, ['worktree', 'remove', '--force', wtPath]);
      await run(root, ['worktree', 'prune']);
      await run(root, ['worktree', 'add', '--no-track', '-B', branch, wtPath, `origin/${base}`]);
    },
    addClone: async (root, wtPath, branch, base) => {
      await run(root, ['fetch', '--quiet', 'origin', base]);
      if (await isWorktree(root, wtPath)) await run(root, ['worktree', 'remove', '--force', wtPath]);
      await run(root, ['worktree', 'prune']);
      rmSync(wtPath, { recursive: true, force: true });
      mkdirSync(path.dirname(wtPath), { recursive: true });
      const sha = (await run(root, ['rev-parse', `refs/remotes/origin/${base}`])).trim();
      const origin = (await raw(root, ['remote', 'get-url', 'origin'])).stdout.trim();
      await run(root, ['clone', '--shared', '--no-checkout', '--quiet', root, wtPath]);
      if (origin) await run(wtPath, ['remote', 'set-url', 'origin', origin]);
      await run(wtPath, ['update-ref', `refs/remotes/origin/${base}`, sha]);
      await run(wtPath, ['checkout', '--quiet', '--no-track', '-B', branch, `refs/remotes/origin/${base}`]);
    },
    removeClone: async (root, wtPath) => {
      if (await isWorktree(root, wtPath)) await run(root, ['worktree', 'remove', '--force', wtPath]);
      rmSync(wtPath, { recursive: true, force: true });
      await run(root, ['worktree', 'prune']);
    },
    listWorkerDirs: async (root) => {
      const dir = path.join(root, WORKTREE_DIR);
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter(
            (e) => e.isDirectory() && e.name.startsWith(WORKTREE_PREFIX) && e.name.length > WORKTREE_PREFIX.length,
          )
          .map((e) => path.join(dir, e.name));
      } catch {
        return [];
      }
    },
    removeWorktree: async (root, wtPath) => {
      if (await isWorktree(root, wtPath)) await run(root, ['worktree', 'remove', '--force', wtPath]);
      await run(root, ['worktree', 'prune']);
    },
    prune: async (root) => {
      await run(root, ['worktree', 'prune']);
    },
    listWorktrees: async (root) => parseWorktreeList(await run(root, ['worktree', 'list', '--porcelain'])),
    aheadCount: async (dir, base) =>
      Number((await run(dir, ['rev-list', '--count', `origin/${base}..HEAD`])).trim()) || 0,
  };
  return git;
}
