import { execFile } from 'node:child_process';
import type { GithubStatus, PrChecks, PrState } from '@awm/shared';
import { UpstreamError } from '../errors.js';

// GitHub REST client (CONTRACT "GitHub integration"). No DB access. The token lives only in this closure:
// it is never written to the DB, logs, activity, error messages or responses.

export const GITHUB_API_URL = 'https://api.github.com';
export const GITHUB_TIMEOUT_MS = 10_000;
const GH_TOKEN_TIMEOUT_MS = 5_000;
const MESSAGE_MAX = 200;

export type UpstreamCode =
  | 'disabled'
  | 'not_configured'
  | 'auth'
  | 'rate_limit'
  | 'forbidden'
  | 'not_found'
  | 'gone'
  | 'pull_request'
  | 'invalid'
  | 'unreachable'
  | 'upstream';

/**
 * UpstreamError raised by the client, with a machine-readable `code` (per-issue vs fatal errors on import).
 */
export class GitHubError extends UpstreamError {
  constructor(
    message: string,
    readonly code: UpstreamCode,
    status: 502 | 503 = 502,
    /** `rate_limit` only: when GitHub accepts requests again (epoch ms), when it said so. */
    readonly retryAt: number | null = null,
  ) {
    super(message, status);
    this.name = 'GitHubError';
  }
}

/** An issue as AWM uses it (pull requests are filtered out by `listIssues`, rejected by `getIssue`). */
export interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels: string[];
  /** Issue page (`html_url`). */
  url: string;
  updatedAt: string;
  /** `owner/repo` as GitHub spells it (from `html_url`), else the requested repo. */
  repo: string;
}

/** A pull request as the PR-status cache uses it (CONTRACT "PR status"). */
export interface GhPullRequest {
  number: number;
  title: string;
  state: PrState;
  mergedAt: string | null;
  /** Head commit; its check runs and statuses give the CI result. */
  headSha: string;
  /** `ETag` of the response, sent back as `If-None-Match` on the next poll (a 304 costs no rate limit). */
  etag: string | null;
  /** Pull request page (`html_url`). */
  url: string;
  /** `owner/repo` as GitHub spells it (from `html_url`), else the requested repo. */
  repo: string;
}

/** `getPullRequest` with an `etag` that still matches: nothing changed since that response. */
export interface GhNotModified {
  notModified: true;
}

export interface ListIssuesOptions {
  state: 'open' | 'closed' | 'all';
  /** All must match. */
  labels?: string[];
  limit: number;
}

/** A pull request as the PR key sync uses it (one item of `listPullRequests`). */
export interface GhPullListItem {
  number: number;
  title: string;
  /** PR page (`html_url`). */
  url: string;
  /** Head branch name (`head.ref`). */
  headRef: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
}

export interface ListPullRequestsOptions {
  /** ETag of a previous response; sent as `If-None-Match`. */
  etag?: string;
  /** Clamped to 1..100. */
  limit: number;
}

export type ListPullRequestsResult =
  | { notModified: true }
  | { notModified: false; etag: string | null; prs: GhPullListItem[] };

/** A commit as the commit-metadata fallback uses it (CONTRACT "Commit metadata"). */
export interface GhCommit {
  /** Full lowercase SHA as GitHub returns it. */
  sha: string;
  /** First line of the message, max 300 chars. */
  subject: string;
  /** Author name (`commit.author.name`). */
  author: string | null;
  /** GitHub login of the author (`author.login`), null when the author is not a GitHub user. */
  authorLogin: string | null;
  /** Author date (`commit.author.date`), ISO. */
  committedAt: string | null;
}

export interface GitHubClient {
  /** Token source and availability; makes no GitHub request. */
  status(): Promise<GithubStatus>;
  listIssues(repo: string, opts: ListIssuesOptions): Promise<GhIssue[]>;
  getIssue(repo: string, number: number): Promise<GhIssue>;
  /** Newest-updated PRs (all states). With `etag` a 304 answers `{ notModified: true }`. */
  listPullRequests(repo: string, opts: ListPullRequestsOptions): Promise<ListPullRequestsResult>;
  createIssue(repo: string, input: { title: string; body: string }): Promise<GhIssue>;
  /** `GET /repos/{repo}/pulls/{number}`; with `etag` a 304 answer gives `{ notModified: true }`. */
  getPullRequest(repo: string, number: number, opts?: { etag?: string | null }): Promise<GhPullRequest | GhNotModified>;
  /** CI result of a commit: its check runs and its combined commit status, worst wins. */
  getChecks(repo: string, sha: string): Promise<PrChecks>;
  /** `GET /repos/{repo}/commits/{sha}` (a full SHA or a unique prefix): subject, author and date of the commit. */
  getCommit(repo: string, sha: string): Promise<GhCommit>;
  /** `GET /repos/{repo}` -> `default_branch`. */
  getDefaultBranch(repo: string): Promise<string>;
  /**
   * `GET /repos/{repo}/compare/{branch}...{sha}`: true when `sha` is reachable from `branch` (status `behind` /
   * `identical`), false when it is not (`ahead` / `diverged`) or GitHub does not know the commit (404, unpushed).
   */
  isCommitOnBranch(repo: string, branch: string, sha: string): Promise<boolean>;
}

export interface GitHubClientOptions {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** `gh auth token` (default: runs the gh CLI without a shell); null = no token. */
  ghToken?: () => Promise<string | null>;
  /** False = every call fails with 503 (non-loopback bind with auth off and without AWM_GITHUB_REMOTE=1). Default true. */
  enabled?: boolean;
  disabledReason?: string;
  timeoutMs?: number;
}

export const DISABLED_REASON =
  'GitHub integration is disabled because the server listens on a non-loopback host without authentication; use a token (no --no-auth) or set AWM_GITHUB_REMOTE=1 to enable it';
export const NOT_CONFIGURED_REASON =
  'GitHub is not configured: set AWM_GITHUB_TOKEN (or GH_TOKEN / GITHUB_TOKEN) or run `gh auth login`';

/** Default `ghToken`: `gh auth token --hostname github.com` (no shell, 5 s timeout); null on any failure. */
export function ghAuthToken(): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        'gh',
        ['auth', 'token', '--hostname', 'github.com'],
        { timeout: GH_TOKEN_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' },
        (err, stdout) => {
          const token = typeof stdout === 'string' ? stdout.trim() : '';
          resolve(err || !token ? null : token);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

interface ResolvedToken {
  token: string;
  source: 'env' | 'gh';
}

/** Env variables checked in order before falling back to `gh auth token`. */
export const GITHUB_TOKEN_ENV = ['AWM_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

const clip = (s: string) => (s.length > MESSAGE_MAX ? `${s.slice(0, MESSAGE_MAX - 1)}…` : s);

const repoPath = (repo: string) =>
  repo
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');

/** `owner/repo` from an issue `html_url`, else null. */
function repoOfHtmlUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/\d+/.exec(url);
  return m ? m[1]! : null;
}

interface RawIssue {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  labels?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  pull_request?: unknown;
}

function labelName(l: unknown): string | null {
  if (typeof l === 'string') return l;
  if (l && typeof l === 'object' && typeof (l as { name?: unknown }).name === 'string')
    return (l as { name: string }).name;
  return null;
}

function toIssue(raw: RawIssue, repo: string): GhIssue {
  const number = Number(raw.number);
  return {
    number,
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' ? raw.body : null,
    state: raw.state === 'closed' ? 'closed' : 'open',
    labels: Array.isArray(raw.labels) ? raw.labels.map(labelName).filter((l): l is string => !!l) : [],
    url: typeof raw.html_url === 'string' ? raw.html_url : `https://github.com/${repo}/issues/${number}`,
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : new Date(0).toISOString(),
    repo: repoOfHtmlUrl(raw.html_url) ?? repo,
  };
}

function toPullListItem(data: unknown): GhPullListItem {
  const raw = data as {
    number?: unknown;
    title?: unknown;
    html_url?: unknown;
    head?: { ref?: unknown } | null;
    state?: unknown;
    merged_at?: unknown;
    draft?: unknown;
  } | null;
  if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.number)) throw invalidResponse();
  return {
    number: raw.number as number,
    title: typeof raw.title === 'string' ? raw.title : '',
    url: typeof raw.html_url === 'string' ? raw.html_url : '',
    headRef: raw.head && typeof raw.head.ref === 'string' ? raw.head.ref : '',
    state: typeof raw.merged_at === 'string' && raw.merged_at ? 'merged' : raw.state === 'closed' ? 'closed' : 'open',
    draft: raw.draft === true,
  };
}

const isPullRequest = (raw: RawIssue) => raw.pull_request !== undefined && raw.pull_request !== null;

const invalidResponse = () => new GitHubError('GitHub returned an invalid response', 'upstream');

interface RawPull {
  number?: unknown;
  title?: unknown;
  state?: unknown;
  draft?: unknown;
  merged?: unknown;
  merged_at?: unknown;
  html_url?: unknown;
  head?: { sha?: unknown } | null;
}

/** PR state: merged beats closed, a draft only counts while open. */
export function prStateOf(raw: { state?: unknown; draft?: unknown; merged?: unknown; merged_at?: unknown }): PrState {
  if (raw.merged === true || (typeof raw.merged_at === 'string' && raw.merged_at !== '')) return 'merged';
  if (raw.state === 'closed') return 'closed';
  return raw.draft === true ? 'draft' : 'open';
}

const CHECKS_RANK: Record<PrChecks, number> = { none: 0, success: 1, pending: 2, failure: 3 };

/** The worst of several CI results: failure > pending > success > none. */
export function worstChecks(...results: PrChecks[]): PrChecks {
  return results.reduce<PrChecks>((worst, c) => (CHECKS_RANK[c] > CHECKS_RANK[worst] ? c : worst), 'none');
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const PASSED_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/** Check runs (`status` / `conclusion`) to one result: any failed -> failure, any unfinished -> pending, else success. */
export function checksOfRuns(runs: readonly { status?: unknown; conclusion?: unknown }[]): PrChecks {
  if (runs.length === 0) return 'none';
  return worstChecks(
    ...runs.map((r): PrChecks => {
      if (r.status !== 'completed') return 'pending';
      if (typeof r.conclusion === 'string' && FAILED_CONCLUSIONS.has(r.conclusion)) return 'failure';
      if (typeof r.conclusion === 'string' && PASSED_CONCLUSIONS.has(r.conclusion)) return 'success';
      // stale or unknown conclusions: GitHub shows them as not passing
      return r.conclusion === 'stale' ? 'pending' : 'failure';
    }),
  );
}

/** Combined commit status (`state`, `statuses`) to one result; no statuses at all = none. */
export function checksOfStatus(combined: { state?: unknown; statuses?: unknown }): PrChecks {
  if (!Array.isArray(combined.statuses) || combined.statuses.length === 0) return 'none';
  switch (combined.state) {
    case 'success':
      return 'success';
    case 'failure':
    case 'error':
      return 'failure';
    default:
      return 'pending';
  }
}

export function createGitHubClient(opts: GitHubClientOptions = {}): GitHubClient {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const env = opts.env ?? process.env;
  const ghToken = opts.ghToken ?? ghAuthToken;
  const enabled = opts.enabled ?? true;
  const disabledReason = opts.disabledReason ?? DISABLED_REASON;
  const timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;

  // Only a found token is cached (a later `gh auth login` is picked up without a restart).
  let cached: Promise<ResolvedToken | null> | undefined;

  async function resolveToken(): Promise<ResolvedToken | null> {
    for (const name of GITHUB_TOKEN_ENV) {
      const value = env[name]?.trim();
      if (value) return { token: value, source: 'env' };
    }
    const fromGh = await ghToken().catch(() => null);
    return fromGh ? { token: fromGh, source: 'gh' } : null;
  }

  function token(): Promise<ResolvedToken | null> {
    if (!cached) {
      const p = resolveToken();
      cached = p;
      void p.then((t) => {
        if (!t && cached === p) cached = undefined;
      });
    }
    return cached;
  }

  /** Never includes the token: messages are built from the status, headers and GitHub's own message. */
  async function errorFor(res: Response, repo: string, tok: string): Promise<GitHubError> {
    let upstream = '';
    try {
      const body = (await res.json()) as { message?: unknown } | null;
      if (body && typeof body.message === 'string') upstream = clip(body.message.split(tok).join('***'));
    } catch {
      // not JSON
    }
    const remaining = res.headers.get('x-ratelimit-remaining');
    if ((res.status === 403 || res.status === 429) && (remaining === '0' || res.headers.has('retry-after'))) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const retryAfter = Number(res.headers.get('retry-after'));
      const retryAt =
        remaining === '0' && Number.isFinite(reset) && reset > 0
          ? reset * 1000
          : Number.isFinite(retryAfter) && retryAfter > 0
            ? Date.now() + retryAfter * 1000
            : null;
      const when =
        remaining === '0' && Number.isFinite(reset) && reset > 0
          ? `resets at ${new Date(reset * 1000).toISOString()}`
          : Number.isFinite(retryAfter) && retryAfter > 0
            ? `retry after ${retryAfter} s`
            : 'try again later';
      return new GitHubError(`GitHub rate limit, ${when}`, 'rate_limit', 502, retryAt);
    }
    switch (res.status) {
      case 401:
        return new GitHubError('GitHub token rejected', 'auth');
      case 403:
        return new GitHubError(`GitHub denied access to ${repo}${upstream ? `: ${upstream}` : ''}`, 'forbidden');
      case 404:
        return new GitHubError(`Repository or issue not found (or token lacks access): ${repo}`, 'not_found');
      case 410:
        return new GitHubError(`Issue deleted or issues disabled: ${repo}`, 'gone');
      case 422:
        return new GitHubError(`GitHub rejected the request${upstream ? `: ${upstream}` : ''}`, 'invalid');
      default:
        return new GitHubError(`GitHub error ${res.status}${upstream ? `: ${upstream}` : ''}`, 'upstream');
    }
  }

  async function send(
    method: string,
    path: string,
    tok: string,
    body?: unknown,
    extra?: Record<string, string>,
  ): Promise<Response> {
    try {
      return await doFetch(`${GITHUB_API_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${tok}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'awm',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      throw new GitHubError(timedOut ? 'GitHub unreachable (timed out)' : 'GitHub unreachable', 'unreachable');
    }
  }

  /** One authenticated call; on 401 the token is resolved once more and, if it changed, the call retried. */
  async function call(
    method: string,
    path: string,
    body?: unknown,
    extra?: Record<string, string>,
  ): Promise<{ res: Response; tok: string }> {
    if (!enabled) throw new GitHubError(disabledReason, 'disabled', 503);
    let tok = await token();
    if (!tok) throw new GitHubError(NOT_CONFIGURED_REASON, 'not_configured', 503);
    let res = await send(method, path, tok.token, body, extra);
    if (res.status === 401) {
      cached = undefined;
      const again = await token();
      if (again && again.token !== tok.token) {
        tok = again;
        res = await send(method, path, tok.token, body, extra);
      }
    }
    return { res, tok: tok.token };
  }

  async function json(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw invalidResponse();
    }
  }

  async function request(method: string, path: string, repo: string, body?: unknown): Promise<unknown> {
    const { res, tok } = await call(method, path, body);
    if (!res.ok) throw await errorFor(res, repo, tok);
    return json(res);
  }

  const asIssue = (data: unknown): RawIssue => {
    if (!data || typeof data !== 'object' || !Number.isInteger((data as RawIssue).number)) throw invalidResponse();
    return data as RawIssue;
  };

  return {
    async status() {
      if (!enabled) return { enabled: false, configured: false, tokenSource: null, reason: disabledReason };
      const tok = await token();
      return tok
        ? { enabled: true, configured: true, tokenSource: tok.source, reason: null }
        : { enabled: true, configured: false, tokenSource: null, reason: NOT_CONFIGURED_REASON };
    },

    async listIssues(repo, { state, labels, limit }) {
      const q = new URLSearchParams({ state, per_page: String(limit), sort: 'updated', direction: 'desc' });
      if (labels && labels.length > 0) q.set('labels', labels.join(','));
      const data = await request('GET', `/repos/${repoPath(repo)}/issues?${q}`, repo);
      if (!Array.isArray(data)) throw invalidResponse();
      return data
        .map(asIssue)
        .filter((raw) => !isPullRequest(raw))
        .map((raw) => toIssue(raw, repo));
    },

    async getIssue(repo, number) {
      const raw = asIssue(await request('GET', `/repos/${repoPath(repo)}/issues/${number}`, repo));
      if (isPullRequest(raw)) throw new GitHubError(`#${number} is a pull request`, 'pull_request');
      return toIssue(raw, repo);
    },

    async listPullRequests(repo, { etag, limit }) {
      const perPage = Math.min(100, Math.max(1, Math.trunc(limit) || 1));
      const q = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'desc', per_page: String(perPage) });
      const { res, tok } = await call(
        'GET',
        `/repos/${repoPath(repo)}/pulls?${q}`,
        undefined,
        etag ? { 'If-None-Match': etag } : undefined,
      );
      if (res.status === 304) return { notModified: true };
      if (!res.ok) throw await errorFor(res, repo, tok);
      const data = await json(res);
      if (!Array.isArray(data)) throw invalidResponse();
      return { notModified: false, etag: res.headers.get('etag'), prs: data.map(toPullListItem) };
    },

    async createIssue(repo, input) {
      return toIssue(asIssue(await request('POST', `/repos/${repoPath(repo)}/issues`, repo, input)), repo);
    },

    async getPullRequest(repo, number, opts = {}) {
      const { res, tok } = await call(
        'GET',
        `/repos/${repoPath(repo)}/pulls/${number}`,
        undefined,
        opts.etag ? { 'If-None-Match': opts.etag } : undefined,
      );
      if (res.status === 304) return { notModified: true };
      if (res.status === 404)
        throw new GitHubError(`Pull request not found (or token lacks access): ${repo}#${number}`, 'not_found');
      if (!res.ok) throw await errorFor(res, repo, tok);
      const raw = (await json(res)) as RawPull | null;
      const headSha = raw?.head?.sha;
      if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.number) || typeof headSha !== 'string')
        throw invalidResponse();
      return {
        number: raw.number as number,
        title: typeof raw.title === 'string' ? raw.title : '',
        state: prStateOf(raw),
        mergedAt: typeof raw.merged_at === 'string' ? raw.merged_at : null,
        headSha,
        etag: res.headers.get('etag'),
        url: typeof raw.html_url === 'string' ? raw.html_url : `https://github.com/${repo}/pull/${number}`,
        repo: repoOfHtmlUrl(raw.html_url) ?? repo,
      };
    },

    async getCommit(repo, sha) {
      const { res, tok } = await call('GET', `/repos/${repoPath(repo)}/commits/${encodeURIComponent(sha)}`);
      if (res.status === 404)
        throw new GitHubError(`Commit not found (or token lacks access): ${repo}@${sha.slice(0, 12)}`, 'not_found');
      if (!res.ok) throw await errorFor(res, repo, tok);
      const raw = (await json(res)) as {
        sha?: unknown;
        commit?: { message?: unknown; author?: { name?: unknown; date?: unknown } | null } | null;
        author?: { login?: unknown } | null;
      } | null;
      if (
        !raw ||
        typeof raw !== 'object' ||
        typeof raw.sha !== 'string' ||
        !raw.commit ||
        typeof raw.commit !== 'object'
      )
        throw invalidResponse();
      const message = typeof raw.commit.message === 'string' ? raw.commit.message : '';
      const a = raw.commit.author;
      return {
        sha: raw.sha.toLowerCase(),
        subject: (message.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 300),
        author: a && typeof a.name === 'string' && a.name ? a.name : null,
        authorLogin: raw.author && typeof raw.author.login === 'string' && raw.author.login ? raw.author.login : null,
        committedAt: a && typeof a.date === 'string' && a.date ? a.date : null,
      };
    },

    async getDefaultBranch(repo) {
      const raw = (await request('GET', `/repos/${repoPath(repo)}`, repo)) as { default_branch?: unknown } | null;
      if (!raw || typeof raw.default_branch !== 'string' || !raw.default_branch) throw invalidResponse();
      return raw.default_branch;
    },

    async isCommitOnBranch(repo, branch, sha) {
      const path = `/repos/${repoPath(repo)}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(sha)}`;
      const { res, tok } = await call('GET', path);
      // 404 / 422: GitHub has no such commit (never pushed), or it is not in this repository.
      if (res.status === 404 || res.status === 422) return false;
      if (!res.ok) throw await errorFor(res, repo, tok);
      const raw = (await json(res)) as { status?: unknown } | null;
      const status = raw && typeof raw === 'object' ? raw.status : undefined;
      if (status === 'behind' || status === 'identical') return true;
      if (status === 'ahead' || status === 'diverged') return false;
      throw invalidResponse();
    },

    async getChecks(repo, sha) {
      const ref = encodeURIComponent(sha);
      const runs = (await request('GET', `/repos/${repoPath(repo)}/commits/${ref}/check-runs?per_page=100`, repo)) as {
        check_runs?: unknown;
      } | null;
      const combined = (await request('GET', `/repos/${repoPath(repo)}/commits/${ref}/status`, repo)) as {
        state?: unknown;
        statuses?: unknown;
      } | null;
      if (!runs || !Array.isArray(runs.check_runs) || !combined || typeof combined !== 'object')
        throw invalidResponse();
      return worstChecks(
        checksOfRuns(runs.check_runs as { status?: unknown; conclusion?: unknown }[]),
        checksOfStatus(combined),
      );
    },
  };
}
