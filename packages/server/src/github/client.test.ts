import { describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../errors.js';
import {
  checksOfRuns,
  checksOfStatus,
  createGitHubClient,
  DISABLED_REASON,
  type GitHubClientOptions,
  GitHubError,
  NOT_CONFIGURED_REASON,
  prStateOf,
  worstChecks,
} from './client.js';

const TOKEN = 'ghp_test_token_value_123';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

/** A fake fetch recording calls; never touches the network. */
function fakeFetch(...handlers: Handler[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const h = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    if (!h) throw new Error('no handler');
    return h(url, init);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const issue = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  body: `Body ${n}`,
  state: 'open',
  labels: [{ name: 'bug' }, 'raw-label'],
  html_url: `https://github.com/Octo/Demo/issues/${n}`,
  updated_at: '2026-10-01T00:00:00Z',
  ...over,
});

const client = (opts: GitHubClientOptions) =>
  createGitHubClient({ env: { AWM_GITHUB_TOKEN: TOKEN }, ghToken: async () => null, ...opts });

const header = (init: RequestInit, name: string) => new Headers(init.headers).get(name);

describe('GitHub client', () => {
  it('sends bearer + api-version headers to api.github.com and maps issues', async () => {
    const f = fakeFetch(() => jsonRes([issue(1)]));
    const issues = await client({ fetch: f.fetch }).listIssues('octo/demo', {
      state: 'open',
      labels: ['bug', 'p1'],
      limit: 30,
    });
    const { url, init } = f.calls[0]!;
    expect(url.startsWith('https://api.github.com/repos/octo/demo/issues?')).toBe(true);
    const q = new URL(url).searchParams;
    expect(q.get('state')).toBe('open');
    expect(q.get('per_page')).toBe('30');
    expect(q.get('labels')).toBe('bug,p1');
    expect(header(init, 'authorization')).toBe(`Bearer ${TOKEN}`);
    expect(header(init, 'x-github-api-version')).toBe('2022-11-28');
    expect(header(init, 'accept')).toBe('application/vnd.github+json');
    expect(header(init, 'user-agent')).toBe('awm');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(issues).toEqual([
      {
        number: 1,
        title: 'Issue 1',
        body: 'Body 1',
        state: 'open',
        labels: ['bug', 'raw-label'],
        url: 'https://github.com/Octo/Demo/issues/1',
        updatedAt: '2026-10-01T00:00:00Z',
        repo: 'Octo/Demo',
      },
    ]);
  });

  it('listIssues drops pull requests; getIssue rejects one', async () => {
    const f = fakeFetch(
      () => jsonRes([issue(1), issue(2, { pull_request: { url: 'x' } }), issue(3)]),
      () => jsonRes(issue(2, { pull_request: {} })),
    );
    const c = client({ fetch: f.fetch });
    expect((await c.listIssues('octo/demo', { state: 'all', limit: 50 })).map((i) => i.number)).toEqual([1, 3]);
    await expect(c.getIssue('octo/demo', 2)).rejects.toMatchObject({
      code: 'pull_request',
      message: '#2 is a pull request',
    });
  });

  it('createIssue posts title and body', async () => {
    const f = fakeFetch(() => jsonRes(issue(9, { title: 'New' }), 201));
    const created = await client({ fetch: f.fetch }).createIssue('octo/demo', { title: 'New', body: 'Text' });
    expect(created.number).toBe(9);
    expect(f.calls[0]!.url).toBe('https://api.github.com/repos/octo/demo/issues');
    expect(f.calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({ title: 'New', body: 'Text' });
  });

  it('token resolution order: AWM_GITHUB_TOKEN > GH_TOKEN > GITHUB_TOKEN > gh', async () => {
    const used = async (env: NodeJS.ProcessEnv, gh: string | null) => {
      const f = fakeFetch(() => jsonRes(issue(1)));
      const c = createGitHubClient({ fetch: f.fetch, env, ghToken: async () => gh });
      await c.getIssue('o/r', 1);
      return { token: header(f.calls[0]!.init, 'authorization'), status: await c.status() };
    };
    expect((await used({ AWM_GITHUB_TOKEN: 'a', GH_TOKEN: 'b', GITHUB_TOKEN: 'c' }, 'd')).token).toBe('Bearer a');
    expect((await used({ GH_TOKEN: 'b', GITHUB_TOKEN: 'c' }, 'd')).token).toBe('Bearer b');
    expect((await used({ GITHUB_TOKEN: 'c', AWM_GITHUB_TOKEN: '  ' }, 'd')).token).toBe('Bearer c');
    const viaGh = await used({}, 'd');
    expect(viaGh.token).toBe('Bearer d');
    expect(viaGh.status).toEqual({ enabled: true, configured: true, tokenSource: 'gh', reason: null });
    expect((await used({ GH_TOKEN: 'b' }, null)).status.tokenSource).toBe('env');
  });

  it('gh failure yields configured:false and 503 without calling fetch; a later gh login is picked up', async () => {
    const f = fakeFetch(() => jsonRes(issue(1)));
    let gh: string | null = null;
    const ghToken = vi.fn(async () => {
      if (gh === null) throw new Error('gh: not found');
      return gh;
    });
    const c = createGitHubClient({ fetch: f.fetch, env: {}, ghToken });
    expect(await c.status()).toEqual({
      enabled: true,
      configured: false,
      tokenSource: null,
      reason: NOT_CONFIGURED_REASON,
    });
    const err = await c.getIssue('o/r', 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 503, code: 'not_configured' });
    expect(f.calls).toHaveLength(0);
    gh = 'later';
    await c.getIssue('o/r', 1);
    expect(header(f.calls[0]!.init, 'authorization')).toBe('Bearer later');
  });

  it('re-resolves the token once after a 401 and retries with the new one', async () => {
    const f = fakeFetch(
      () => jsonRes({ message: 'Bad credentials' }, 401),
      () => jsonRes(issue(1)),
    );
    let n = 0;
    const tokens = ['old-token', 'new-token'];
    const c = createGitHubClient({ fetch: f.fetch, env: {}, ghToken: async () => tokens[Math.min(n++, 1)]! });
    expect((await c.getIssue('o/r', 1)).number).toBe(1);
    expect(f.calls.map((call) => header(call.init, 'authorization'))).toEqual(['Bearer old-token', 'Bearer new-token']);
  });

  it('a 401 with an unchanged token is "GitHub token rejected" (502), retried at most once', async () => {
    const f = fakeFetch(() => jsonRes({ message: `Bad credentials ${TOKEN}` }, 401));
    const err = await client({ fetch: f.fetch })
      .getIssue('o/r', 1)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect(err).toMatchObject({ status: 502, code: 'auth', message: 'GitHub token rejected' });
    expect(f.calls).toHaveLength(1);
  });

  it('maps 404 / 403 / rate limit / 422 / 5xx / network / timeout to UpstreamError without leaking the token', async () => {
    const cases: [Handler, RegExp, string][] = [
      [
        () => jsonRes({ message: 'Not Found' }, 404),
        /^Repository or issue not found \(or token lacks access\): octo\/demo$/,
        'not_found',
      ],
      [
        () =>
          jsonRes({ message: 'API rate limit exceeded' }, 403, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1790000000',
          }),
        /^GitHub rate limit, resets at 2026-09-21T/,
        'rate_limit',
      ],
      [
        () => jsonRes({ message: 'slow down' }, 429, { 'retry-after': '60' }),
        /^GitHub rate limit, retry after 60 s$/,
        'rate_limit',
      ],
      [
        () => jsonRes({ message: `Resource not accessible by ${TOKEN}` }, 403),
        /^GitHub denied access to octo\/demo: Resource not accessible by \*\*\*$/,
        'forbidden',
      ],
      [
        () => jsonRes({ message: 'Validation Failed' }, 422),
        /^GitHub rejected the request: Validation Failed$/,
        'invalid',
      ],
      [() => new Response('oops', { status: 500 }), /^GitHub error 500$/, 'upstream'],
      [
        () => jsonRes({ message: 'Issues are disabled' }, 410),
        /^Issue deleted or issues disabled: octo\/demo$/,
        'gone',
      ],
      [
        () => {
          throw new TypeError(`fetch failed for ${TOKEN}`);
        },
        /^GitHub unreachable$/,
        'unreachable',
      ],
      [
        () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
        /^GitHub unreachable \(timed out\)$/,
        'unreachable',
      ],
      [() => new Response('not json', { status: 200 }), /^GitHub returned an invalid response$/, 'upstream'],
    ];
    for (const [handler, message, code] of cases) {
      const f = fakeFetch(handler);
      const err = (await client({ fetch: f.fetch })
        .getIssue('octo/demo', 1)
        .catch((e: unknown) => e)) as GitHubError;
      expect(err).toBeInstanceOf(UpstreamError);
      expect(err.status).toBe(502);
      expect(err.code).toBe(code);
      expect(err.message).toMatch(message);
      expect(err.message).not.toContain(TOKEN);
    }
  });

  it('a disabled client returns 503 without resolving a token or calling fetch', async () => {
    const f = fakeFetch(() => jsonRes(issue(1)));
    const ghToken = vi.fn(async () => 'x');
    const c = createGitHubClient({ fetch: f.fetch, env: {}, ghToken, enabled: false });
    expect(await c.status()).toEqual({ enabled: false, configured: false, tokenSource: null, reason: DISABLED_REASON });
    await expect(c.listIssues('o/r', { state: 'open', limit: 5 })).rejects.toMatchObject({
      status: 503,
      code: 'disabled',
    });
    expect(f.calls).toHaveLength(0);
    expect(ghToken).not.toHaveBeenCalled();
  });

  describe('listPullRequests', () => {
    const pr = (n: number, over: Record<string, unknown> = {}) => ({
      number: n,
      title: `PR ${n}`,
      html_url: `https://github.com/Octo/Demo/pull/${n}`,
      head: { ref: `feat/branch-${n}` },
      state: 'open',
      merged_at: null,
      draft: false,
      ...over,
    });

    it('maps open, draft, closed and merged PRs and returns the ETag', async () => {
      const f = fakeFetch(() =>
        jsonRes(
          [
            pr(1),
            pr(2, { draft: true }),
            pr(3, { state: 'closed' }),
            pr(4, { state: 'closed', merged_at: '2026-10-01T00:00:00Z' }),
          ],
          200,
          { etag: 'W/"abc"' },
        ),
      );
      const res = await client({ fetch: f.fetch }).listPullRequests('octo/demo', { limit: 500 });
      const q = new URL(f.calls[0]!.url).searchParams;
      expect(new URL(f.calls[0]!.url).pathname).toBe('/repos/octo/demo/pulls');
      expect(q.get('state')).toBe('all');
      expect(q.get('sort')).toBe('updated');
      expect(q.get('direction')).toBe('desc');
      expect(q.get('per_page')).toBe('100');
      expect(header(f.calls[0]!.init, 'if-none-match')).toBeNull();
      expect(res).toEqual({
        notModified: false,
        etag: 'W/"abc"',
        prs: [
          {
            number: 1,
            title: 'PR 1',
            url: 'https://github.com/Octo/Demo/pull/1',
            headRef: 'feat/branch-1',
            state: 'open',
            draft: false,
          },
          {
            number: 2,
            title: 'PR 2',
            url: 'https://github.com/Octo/Demo/pull/2',
            headRef: 'feat/branch-2',
            state: 'open',
            draft: true,
          },
          {
            number: 3,
            title: 'PR 3',
            url: 'https://github.com/Octo/Demo/pull/3',
            headRef: 'feat/branch-3',
            state: 'closed',
            draft: false,
          },
          {
            number: 4,
            title: 'PR 4',
            url: 'https://github.com/Octo/Demo/pull/4',
            headRef: 'feat/branch-4',
            state: 'merged',
            draft: false,
          },
        ],
      });
    });

    it('sends If-None-Match and returns notModified on 304', async () => {
      const f = fakeFetch(() => new Response(null, { status: 304 }));
      const res = await client({ fetch: f.fetch }).listPullRequests('octo/demo', { etag: 'W/"abc"', limit: 0 });
      expect(header(f.calls[0]!.init, 'if-none-match')).toBe('W/"abc"');
      expect(new URL(f.calls[0]!.url).searchParams.get('per_page')).toBe('1');
      expect(res).toEqual({ notModified: true });
    });

    it('maps rate limit and 404 without leaking the token', async () => {
      const limited = fakeFetch(() =>
        jsonRes({ message: `rate ${TOKEN}` }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' }),
      );
      const e1 = (await client({ fetch: limited.fetch })
        .listPullRequests('octo/demo', { limit: 10 })
        .catch((e: unknown) => e)) as GitHubError;
      expect(e1.code).toBe('rate_limit');
      expect(e1.retryAt).toBe(1_800_000_000_000);
      expect(e1.message).not.toContain(TOKEN);
      const slow = fakeFetch(() => jsonRes({ message: 'slow down' }, 429, { 'retry-after': '60' }));
      const before = Date.now();
      const e3 = (await client({ fetch: slow.fetch })
        .listPullRequests('octo/demo', { limit: 10 })
        .catch((e: unknown) => e)) as GitHubError;
      expect(e3.retryAt).toBeGreaterThanOrEqual(before + 60_000);
      const missing = fakeFetch(() => jsonRes({ message: 'Not Found' }, 404));
      const e2 = (await client({ fetch: missing.fetch })
        .listPullRequests('octo/demo', { limit: 10 })
        .catch((e: unknown) => e)) as GitHubError;
      expect(e2.code).toBe('not_found');
      expect(e2.message).not.toContain(TOKEN);
    });
  });
});

const pull = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `PR ${n}`,
  state: 'open',
  draft: false,
  merged: false,
  merged_at: null,
  html_url: `https://github.com/Octo/Demo/pull/${n}`,
  head: { sha: 'abc123' },
  ...over,
});

describe('GitHub client: pull requests and checks', () => {
  it('maps PR state: merged > closed, draft only while open', () => {
    expect(prStateOf({ state: 'open' })).toBe('open');
    expect(prStateOf({ state: 'open', draft: true })).toBe('draft');
    expect(prStateOf({ state: 'closed', draft: true })).toBe('closed');
    expect(prStateOf({ state: 'closed', merged: true })).toBe('merged');
    expect(prStateOf({ state: 'closed', merged_at: '2026-10-01T00:00:00Z' })).toBe('merged');
  });

  it('aggregates check runs and commit statuses, worst wins', () => {
    expect(checksOfRuns([])).toBe('none');
    expect(
      checksOfRuns([
        { status: 'completed', conclusion: 'success' },
        { status: 'completed', conclusion: 'skipped' },
      ]),
    ).toBe('success');
    expect(
      checksOfRuns([
        { status: 'completed', conclusion: 'neutral' },
        { status: 'queued', conclusion: null },
      ]),
    ).toBe('pending');
    expect(checksOfRuns([{ status: 'in_progress' }, { status: 'completed', conclusion: 'timed_out' }])).toBe('failure');
    for (const c of ['failure', 'cancelled', 'action_required'])
      expect(checksOfRuns([{ status: 'completed', conclusion: c }])).toBe('failure');
    expect(checksOfStatus({ state: 'pending', statuses: [] })).toBe('none');
    expect(checksOfStatus({ state: 'pending', statuses: [{}] })).toBe('pending');
    expect(checksOfStatus({ state: 'error', statuses: [{}] })).toBe('failure');
    expect(checksOfStatus({ state: 'success', statuses: [{}] })).toBe('success');
    expect(worstChecks()).toBe('none');
    expect(worstChecks('success', 'none', 'pending')).toBe('pending');
    expect(worstChecks('pending', 'failure', 'success')).toBe('failure');
  });

  it('getPullRequest maps the PR and keeps the ETag; a matching If-None-Match gives notModified', async () => {
    const f = fakeFetch(
      () => jsonRes(pull(7, { draft: true }), 200, { etag: 'W/"e1"' }),
      () => new Response(null, { status: 304 }),
    );
    const c = client({ fetch: f.fetch });
    expect(await c.getPullRequest('octo/demo', 7)).toEqual({
      number: 7,
      title: 'PR 7',
      state: 'draft',
      mergedAt: null,
      headSha: 'abc123',
      etag: 'W/"e1"',
      url: 'https://github.com/Octo/Demo/pull/7',
      repo: 'Octo/Demo',
    });
    expect(f.calls[0]!.url).toBe('https://api.github.com/repos/octo/demo/pulls/7');
    expect(header(f.calls[0]!.init, 'if-none-match')).toBeNull();
    expect(await c.getPullRequest('octo/demo', 7, { etag: 'W/"e1"' })).toEqual({ notModified: true });
    expect(header(f.calls[1]!.init, 'if-none-match')).toBe('W/"e1"');
  });

  it('getPullRequest: 404 names the PR, rate limit keeps its code, token never leaks', async () => {
    const f = fakeFetch(
      () => jsonRes({ message: 'Not Found' }, 404),
      () =>
        jsonRes({ message: `bad ${TOKEN}` }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' }),
      () => jsonRes({ message: `oops ${TOKEN}` }, 500),
    );
    const c = client({ fetch: f.fetch });
    await expect(c.getPullRequest('octo/demo', 9)).rejects.toMatchObject({
      code: 'not_found',
      message: 'Pull request not found (or token lacks access): octo/demo#9',
    });
    await expect(c.getPullRequest('octo/demo', 9)).rejects.toMatchObject({
      code: 'rate_limit',
      retryAt: 1_800_000_000_000,
    });
    const err = await c.getPullRequest('octo/demo', 9).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('getChecks combines check-runs and the combined status of the head commit', async () => {
    const f = fakeFetch(
      () => jsonRes({ check_runs: [{ status: 'completed', conclusion: 'success' }] }),
      () => jsonRes({ state: 'pending', statuses: [{ state: 'pending' }] }),
      () => jsonRes({ check_runs: [] }),
      () => jsonRes({ state: 'pending', statuses: [] }),
    );
    const c = client({ fetch: f.fetch });
    expect(await c.getChecks('octo/demo', 'abc123')).toBe('pending');
    expect(f.calls[0]!.url).toBe('https://api.github.com/repos/octo/demo/commits/abc123/check-runs?per_page=100');
    expect(f.calls[1]!.url).toBe('https://api.github.com/repos/octo/demo/commits/abc123/status');
    expect(await c.getChecks('octo/demo', 'abc123')).toBe('none');
  });

  it('getCommit maps subject (first line, max 300), author, login and date; 404 names the commit', async () => {
    const f = fakeFetch(
      () =>
        jsonRes({
          sha: 'ABCDEF1234567890abcdef1234567890abcdef12',
          commit: { message: `${'x'.repeat(400)}\n\nbody`, author: { name: 'Ann', date: '2026-10-01T10:00:00Z' } },
          author: { login: 'ann' },
        }),
      () =>
        jsonRes({
          sha: 'a'.repeat(40),
          commit: { message: 'm', author: { name: 'Bob', date: '2026-10-02T10:00:00Z' } },
          author: null,
        }),
      () => jsonRes({ message: 'No commit found' }, 404),
      () => jsonRes({ message: 'No commit found for SHA' }, 422),
    );
    const c = client({ fetch: f.fetch });
    const a = await c.getCommit('octo/demo', 'abcdef1');
    expect(f.calls[0]!.url).toBe('https://api.github.com/repos/octo/demo/commits/abcdef1');
    expect(a).toEqual({
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      subject: 'x'.repeat(300),
      author: 'Ann',
      authorLogin: 'ann',
      committedAt: '2026-10-01T10:00:00Z',
    });
    expect(await c.getCommit('octo/demo', 'aaaa')).toMatchObject({ subject: 'm', authorLogin: null });
    await expect(c.getCommit('octo/demo', 'bbbb')).rejects.toMatchObject({ code: 'not_found' });
    await expect(c.getCommit('octo/demo', 'cccc')).rejects.toMatchObject({ code: 'invalid' });
  });

  it('getPullRequest without a token is a 503 and makes no request', async () => {
    const f = fakeFetch(() => jsonRes(pull(1)));
    const c = createGitHubClient({ fetch: f.fetch, env: {}, ghToken: async () => null });
    await expect(c.getPullRequest('octo/demo', 1)).rejects.toMatchObject({ status: 503, code: 'not_configured' });
    expect(f.calls).toHaveLength(0);
  });
});
