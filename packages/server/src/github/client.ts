import { execFile } from 'node:child_process';
import type { GithubStatus } from '@awm/shared';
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
 * `retryAt` (epoch ms): for `rate_limit`, when GitHub said the limit resets (`x-ratelimit-reset` / `retry-after`).
 */
export class GitHubError extends UpstreamError {
  constructor(
    message: string,
    readonly code: UpstreamCode,
    status: 502 | 503 = 502,
    readonly retryAt?: number,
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

export interface ListIssuesOptions {
  state: 'open' | 'closed' | 'all';
  /** All must match. */
  labels?: string[];
  limit: number;
}

/** A pull request as AWM uses it for key-based linking. */
export interface GhPullRequest {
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
  | { notModified: false; etag: string | null; prs: GhPullRequest[] };

export interface GitHubClient {
  /** Token source and availability; makes no GitHub request. */
  status(): Promise<GithubStatus>;
  listIssues(repo: string, opts: ListIssuesOptions): Promise<GhIssue[]>;
  getIssue(repo: string, number: number): Promise<GhIssue>;
  /** Newest-updated PRs (all states). With `etag` a 304 answers `{ notModified: true }`. */
  listPullRequests(repo: string, opts: ListPullRequestsOptions): Promise<ListPullRequestsResult>;
  createIssue(repo: string, input: { title: string; body: string }): Promise<GhIssue>;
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
  if (l && typeof l === 'object' && typeof (l as { name?: unknown }).name === 'string') return (l as { name: string }).name;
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

function toPullRequest(data: unknown): GhPullRequest {
  const raw = data as { number?: unknown; title?: unknown; html_url?: unknown; head?: { ref?: unknown } | null; state?: unknown; merged_at?: unknown; draft?: unknown } | null;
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

const NOT_MODIFIED = Symbol('not-modified');

const isPullRequest = (raw: RawIssue) => raw.pull_request !== undefined && raw.pull_request !== null;

const invalidResponse = () => new GitHubError('GitHub returned an invalid response', 'upstream');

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
            : undefined;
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

  async function send(method: string, path: string, tok: string, body?: unknown, extra?: Record<string, string>): Promise<Response> {
    try {
      return await doFetch(`${GITHUB_API_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${tok}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'awm',
          ...extra,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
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

  /** One authenticated request; on 401 the token is resolved once more and, if it changed, the request retried. */
  async function requestRaw(
    method: string,
    path: string,
    repo: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ data: unknown | typeof NOT_MODIFIED; etag: string | null }> {
    if (!enabled) throw new GitHubError(disabledReason, 'disabled', 503);
    let tok = await token();
    if (!tok) throw new GitHubError(NOT_CONFIGURED_REASON, 'not_configured', 503);
    let res = await send(method, path, tok.token, body, headers);
    if (res.status === 401) {
      cached = undefined;
      const again = await token();
      if (again && again.token !== tok.token) {
        tok = again;
        res = await send(method, path, tok.token, body, headers);
      }
    }
    if (res.status === 304) return { data: NOT_MODIFIED, etag: res.headers.get('etag') };
    if (!res.ok) throw await errorFor(res, repo, tok.token);
    try {
      return { data: await res.json(), etag: res.headers.get('etag') };
    } catch {
      throw invalidResponse();
    }
  }

  async function request(method: string, path: string, repo: string, body?: unknown): Promise<unknown> {
    return (await requestRaw(method, path, repo, body)).data;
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
      return data.map(asIssue).filter((raw) => !isPullRequest(raw)).map((raw) => toIssue(raw, repo));
    },

    async getIssue(repo, number) {
      const raw = asIssue(await request('GET', `/repos/${repoPath(repo)}/issues/${number}`, repo));
      if (isPullRequest(raw)) throw new GitHubError(`#${number} is a pull request`, 'pull_request');
      return toIssue(raw, repo);
    },

    async listPullRequests(repo, { etag, limit }) {
      const perPage = Math.min(100, Math.max(1, Math.trunc(limit) || 1));
      const q = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'desc', per_page: String(perPage) });
      const { data, etag: newEtag } = await requestRaw(
        'GET',
        `/repos/${repoPath(repo)}/pulls?${q}`,
        repo,
        undefined,
        etag ? { 'If-None-Match': etag } : undefined,
      );
      if (data === NOT_MODIFIED) return { notModified: true };
      if (!Array.isArray(data)) throw invalidResponse();
      return { notModified: false, etag: newEtag, prs: data.map(toPullRequest) };
    },

    async createIssue(repo, input) {
      return toIssue(asIssue(await request('POST', `/repos/${repoPath(repo)}/issues`, repo, input)), repo);
    },
  };
}
