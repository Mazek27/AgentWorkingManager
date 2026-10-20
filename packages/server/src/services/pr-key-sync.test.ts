import { type GithubStatus, LINK_LIMITS, type ServerEvent, TaskDetailSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { type GhPullListItem, type GitHubClient, GitHubError } from '../github/client.js';
import { createServices, type Services } from './index.js';
import { prKeyMatches } from './pr-key-sync.js';

let sqlite: ReturnType<typeof openDb>['sqlite'];

/** In-memory GitHub PR list per repo with an ETag; records whether a call happened inside a transaction. */
function fakeGitHub() {
  const state = {
    prs: new Map<string, GhPullListItem[]>(),
    etag: 'W/"v1"',
    fail: new Map<string, Error>(),
    status: { enabled: true, configured: true, tokenSource: 'env', reason: null } as GithubStatus,
    calls: [] as { repo: string; etag?: string; inTransaction: boolean }[],
  };
  const client: GitHubClient = {
    status: vi.fn(async () => state.status),
    listIssues: vi.fn(async () => []),
    getIssue: vi.fn(async () => {
      throw new Error('not used');
    }),
    createIssue: vi.fn(async () => {
      throw new Error('not used');
    }),
    listPullRequests: vi.fn(async (repo: string, opts: { etag?: string; limit: number }) => {
      state.calls.push({ repo, etag: opts.etag, inTransaction: sqlite.inTransaction });
      const err = state.fail.get(repo);
      if (err) throw err;
      if (opts.etag && opts.etag === state.etag) return { notModified: true as const };
      return { notModified: false as const, etag: state.etag, prs: (state.prs.get(repo) ?? []).slice(0, opts.limit) };
    }),
  };
  return { client, state };
}

let svc: Services;
let gh: ReturnType<typeof fakeGitHub>;
let events: ServerEvent[];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  gh = fakeGitHub();
  svc = createServices(opened.db, bus, { github: gh.client });
});

afterEach(() => {
  sqlite.close();
});

const REPO = 'octo/demo';
const prUrl = (n: number, repo = REPO) => `https://github.com/${repo}/pull/${n}`;
const pr = (number: number, headRef: string, title = 'Some change', repo = REPO): GhPullListItem => ({
  number,
  title,
  url: prUrl(number, repo),
  headRef,
  state: 'open',
  draft: false,
});
const setPrs = (...prs: GhPullListItem[]) => gh.state.prs.set(REPO, prs);

/** Project AWM on octo/demo with tasks AWM-1..AWM-n. */
const setup = (n = 3, over: { key?: string; githubRepo?: string | null; name?: string } = {}) => {
  const key = over.key ?? 'AWM';
  const githubRepo = over.githubRepo === undefined ? REPO : over.githubRepo;
  const project = svc.projects.create({
    name: over.name ?? key.toLowerCase(),
    key,
    ...(githubRepo ? { githubRepo } : {}),
  });
  const tasks = Array.from({ length: n }, (_, i) => svc.tasks.create({ projectId: project.id, title: `T${i + 1}` }));
  return { project, tasks };
};

const typesOf = (taskId: string) => svc.activity.listForTask(taskId).map((a) => a.type);
const sourceRow = (taskId: string, url: string) =>
  sqlite.prepare('SELECT * FROM task_pr_sources WHERE task_id = ? AND url = ?').get(taskId, url) as
    | { source: string; matched_key: string | null; matched_in: string | null; removed_at: string | null }
    | undefined;

describe('prKeyMatches', () => {
  it('finds branch keys first, then title keys not already in the branch', () => {
    expect(prKeyMatches({ headRef: 'feat/awm-12-x', title: 'AWM-12: fix, also [AWM-3]' })).toEqual([
      { key: 'AWM-12', matchedIn: 'branch' },
      { key: 'AWM-3', matchedIn: 'title' },
    ]);
  });
});

describe('prKeySync.syncProject', () => {
  it('links a PR by its branch name: prs, source row, pr.linked + links.changed, task.changed, prSources', async () => {
    const { project, tasks } = setup();
    setPrs(pr(7, 'feat/awm-1-login', 'Login page'));
    events.length = 0;
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res).toEqual({
      checked: 1,
      linked: [{ taskId: tasks[0]!.id, key: 'AWM-1', url: prUrl(7), matchedIn: 'branch' }],
      skipped: 0,
    });
    const detail = TaskDetailSchema.parse(svc.tasks.get(tasks[0]!.id));
    expect(detail.prs).toEqual([prUrl(7)]);
    expect(detail.prSources).toEqual([
      { url: prUrl(7), source: 'key-match', matchedKey: 'AWM-1', matchedIn: 'branch', linkedAt: expect.any(String) },
    ]);
    const linkedRow = svc.activity.listForTask(tasks[0]!.id).find((a) => a.type === 'pr.linked');
    expect(linkedRow?.payload).toEqual({
      url: prUrl(7),
      repo: REPO,
      number: 7,
      title: 'Login page',
      source: 'key-match',
      matchedKey: 'AWM-1',
      matchedIn: 'branch',
    });
    expect(typesOf(tasks[0]!.id)).toContain('links.changed');
    expect(events.some((e) => e.type === 'task.changed' && e.taskId === tasks[0]!.id)).toBe(true);
    // The network call happened outside the transaction.
    expect(gh.state.calls.every((c) => !c.inTransaction)).toBe(true);
  });

  it('links by PR title, case-insensitive', async () => {
    const { project, tasks } = setup();
    setPrs(pr(8, 'some-branch', 'awm-2: fix the thing'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res.linked).toEqual([{ taskId: tasks[1]!.id, key: 'AWM-2', url: prUrl(8), matchedIn: 'title' }]);
  });

  it('ignores keys without word boundaries or with a leading zero', async () => {
    const { project, tasks } = setup();
    setPrs(pr(1, 'fooAWM-1', 'AWM-1x'), pr(2, 'x/AWM-01', 'AWM-012 and AWM-1a'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res).toEqual({ checked: 2, linked: [], skipped: 0 });
    expect(svc.tasks.get(tasks[0]!.id)?.prs).toEqual([]);
  });

  it('links one PR to every task it names (branch and title)', async () => {
    const { project, tasks } = setup();
    setPrs(pr(9, 'feat/awm-1', 'AWM-1 and AWM-3'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res.linked.map((l) => [l.key, l.matchedIn])).toEqual([
      ['AWM-1', 'branch'],
      ['AWM-3', 'title'],
    ]);
    expect(svc.tasks.get(tasks[2]!.id)?.prs).toEqual([prUrl(9)]);
  });

  it('links at most 5 tasks per PR', async () => {
    const { project, tasks } = setup(7);
    setPrs(pr(10, 'awm-1-awm-2', 'AWM-3 AWM-4 AWM-5 AWM-6 AWM-7'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res.linked.map((l) => l.key)).toEqual(['AWM-1', 'AWM-2', 'AWM-3', 'AWM-4', 'AWM-5']);
    expect(svc.tasks.get(tasks[5]!.id)?.prs).toEqual([]);
  });

  it('skips tasks of another project, trashed tasks and unknown keys', async () => {
    const { project, tasks } = setup(2);
    const other = setup(1, { key: 'OTH', githubRepo: 'octo/other' });
    svc.tasks.delete(tasks[1]!.id);
    setPrs(pr(11, 'oth-1', 'AWM-2 and AWM-99'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res).toEqual({ checked: 1, linked: [], skipped: 0 });
    expect(svc.tasks.get(other.tasks[0]!.id)?.prs).toEqual([]);
    expect(svc.tasks.get(tasks[1]!.id, { includeDeleted: true })?.prs).toEqual([]);
  });

  it('a PR already linked is a no-op (no activity, not skipped)', async () => {
    const { project, tasks } = setup();
    svc.tasks.addLinks(tasks[0]!.id, { prs: [`${prUrl(12)}/`] });
    const before = typesOf(tasks[0]!.id).length;
    setPrs(pr(12, 'awm-1'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res).toEqual({ checked: 1, linked: [], skipped: 0 });
    expect(typesOf(tasks[0]!.id)).toHaveLength(before);
    // A manual link has no source entry.
    expect(svc.tasks.get(tasks[0]!.id)?.prSources).toEqual([]);
  });

  it('an unlinked PR is never relinked; a human re-add clears removed_at and makes it manual', async () => {
    const { project, tasks } = setup();
    const id = tasks[0]!.id;
    setPrs(pr(13, 'awm-1'));
    await svc.prKeySync.syncProject(project.id);
    svc.tasks.update(id, { prs: [] });
    expect(sourceRow(id, prUrl(13))?.removed_at).toEqual(expect.any(String));
    expect(svc.tasks.get(id)?.prSources).toEqual([]);

    const again = await svc.prKeySync.syncProject(project.id, undefined, { conditional: false });
    expect(again).toEqual({ checked: 1, linked: [], skipped: 1 });
    expect(svc.tasks.get(id)?.prs).toEqual([]);

    svc.tasks.addLinks(id, { prs: [prUrl(13)] });
    expect(sourceRow(id, prUrl(13))).toMatchObject({
      source: 'manual',
      matched_key: null,
      matched_in: null,
      removed_at: null,
    });
    expect(svc.tasks.get(id)?.prSources).toEqual([
      { url: prUrl(13), source: 'manual', matchedKey: null, matchedIn: null, linkedAt: expect.any(String) },
    ]);
  });

  it('unlinking a manual PR (PATCH prs) inserts a manual row with removed_at; re-adding via PATCH clears it', async () => {
    const { project, tasks } = setup();
    const id = tasks[0]!.id;
    svc.tasks.update(id, { prs: [prUrl(14)] });
    svc.tasks.update(id, { prs: [] });
    expect(sourceRow(id, prUrl(14))).toMatchObject({ source: 'manual', removed_at: expect.any(String) });
    setPrs(pr(14, 'awm-1'));
    expect((await svc.prKeySync.syncProject(project.id)).skipped).toBe(1);
    svc.tasks.update(id, { prs: [prUrl(14)] });
    expect(sourceRow(id, prUrl(14))?.removed_at).toBeNull();
  });

  it('respects the per-task PR cap (skipped)', async () => {
    const { project, tasks } = setup();
    const id = tasks[0]!.id;
    svc.tasks.addLinks(id, {
      prs: Array.from({ length: LINK_LIMITS.prsPerEntity }, (_, i) => prUrl(100 + i, 'octo/else')),
    });
    setPrs(pr(15, 'awm-1'));
    const res = await svc.prKeySync.syncProject(project.id);
    expect(res).toEqual({ checked: 1, linked: [], skipped: 1 });
  });

  it('stores the ETag and answers 304 with nothing to do; conditional:false re-reads', async () => {
    const { project, tasks } = setup();
    setPrs(pr(16, 'awm-1'));
    await svc.prKeySync.syncProject(project.id);
    expect(sqlite.prepare('SELECT pr_sync_etag FROM projects WHERE id = ?').pluck().get(project.id)).toBe('W/"v1"');
    setPrs(pr(16, 'awm-1'), pr(17, 'awm-2'));
    expect(await svc.prKeySync.syncProject(project.id)).toEqual({ checked: 0, linked: [], skipped: 0 });
    expect(gh.state.calls.at(-1)?.etag).toBe('W/"v1"');
    const full = await svc.prKeySync.syncProject(project.id, undefined, { conditional: false });
    expect(gh.state.calls.at(-1)?.etag).toBeUndefined();
    expect(full.linked.map((l) => l.taskId)).toEqual([tasks[1]!.id]);
  });

  it('works with prKeyMatch off (manual sync)', async () => {
    const { project } = setup();
    svc.projects.update(project.id, { prKeyMatch: false });
    setPrs(pr(18, 'awm-1'));
    expect((await svc.prKeySync.syncProject(project.id)).linked).toHaveLength(1);
  });

  it('errors: unknown project 404, no repo 409, GitHub failure passes through', async () => {
    await expect(svc.prKeySync.syncProject('nope')).rejects.toBeInstanceOf(NotFoundError);
    const { project: noRepo } = setup(0, { key: 'NOR', githubRepo: null });
    await expect(svc.prKeySync.syncProject(noRepo.id)).rejects.toBeInstanceOf(ConflictError);
    const { project } = setup(0);
    gh.state.fail.set(REPO, new GitHubError('GitHub is not configured', 'not_configured', 503));
    await expect(svc.prKeySync.syncProject(project.id)).rejects.toMatchObject({ code: 'not_configured', status: 503 });
    expect(svc.githubRateLimit.until()).toBe(0);
  });

  it('a rate limit starts the pause; later syncs fail fast without calling GitHub', async () => {
    const { project } = setup(0);
    const until = Date.now() + 60_000;
    gh.state.fail.set(REPO, new GitHubError('GitHub rate limit', 'rate_limit', 502, until));
    await expect(svc.prKeySync.syncProject(project.id)).rejects.toMatchObject({ code: 'rate_limit' });
    expect(svc.githubRateLimit.until()).toBe(until);
    const calls = gh.state.calls.length;
    await expect(svc.prKeySync.syncProject(project.id)).rejects.toMatchObject({ code: 'rate_limit' });
    expect(gh.state.calls).toHaveLength(calls);
  });
});

describe('prKeySync.syncAll', () => {
  it('syncs projects with a repo and prKeyMatch on, isolating per-project errors', async () => {
    const a = setup(1, { key: 'AWM' });
    setPrs(pr(1, 'awm-1'));
    const off = setup(1, { key: 'OFF', githubRepo: 'octo/off' });
    svc.projects.update(off.project.id, { prKeyMatch: false });
    setup(1, { key: 'NOR', githubRepo: null });
    const broken = setup(1, { key: 'BRK', githubRepo: 'octo/broken' });
    gh.state.fail.set(
      'octo/broken',
      new GitHubError('Repository or issue not found (or token lacks access): octo/broken', 'not_found'),
    );
    const late = setup(1, { key: 'LAT', githubRepo: 'octo/late' });
    gh.state.prs.set('octo/late', [pr(2, 'lat-1', 'x', 'octo/late')]);

    const res = await svc.prKeySync.syncAll();
    expect(res).toEqual({
      synced: 2,
      linked: 2,
      skipped: 0,
      failed: [{ projectId: broken.project.id, message: expect.stringContaining('not found') }],
      stopped: null,
    });
    expect(gh.state.calls.map((c) => c.repo).sort()).toEqual(['octo/broken', 'octo/demo', 'octo/late']);
    expect(svc.tasks.get(a.tasks[0]!.id)?.prs).toEqual([prUrl(1)]);
    expect(svc.tasks.get(late.tasks[0]!.id)?.prs).toEqual([prUrl(2, 'octo/late')]);
  });

  it('is a no-op without a token or with GitHub disabled', async () => {
    setup(1);
    gh.state.status = { enabled: true, configured: false, tokenSource: null, reason: 'no token' };
    expect(await svc.prKeySync.syncAll()).toMatchObject({ synced: 0, stopped: 'unavailable' });
    gh.state.status = { enabled: false, configured: false, tokenSource: null, reason: 'disabled' };
    expect(await svc.prKeySync.syncAll()).toMatchObject({ synced: 0, stopped: 'unavailable' });
    expect(gh.client.listPullRequests).not.toHaveBeenCalled();
  });

  it('an aborted signal (shutdown) stops the run before any DB access or GitHub call', async () => {
    const a = setup(1, { key: 'AWM' });
    setPrs(pr(1, 'awm-1'));
    const ac = new AbortController();
    ac.abort();
    expect(await svc.prKeySync.syncAll(Date.now(), { signal: ac.signal })).toMatchObject({
      synced: 0,
      stopped: 'aborted',
    });
    expect(gh.client.listPullRequests).not.toHaveBeenCalled();
    expect(svc.tasks.get(a.tasks[0]!.id)?.prs).toEqual([]);
  });

  it('stops on a rate limit and stays paused until the reset', async () => {
    setup(1, { key: 'AAA', githubRepo: 'octo/a' });
    setup(1, { key: 'BBB', githubRepo: 'octo/b' });
    const until = Date.now() + 60_000;
    gh.state.fail.set('octo/a', new GitHubError('GitHub rate limit', 'rate_limit', 502, until));
    gh.state.fail.set('octo/b', new GitHubError('GitHub rate limit', 'rate_limit', 502, until));
    expect(await svc.prKeySync.syncAll()).toMatchObject({ synced: 0, failed: [], stopped: 'rate_limit' });
    expect(gh.state.calls).toHaveLength(1);
    expect(await svc.prKeySync.syncAll(until - 1)).toMatchObject({ stopped: 'rate_limit' });
    expect(gh.state.calls).toHaveLength(1);
    expect(gh.client.status).toHaveBeenCalledTimes(1);
  });

  it('a rate limit without a reset time pauses for the default period', async () => {
    setup(0);
    const before = Date.now();
    gh.state.fail.set(REPO, new GitHubError('GitHub rate limit, try again later', 'rate_limit'));
    await svc.prKeySync.syncAll();
    expect(svc.githubRateLimit.until()).toBeGreaterThanOrEqual(before + 15 * 60_000);
  });
});
