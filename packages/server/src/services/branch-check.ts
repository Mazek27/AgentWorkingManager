import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { effectiveGithubRepo } from '@awm/shared';
import { type GitHubClient, GitHubError } from '../github/client.js';
import type { RateLimitPause } from '../github/rate-limit.js';
import { logger } from '../log.js';

// "Commit on the default branch" check for update_task done / in_review (CONTRACT "Branch warning"). It only ever
// produces a warning string: any error, timeout or missing repo gives `undefined`, never a failure.

/** Whole check is bounded to this many ms. */
export const BRANCH_CHECK_TIMEOUT_MS = 3000;
/** At most this many commits (the most recent ones) are checked. */
export const BRANCH_CHECK_MAX_COMMITS = 20;
/** The default branch of a repo is cached this long. */
export const DEFAULT_BRANCH_TTL_MS = 10 * 60_000;
const LISTED = 5;

export interface BranchCheckProject {
  githubRepo: string | null;
  repoUrl: string | null;
  rootPath: string | null;
}

export interface BranchCheckConfig {
  now?: () => number;
  timeoutMs?: number;
}

export type BranchCheckService = ReturnType<typeof createBranchCheckService>;

interface Verdict {
  branch: string;
  missing: string[];
}

/** The warning text for commits missing from `branch` (undefined when none). */
export function branchWarningText(missing: readonly string[], branch: string): string | undefined {
  if (missing.length === 0) return undefined;
  const shown = missing.slice(0, LISTED).map((s) => s.slice(0, 7));
  const more = missing.length > shown.length ? `, +${missing.length - shown.length} more` : '';
  return (
    `${missing.length} linked commit(s) not on the default branch ${branch}: ${shown.join(', ')}${more} ` +
    '(unpushed or unmerged). Push and merge them, or explain in add_note.'
  );
}

function git(root: string, args: string[], timeout: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    // root is client-supplied: neutralise config keys that run programs (fsmonitor, hooks, pager) and the system config.
    const hardened = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat'];
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    const opts = { timeout: Math.max(50, timeout), windowsHide: true, env };
    execFile('git', [...hardened, '-C', root, ...args], opts, (err, stdout) => {
      if (!err) return resolve({ code: 0, out: String(stdout).trim() });
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'number') return resolve({ code, out: '' });
      reject(err);
    });
  });
}

export function createBranchCheckService(
  deps: { projects: { get(id: string): BranchCheckProject | null } },
  client: GitHubClient,
  pause: RateLimitPause,
  config: BranchCheckConfig = {},
) {
  const clock = config.now ?? (() => Date.now());
  const budget = config.timeoutMs ?? BRANCH_CHECK_TIMEOUT_MS;
  const log = logger('branch-check');
  const branches = new Map<string, { branch: string; at: number }>();

  async function defaultBranch(repo: string): Promise<string> {
    const hit = branches.get(repo);
    if (hit && clock() - hit.at < DEFAULT_BRANCH_TTL_MS) return hit.branch;
    const branch = await client.getDefaultBranch(repo);
    branches.set(repo, { branch, at: clock() });
    return branch;
  }

  /** `null` = GitHub is not configured / disabled (use the local fallback); throws on any other failure. */
  async function viaGithub(repo: string, shas: string[]): Promise<Verdict | null> {
    if (pause.isPaused()) throw pause.error();
    let branch: string;
    try {
      branch = await defaultBranch(repo);
    } catch (err) {
      if (err instanceof GitHubError && (err.code === 'not_configured' || err.code === 'disabled')) return null;
      throw err;
    }
    const flags = await Promise.all(shas.map((sha) => client.isCommitOnBranch(repo, branch, sha)));
    return { branch, missing: shas.filter((_, i) => !flags[i]) };
  }

  async function viaGit(root: string, shas: string[], deadline: number): Promise<Verdict> {
    const left = () => deadline - clock();
    let ref: string | null = null;
    const head = await git(root, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], left());
    if (head.code === 0 && head.out) ref = head.out.replace(/^refs\/remotes\//, '');
    for (const cand of ref ? [ref] : ['origin/main', 'main']) {
      if ((await git(root, ['rev-parse', '--verify', '-q', `${cand}^{commit}`], left())).code === 0) {
        ref = cand;
        break;
      }
      ref = null;
    }
    if (!ref) throw new Error('no default branch ref');
    const missing: string[] = [];
    for (const sha of shas) {
      const r = await git(root, ['merge-base', '--is-ancestor', sha, ref], left());
      if (r.code === 1) missing.push(sha);
      else if (r.code !== 0) log.debug('branch check: git could not judge a commit', { sha, code: r.code });
    }
    return { branch: ref.replace(/^origin\//, ''), missing };
  }

  /** The warning for `commits` (task plus subtask commits, oldest first) of `projectId`, or undefined. */
  async function check(projectId: string, commits: readonly string[]): Promise<string | undefined> {
    try {
      const seen = new Set<string>();
      const shas: string[] = [];
      for (const c of commits) {
        const sha = c.trim().toLowerCase();
        if (/^[0-9a-f]{4,64}$/.test(sha) && !seen.has(sha)) {
          seen.add(sha);
          shas.push(sha);
        }
      }
      const recent = shas.slice(-BRANCH_CHECK_MAX_COMMITS);
      if (recent.length === 0) return undefined;
      const project = deps.projects.get(projectId);
      if (!project) return undefined;
      const deadline = clock() + budget;
      const work = (async (): Promise<Verdict | null> => {
        const repo = effectiveGithubRepo({ githubRepo: project.githubRepo, repoUrl: project.repoUrl });
        if (repo) {
          try {
            const r = await viaGithub(repo, recent);
            if (r) return r;
          } catch (err) {
            if (err instanceof GitHubError && err.code === 'rate_limit') pause.pause(err);
            throw err;
          }
        }
        if (project.rootPath && existsSync(project.rootPath)) return viaGit(project.rootPath, recent, deadline);
        return null;
      })();
      work.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budget);
      });
      const result = await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
      return result ? branchWarningText(result.missing, result.branch) : undefined;
    } catch (err) {
      log.debug('branch check skipped', { error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  return { check };
}
