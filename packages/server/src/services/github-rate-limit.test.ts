import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { type GitHubClient, GitHubError } from '../github/client.js';
import { createServices, type Services } from './index.js';

// One GitHub rate-limit pause shared by the PR status poller / refresh and the PR key sync.

const T0 = Date.parse('2026-10-13T12:00:00Z');
const REPO = 'octo/demo';
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;

let sqlite: ReturnType<typeof openDb>['sqlite'];
let svc: Services;
let now: number;
let failWith: GitHubError | null;
const calls = { list: 0, get: 0 };

function fakeClient(): GitHubClient {
  const reject = async (): Promise<never> => {
    throw new Error('not used');
  };
  return {
    status: vi.fn(async () => ({ enabled: true, configured: true, tokenSource: 'env' as const, reason: null })),
    listIssues: vi.fn(async () => []),
    getIssue: vi.fn(reject),
    createIssue: vi.fn(reject),
    listPullRequests: vi.fn(async () => {
      calls.list++;
      if (failWith) throw failWith;
      return { notModified: false as const, etag: 'W/"v1"', prs: [] };
    }),
    getPullRequest: vi.fn(async () => {
      calls.get++;
      if (failWith) throw failWith;
      throw new GitHubError('not found', 'not_found');
    }),
  };
}

beforeEach(() => {
  now = T0;
  failWith = null;
  calls.list = 0;
  calls.get = 0;
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus(), {
    github: fakeClient(),
    prStatus: { now: () => now, log: () => {} },
  });
});
afterEach(() => sqlite.close());

const setup = () => {
  const project = svc.projects.create({ name: 'demo', key: 'DEM', githubRepo: REPO });
  const t = svc.tasks.create({ projectId: project.id, title: 't', status: 'in_progress' });
  svc.tasks.update(t.id, { prs: [prUrl(1)] });
  return { project, task: t };
};

describe('shared GitHub rate-limit pause', () => {
  it('a PR key sync rate limit stops the status poller and refresh without calling GitHub', async () => {
    const { project, task } = setup();
    now = Date.now();
    failWith = new GitHubError('GitHub rate limit', 'rate_limit', 502, now + 60_000);
    await expect(svc.prKeySync.syncProject(project.id)).rejects.toMatchObject({ code: 'rate_limit' });
    expect(svc.githubRateLimit.isPaused()).toBe(true);
    failWith = null;
    expect(await svc.prStatus.refreshDue(new Date(now))).toEqual({ fetched: 0, stopped: 'rate_limit' });
    await expect(svc.prStatus.refreshTask(task.id)).rejects.toMatchObject({ code: 'rate_limit', status: 502 });
    expect(calls.get).toBe(0);
  });

  it('a status poller rate limit stops the key sync', async () => {
    setup();
    failWith = new GitHubError('GitHub rate limit', 'rate_limit', 502, T0 + 60_000);
    expect(await svc.prStatus.refreshDue(new Date(T0))).toEqual({ fetched: 0, stopped: 'rate_limit' });
    expect(calls.get).toBe(1);
    failWith = null;
    expect(await svc.prKeySync.syncAll(T0 + 1000)).toMatchObject({ synced: 0, stopped: 'rate_limit' });
    expect(calls.list).toBe(0);
    svc.githubRateLimit.clear();
    expect(await svc.prKeySync.syncAll(T0 + 1000)).toMatchObject({ stopped: null });
    expect(calls.list).toBe(1);
  });

  it('a rate limit escaping refreshTask starts the pause for both', async () => {
    const { task } = setup();
    failWith = new GitHubError('GitHub rate limit', 'rate_limit', 502, T0 + 60_000);
    await expect(svc.prStatus.refreshTask(task.id)).rejects.toMatchObject({ code: 'rate_limit' });
    expect(svc.githubRateLimit.until()).toBe(T0 + 60_000);
    expect(calls.get).toBe(1);
    now = T0 + 1000;
    await expect(svc.prStatus.refreshTask(task.id)).rejects.toMatchObject({ code: 'rate_limit', status: 502 });
    expect(calls.get).toBe(1);
    expect(await svc.prStatus.refreshDue(new Date(now))).toEqual({ fetched: 0, stopped: 'rate_limit' });
    expect(await svc.prKeySync.syncAll(now)).toMatchObject({ stopped: 'rate_limit' });
  });

  it('clear() resumes the refresh', async () => {
    const { task } = setup();
    svc.githubRateLimit.pause(new GitHubError('x', 'rate_limit', 502, T0 + 60_000), T0);
    await expect(svc.prStatus.refreshTask(task.id)).rejects.toMatchObject({ code: 'rate_limit' });
    svc.githubRateLimit.clear();
    await svc.prStatus.refreshTask(task.id).catch(() => {});
    expect(calls.get).toBe(1);
  });
});
