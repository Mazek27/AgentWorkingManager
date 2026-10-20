import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { type GhCommit, type GitHubClient, GitHubError } from '../github/client.js';
import { COMMIT_META_BUDGET, COMMIT_META_RETRY_MS } from './commit-meta.js';
import { createServices, type Services } from './index.js';

const T0 = Date.parse('2026-10-14T12:00:00Z');
const clock = { now: T0 };
const full = (n: number) => n.toString(16).padStart(40, '0');

/** In-memory GitHub: commits by full sha; unknown shas are 404 (a prefix resolves to its full sha). */
function fakeGitHub() {
  const commits = new Map<string, Omit<GhCommit, 'sha'>>();
  const state = { configured: true, fail: null as GitHubError | null };
  const calls: string[] = [];
  const unused = async (): Promise<never> => {
    throw new GitHubError('not used here', 'upstream');
  };
  const client: GitHubClient = {
    status: vi.fn(async () =>
      state.configured
        ? { enabled: true, configured: true, tokenSource: 'env' as const, reason: null }
        : { enabled: true, configured: false, tokenSource: null, reason: 'not configured' },
    ),
    listIssues: vi.fn(async () => []),
    getIssue: vi.fn(unused),
    createIssue: vi.fn(unused),
    listPullRequests: vi.fn(unused),
    getPullRequest: vi.fn(unused),
    getChecks: vi.fn(unused),
    getCommit: vi.fn(async (repo: string, sha: string) => {
      calls.push(sha);
      if (state.fail) throw state.fail;
      const hit = [...commits].find(([k]) => k.startsWith(sha));
      if (!hit) throw new GitHubError(`Commit not found (or token lacks access): ${repo}@${sha}`, 'not_found');
      return { sha: hit[0], ...hit[1] };
    }),
  } as unknown as GitHubClient;
  const add = (sha: string, subject = 'Subject') =>
    commits.set(sha, { subject, author: 'Ann', authorLogin: 'ann', committedAt: '2026-10-01T10:00:00.000Z' });
  return { client, add, state, calls };
}

let svc: Services;
let gh: ReturnType<typeof fakeGitHub>;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  clock.now = T0;
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  gh = fakeGitHub();
  svc = createServices(opened.db, bus, { github: gh.client, commitMeta: { now: () => clock.now, log: () => {} } });
});
afterEach(() => sqlite.close());

const mk = (githubRepo: string | null = 'octo/demo') => {
  const { project } = svc.agents.register({ name: `a-${Math.random()}`, project: `p-${Math.random()}` });
  if (githubRepo) svc.projects.update(project.id, { githubRepo });
  const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s1'] });
  return { project, t };
};
const run = () => svc.commitMeta.refreshDue(new Date(clock.now));
const metaOf = (taskId: string) => svc.tasks.mustGet(taskId).commitMeta;

describe('commit-meta job', () => {
  it('fills missing rows for task and subtask commits and emits task.changed', async () => {
    const { t } = mk();
    const sub = svc.tasks.mustGet(t.id).subtasks[0]!;
    gh.add(full(1), 'First line\n\nbody');
    gh.add(full(2));
    svc.tasks.addLinks(t.id, { commits: [full(1)] });
    svc.tasks.addLinks(t.id, { subtaskId: sub.id, commits: [full(2)] });
    events.length = 0;
    expect(await run()).toEqual({ fetched: 2, stopped: null });
    expect(metaOf(t.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sha: full(1),
          subject: 'First line\n\nbody',
          author: 'Ann',
          authorLogin: 'ann',
          source: 'github',
          error: null,
        }),
        expect.objectContaining({ sha: full(2), source: 'github' }),
      ]),
    );
    expect(events.filter((e) => e.type === 'task.changed' && e.taskId === t.id)).toHaveLength(1);
    // filled: the next round fetches nothing
    gh.calls.length = 0;
    expect(await run()).toEqual({ fetched: 0, stopped: null });
    expect(gh.calls).toEqual([]);
  });

  it('respects the budget per tick', async () => {
    const { t } = mk();
    const shas = Array.from({ length: COMMIT_META_BUDGET + 5 }, (_, i) => full(i + 1));
    for (const s of shas) gh.add(s);
    svc.tasks.addLinks(t.id, { commits: shas });
    expect((await run()).fetched).toBe(COMMIT_META_BUDGET);
    expect((await run()).fetched).toBe(5);
    expect((await run()).fetched).toBe(0);
  });

  it('does not overwrite a plugin row', async () => {
    const { t } = mk();
    gh.add(full(1), 'from github');
    svc.tasks.addLinks(
      t.id,
      { commits: [full(1)], commitMeta: [{ sha: full(1), subject: 'from plugin' }] },
      undefined,
      { commitMetaSource: 'plugin' },
    );
    expect(await run()).toEqual({ fetched: 0, stopped: null });
    expect(metaOf(t.id)[0]).toMatchObject({ subject: 'from plugin', source: 'plugin' });
  });

  it('stores an error on 404 and retries only after one hour', async () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, { commits: [full(9)] });
    expect((await run()).fetched).toBe(1);
    expect(metaOf(t.id)[0]).toMatchObject({ sha: full(9), subject: null, error: expect.stringContaining('not found') });
    gh.calls.length = 0;
    clock.now += COMMIT_META_RETRY_MS - 1000;
    expect((await run()).fetched).toBe(0);
    clock.now += 1000;
    expect((await run()).fetched).toBe(1);
    expect(gh.calls).toHaveLength(1);
    // the identical error moved the attempt time: not due again right away
    expect((await run()).fetched).toBe(0);
    // the commit appears later: the retry fills the row
    gh.add(full(9), 'now there');
    clock.now += COMMIT_META_RETRY_MS;
    expect((await run()).fetched).toBe(1);
    expect(metaOf(t.id)[0]).toMatchObject({ subject: 'now there', error: null });
  });

  it('a rate limit pauses the shared pause and stops the round', async () => {
    const { t } = mk();
    svc.tasks.addLinks(t.id, { commits: [full(1), full(2)] });
    gh.state.fail = new GitHubError('GitHub rate limit', 'rate_limit', 502, clock.now + 600_000);
    expect(await run()).toEqual({ fetched: 0, stopped: 'rate_limit' });
    expect(gh.calls).toHaveLength(1);
    expect(svc.githubRateLimit.isPaused(clock.now)).toBe(true);
    gh.state.fail = null;
    expect(await run()).toEqual({ fetched: 0, stopped: 'rate_limit' });
    expect(gh.calls).toHaveLength(1);
    clock.now += 600_001;
    gh.add(full(1));
    gh.add(full(2));
    expect((await run()).fetched).toBe(2);
  });

  it('is a no-op without a token, for non-GitHub projects, done and archived tasks', async () => {
    const { t } = mk();
    const other = mk(null);
    const doneTask = mk().t;
    svc.tasks.addLinks(t.id, { commits: [full(1)] });
    svc.tasks.addLinks(other.t.id, { commits: [full(2)] });
    svc.tasks.addLinks(doneTask.id, { commits: [full(3)] });
    svc.tasks.update(doneTask.id, { status: 'done' });
    gh.state.configured = false;
    expect(await run()).toEqual({ fetched: 0, stopped: 'not_configured' });
    expect(gh.calls).toEqual([]);
    gh.state.configured = true;
    gh.add(full(1));
    await run();
    expect(gh.calls).toEqual([full(1)]);
  });

  it('a prefix-linked sha is stored under the full sha and not fetched again', async () => {
    const { t } = mk();
    const short = 'abcdef1';
    gh.add(short + '0'.repeat(33), 'prefixed');
    svc.tasks.addLinks(t.id, { commits: [short] });
    expect((await run()).fetched).toBe(1);
    expect(gh.calls).toEqual([short]);
    expect(metaOf(t.id)[0]).toMatchObject({ sha: short + '0'.repeat(33), subject: 'prefixed' });
    expect((await run()).fetched).toBe(0);
    expect(gh.calls).toEqual([short]);
  });
});
