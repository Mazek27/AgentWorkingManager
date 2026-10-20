import type { PrChecks, PrMergeAction, ServerEvent, Status } from '@awm/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { projects, prStatuses } from '../db/schema.js';
import { EventBus } from '../events.js';
import { type GhPullRequest, type GitHubClient, GitHubError } from '../github/client.js';
import { createServices, type Services } from './index.js';
import { effectiveMergeAction, PR_POLL_BUDGET, PR_POLL_INTERVAL_MS, PR_REFRESH_COOLDOWN_MS } from './pr-status.js';

const T0 = Date.parse('2026-10-13T12:00:00Z');
const url = (n: number) => `https://github.com/octo/demo/pull/${n}`;

/** In-memory GitHub: PRs by number, checks by number; counts calls. */
function fakeGitHub() {
  const prs = new Map<number, Omit<GhPullRequest, 'number' | 'url' | 'repo' | 'headSha' | 'etag'>>();
  const checks = new Map<number, PrChecks>();
  const state = { configured: true, fail: null as GitHubError | null, failOn: null as number | null, etags: true };
  const calls: string[] = [];
  const client: GitHubClient = {
    status: vi.fn(async () =>
      state.configured
        ? { enabled: true, configured: true, tokenSource: 'env' as const, reason: null }
        : { enabled: true, configured: false, tokenSource: null, reason: 'not configured' },
    ),
    listIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => {
      throw new GitHubError('x', 'upstream');
    }),
    createIssue: vi.fn(async () => {
      throw new GitHubError('x', 'upstream');
    }),
    getPullRequest: vi.fn(async (repo: string, number: number, opts?: { etag?: string | null }) => {
      calls.push(`pr ${number}`);
      if (!state.configured) throw new GitHubError('not configured', 'not_configured', 503);
      if (state.fail && (state.failOn === null || state.failOn === number)) throw state.fail;
      const pr = prs.get(number);
      if (!pr) throw new GitHubError(`Pull request not found (or token lacks access): ${repo}#${number}`, 'not_found');
      const etag = `"${number}-${pr.state}-${pr.title}"`;
      if (state.etags && opts?.etag === etag) return { notModified: true as const };
      return { ...pr, number, url: url(number), repo, headSha: `sha${number}`, etag };
    }),
    getCommit: vi.fn(async () => {
      throw new GitHubError('not used here', 'upstream');
    }),
    getChecks: vi.fn(async (_repo: string, sha: string) => {
      calls.push(`checks ${sha}`);
      return checks.get(Number(sha.slice(3))) ?? 'none';
    }),
  };
  const setPr = (number: number, s: GhPullRequest['state'], over: Partial<GhPullRequest> = {}) =>
    prs.set(number, {
      title: `PR ${number}`,
      state: s,
      mergedAt: s === 'merged' ? new Date(clock.now).toISOString() : null,
      ...over,
    });
  return { client, setPr, checks, state, calls };
}

const clock = { now: T0 };
let svc: Services;
let gh: ReturnType<typeof fakeGitHub>;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let db: ReturnType<typeof openDb>['db'];

beforeEach(() => {
  clock.now = T0;
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  db = opened.db;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  gh = fakeGitHub();
  svc = createServices(opened.db, bus, { github: gh.client, prStatus: { now: () => clock.now, log: () => {} } });
});

afterEach(() => sqlite.close());

const project = (opts: { action?: PrMergeAction; review?: boolean } = {}) => {
  const created = svc.projects.create({ name: `p-${Math.random()}` });
  const p = opts.review ? svc.projects.update(created.id, { reviewRequired: true }) : created;
  if (opts.action) db.update(projects).set({ prMergeAction: opts.action }).where(eq(projects.id, p.id)).run();
  return p;
};

const task = (projectId: string, prs: string[], status: Status = 'in_progress') => {
  const t = svc.tasks.create({ projectId, title: 't', ...(status === 'todo' ? {} : { status }) });
  return svc.tasks.update(t.id, { prs });
};

const poll = () => svc.prStatus.refreshDue(new Date(clock.now));
const advance = (ms: number) => {
  clock.now += ms;
};
const mergedActivity = (taskId: string) => svc.activity.listForTask(taskId).filter((a) => a.type === 'pr.merged');

describe('effectiveMergeAction', () => {
  it('coerces done to in_review under the gate and drops in_review without it', () => {
    expect(effectiveMergeAction({ prMergeAction: 'none', reviewRequired: true })).toBeNull();
    expect(effectiveMergeAction({ prMergeAction: 'done', reviewRequired: false })).toBe('done');
    expect(effectiveMergeAction({ prMergeAction: 'done', reviewRequired: true })).toBe('in_review');
    expect(effectiveMergeAction({ prMergeAction: 'in_review', reviewRequired: true })).toBe('in_review');
    expect(effectiveMergeAction({ prMergeAction: 'in_review', reviewRequired: false })).toBeNull();
  });
});

describe('pr-status poller', () => {
  it('fills rows, rolls them up on list items and returns them on the detail in prs order', async () => {
    const p = project();
    gh.setPr(1, 'open');
    gh.setPr(2, 'draft');
    gh.checks.set(1, 'success');
    gh.checks.set(2, 'failure');
    const t = task(p.id, [url(2), 'https://gitlab.com/x/y/-/merge_requests/1', url(1)]);
    const empty = task(p.id, []);
    expect(svc.tasks.list(p.id).find((x) => x.id === t.id)).toMatchObject({ prState: null, prChecks: null });

    events.length = 0;
    expect(await poll()).toEqual({ fetched: 2, stopped: null });
    const detail = svc.tasks.mustGet(t.id);
    expect(detail.prStatuses.map((s) => [s.number, s.state, s.checks, s.error])).toEqual([
      [2, 'draft', 'failure', null],
      [1, 'open', 'success', null],
    ]);
    expect(detail.prStatuses[0]!.checkedAt).toBe(new Date(T0).toISOString());
    const list = svc.tasks.list(p.id);
    expect(list.find((x) => x.id === t.id)).toMatchObject({ prState: 'open', prChecks: 'failure' });
    expect(list.find((x) => x.id === empty.id)).toMatchObject({ prState: null, prChecks: null });
    expect(events.some((e) => e.type === 'task.changed' && e.taskId === t.id)).toBe(true);
  });

  it('rollup: draft only, merged beats closed, checks only over open PRs', async () => {
    const p = project();
    gh.setPr(1, 'draft');
    gh.setPr(2, 'merged');
    gh.setPr(3, 'closed');
    gh.checks.set(2, 'failure');
    const a = task(p.id, [url(1)]);
    const b = task(p.id, [url(2), url(3)]);
    const c = task(p.id, [url(3)]);
    await poll();
    const list = svc.tasks.list(p.id);
    expect(list.find((x) => x.id === a.id)).toMatchObject({ prState: 'draft', prChecks: 'none' });
    expect(list.find((x) => x.id === b.id)).toMatchObject({ prState: 'merged', prChecks: null });
    expect(list.find((x) => x.id === c.id)).toMatchObject({ prState: 'closed', prChecks: null });
  });

  it('polls open PRs again only after the interval, merged never, with the ETag (304 keeps the row)', async () => {
    const p = project();
    gh.setPr(1, 'open');
    gh.setPr(2, 'merged', { mergedAt: '2026-01-01T00:00:00Z' });
    task(p.id, [url(1), url(2)]);
    await poll();
    gh.calls.length = 0;
    expect((await poll()).fetched).toBe(0);
    advance(PR_POLL_INTERVAL_MS);
    gh.checks.set(1, 'pending');
    events.length = 0;
    expect((await poll()).fetched).toBe(1);
    expect(gh.calls).toEqual(['pr 1', 'checks sha1']);
    expect(gh.client.getPullRequest).toHaveBeenLastCalledWith('octo/demo', 1, { etag: '"1-open-PR 1"' });
    expect(
      db
        .select()
        .from(prStatuses)
        .where(eq(prStatuses.url, url(1)))
        .get(),
    ).toMatchObject({ checks: 'pending', error: null });
    expect(events.filter((e) => e.type === 'task.changed')).toHaveLength(1);
    advance(PR_POLL_INTERVAL_MS);
    events.length = 0;
    await poll();
    expect(events.filter((e) => e.type === 'task.changed')).toHaveLength(0); // nothing changed, no event
  });

  it('skips done, archived and deleted tasks; respects the per-tick budget', async () => {
    const p = project();
    for (let n = 1; n <= PR_POLL_BUDGET + 5; n++) gh.setPr(n, 'open');
    const nums = Array.from({ length: PR_POLL_BUDGET + 2 }, (_, i) => i + 1);
    task(p.id, nums.map(url));
    task(p.id, [url(PR_POLL_BUDGET + 3)], 'done');
    const archived = task(p.id, [url(PR_POLL_BUDGET + 4)]);
    svc.tasks.update(archived.id, { status: 'done' });
    svc.tasks.update(archived.id, { archived: true });
    const deleted = task(p.id, [url(PR_POLL_BUDGET + 5)]);
    svc.tasks.delete(deleted.id);
    expect((await poll()).fetched).toBe(PR_POLL_BUDGET);
    expect((await poll()).fetched).toBe(2);
    expect((await poll()).fetched).toBe(0);
  });

  it('stores a per-PR error and keeps polling the others', async () => {
    const p = project();
    gh.setPr(2, 'open');
    const t = task(p.id, [url(1), url(2)]);
    await poll();
    const [s1, s2] = svc.tasks.mustGet(t.id).prStatuses;
    expect(s1).toMatchObject({
      number: 1,
      checkedAt: null,
      error: 'Pull request not found (or token lacks access): octo/demo#1',
    });
    expect(s2).toMatchObject({ number: 2, state: 'open', error: null });
    // never checked rows do not count in the rollup
    expect(svc.tasks.list(p.id)[0]).toMatchObject({ prState: 'open' });
  });

  it('pauses after a rate limit until the reset and does nothing without a token', async () => {
    const p = project();
    gh.setPr(1, 'open');
    task(p.id, [url(1)]);
    gh.state.fail = new GitHubError('GitHub rate limit', 'rate_limit', 502, T0 + 60_000);
    expect(await poll()).toEqual({ fetched: 0, stopped: 'rate_limit' });
    gh.state.fail = null;
    gh.calls.length = 0;
    advance(30_000);
    expect(await poll()).toEqual({ fetched: 0, stopped: 'rate_limit' });
    expect(gh.calls).toEqual([]);
    advance(30_000);
    expect((await poll()).fetched).toBe(1);

    svc.prStatus.resetForTests();
    gh.state.configured = false;
    advance(PR_POLL_INTERVAL_MS);
    gh.calls.length = 0;
    expect(await poll()).toEqual({ fetched: 0, stopped: 'not_configured' });
    expect(gh.calls).toEqual([]);
  });
});

describe('pr.merged and the merge action', () => {
  const mergeAfterOpen = async (opts: {
    action?: PrMergeAction;
    review?: boolean;
    status?: Status;
    second?: 'open' | 'merged';
  }) => {
    const p = project(opts);
    gh.setPr(1, 'open');
    if (opts.second) gh.setPr(2, opts.second === 'open' ? 'open' : 'open');
    const t = task(p.id, opts.second ? [url(1), url(2)] : [url(1)], opts.status ?? 'in_progress');
    await poll();
    gh.setPr(1, 'merged');
    if (opts.second === 'merged') gh.setPr(2, 'merged');
    advance(PR_POLL_INTERVAL_MS);
    await poll();
    return svc.tasks.mustGet(t.id);
  };

  it('records pr.merged once, on the transition only', async () => {
    const t = await mergeAfterOpen({});
    const merged = mergedActivity(t.id);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.payload).toEqual({
      url: url(1),
      repo: 'octo/demo',
      number: 1,
      mergedAt: new Date(T0).toISOString(),
    });
    expect(t.status).toBe('in_progress');
    advance(PR_POLL_INTERVAL_MS * 3);
    await poll();
    await svc.prStatus.refreshTask(t.id);
    expect(mergedActivity(t.id)).toHaveLength(1);
  });

  it.each([
    { action: 'done', review: false, status: 'in_progress', expected: 'done' },
    { action: 'done', review: true, status: 'in_progress', expected: 'in_review' },
    { action: 'in_review', review: true, status: 'todo', expected: 'in_review' },
    { action: 'in_review', review: false, status: 'in_progress', expected: 'in_progress' },
    { action: 'none', review: false, status: 'in_progress', expected: 'in_progress' },
    { action: 'done', review: false, status: 'blocked', expected: 'done' },
  ] as const)(
    'action $action, gate $review, from $status -> $expected',
    async ({ action, review, status, expected }) => {
      const t = await mergeAfterOpen({ action, review, status });
      expect(t.status).toBe(expected);
      const payload = mergedActivity(t.id)[0]!.payload as { movedTo?: string };
      expect(payload.movedTo).toBe(expected === status ? undefined : expected);
    },
  );

  it('does not move while another linked PR is still open; moves when the last one merges', async () => {
    const t = await mergeAfterOpen({ action: 'done', second: 'open' });
    expect(t.status).toBe('in_progress');
    gh.setPr(2, 'merged');
    advance(PR_POLL_INTERVAL_MS);
    await poll();
    expect(svc.tasks.mustGet(t.id).status).toBe('done');
  });

  it('moves once when both PRs merge in the same tick', async () => {
    const t = await mergeAfterOpen({ action: 'done', second: 'merged' });
    expect(t.status).toBe('done');
    expect(mergedActivity(t.id).map((a) => (a.payload as { movedTo?: string }).movedTo)).toEqual(
      expect.arrayContaining(['done', undefined]),
    );
  });

  it('never touches in_review tasks', async () => {
    const t = await mergeAfterOpen({ action: 'in_review', review: true, status: 'in_review' as Status });
    expect(t.status).toBe('in_review');
  });

  it('a PR first seen already merged counts only when it merged recently', async () => {
    const p = project({ action: 'done' });
    gh.setPr(1, 'merged', { mergedAt: new Date(T0 - 5 * 60_000).toISOString() });
    gh.setPr(2, 'merged', { mergedAt: '2026-01-01T00:00:00Z' });
    const fresh = task(p.id, [url(1)]);
    const old = task(p.id, [url(2)]);
    await poll();
    expect(svc.tasks.mustGet(fresh.id).status).toBe('done');
    expect(mergedActivity(old.id)).toHaveLength(0);
    expect(svc.tasks.mustGet(old.id).status).toBe('in_progress');
  });
});

describe('refreshTask', () => {
  it('refetches now, past the interval, with a cooldown per URL', async () => {
    const p = project();
    gh.setPr(1, 'open');
    const t = task(p.id, [url(1)]);
    const d = await svc.prStatus.refreshTask(t.id);
    expect(d.prStatuses[0]).toMatchObject({ state: 'open' });
    gh.setPr(1, 'closed');
    advance(1000);
    expect((await svc.prStatus.refreshTask(t.id)).prStatuses[0]).toMatchObject({ state: 'open' }); // cooldown
    advance(PR_REFRESH_COOLDOWN_MS);
    expect((await svc.prStatus.refreshTask(t.id, { url: `${url(1)}/` })).prStatuses[0]).toMatchObject({
      state: 'closed',
    });
  });

  it('400 for an unlinked URL, 409 without a github.com PR, 503 without a token, 404 for an unknown task', async () => {
    const p = project();
    const t = task(p.id, ['https://gitlab.com/x/y/-/merge_requests/1']);
    await expect(svc.prStatus.refreshTask(t.id, { url: url(9) })).rejects.toMatchObject({ name: 'InvalidInputError' });
    await expect(svc.prStatus.refreshTask(t.id)).rejects.toMatchObject({ name: 'ConflictError' });
    const t2 = task(p.id, [url(1)]);
    gh.state.configured = false;
    await expect(svc.prStatus.refreshTask(t2.id)).rejects.toMatchObject({ status: 503, code: 'not_configured' });
    await expect(svc.prStatus.refreshTask('nope')).rejects.toMatchObject({ name: 'NotFoundError' });
  });
});
