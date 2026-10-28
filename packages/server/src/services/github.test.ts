import {
  DEFAULT_AUTO_RESUME,
  DEFAULT_PROJECT_GATES,
  effectiveGithubRepo,
  formatGithubRef,
  GITHUB_BODY_MAX,
  GITHUB_TITLE_MAX,
  GithubRepoSchema,
  githubRepoFromUrl,
  ProjectSchema,
  PrStatusSchema,
  parseExternalRef,
  parsePrUrl,
  RefreshPrsInput,
  type ServerEvent,
  TaskDetailSchema,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError, UpstreamError } from '../errors.js';
import { EventBus } from '../events.js';
import { type GhIssue, type GitHubClient, GitHubError } from '../github/client.js';
import { exportBody } from './github.js';
import { createServices, type Services } from './index.js';

/** In-memory GitHub: issues per number; `fail` makes the next calls throw. */
function fakeGitHub(repo = 'octo/demo') {
  const issues = new Map<number, GhIssue & { pr?: boolean }>();
  const created: { repo: string; title: string; body: string }[] = [];
  let next = 100;
  const state = { fail: null as Error | null, gate: null as Promise<void> | null };
  const add = (number: number, over: Partial<GhIssue> & { pr?: boolean } = {}) =>
    issues.set(number, {
      number,
      title: `Issue ${number}`,
      body: `Body ${number}`,
      state: 'open',
      labels: [],
      url: `https://github.com/${repo}/issues/${number}`,
      updatedAt: '2026-10-01T00:00:00Z',
      repo,
      ...over,
    });
  const strip = ({ pr: _pr, ...i }: GhIssue & { pr?: boolean }): GhIssue => i;
  const check = () => {
    if (state.fail) throw state.fail;
  };
  const client: GitHubClient = {
    status: vi.fn(async () => ({ enabled: true, configured: true, tokenSource: 'env' as const, reason: null })),
    listIssues: vi.fn(async (_repo, { state: s, labels, limit }) => {
      check();
      return [...issues.values()]
        .filter((i) => !i.pr && (s === 'all' || i.state === s) && (labels ?? []).every((l) => i.labels.includes(l)))
        .slice(0, limit)
        .map(strip);
    }),
    getIssue: vi.fn(async (_repo, number) => {
      check();
      const i = issues.get(number);
      if (!i) throw new GitHubError(`Repository or issue not found (or token lacks access): ${repo}`, 'not_found');
      if (i.pr) throw new GitHubError(`#${number} is a pull request`, 'pull_request');
      return strip(i);
    }),
    listPullRequests: vi.fn(async () => {
      check();
      return { notModified: false as const, etag: null, prs: [] };
    }),
    createIssue: vi.fn(async (r, input) => {
      if (state.gate) await state.gate;
      check();
      created.push({ repo: r, ...input });
      const number = next++;
      add(number, { title: input.title, body: input.body });
      return strip(issues.get(number)!);
    }),
    getPullRequest: vi.fn(async () => {
      throw new GitHubError('not used here', 'upstream');
    }),
    getCommit: vi.fn(async () => {
      throw new GitHubError('not used here', 'upstream');
    }),
    getChecks: vi.fn(async () => 'none' as const),
  };
  return { client, add, created, state };
}

let svc: Services;
let gh: ReturnType<typeof fakeGitHub>;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  gh = fakeGitHub();
  svc = createServices(opened.db, bus, { github: gh.client });
});

afterEach(() => sqlite.close());

const project = (githubRepo: string | null = 'octo/demo') =>
  svc.projects.create({ name: `p-${Math.random()}`, ...(githubRepo ? { githubRepo } : {}) });

const activityOf = (taskId: string) =>
  svc.activity.listForTask(taskId).map((a) => ({ type: a.type, payload: a.payload }));

describe('shared GitHub helpers', () => {
  it('formatGithubRef / parseExternalRef round-trip; unknown formats are null', () => {
    const ref = formatGithubRef('octo/demo', 123);
    expect(ref).toBe('github:octo/demo#123');
    expect(parseExternalRef(ref)).toEqual({
      provider: 'github',
      repo: 'octo/demo',
      number: 123,
      url: 'https://github.com/octo/demo/issues/123',
    });
    for (const bad of [
      null,
      '',
      'jira:ABC-1',
      'github:octo#1',
      'github:octo/demo#0',
      'github:octo/demo/x#1',
      'github:octo/demo#1a',
    ]) {
      expect(parseExternalRef(bad)).toBeNull();
    }
  });

  it('GithubRepoSchema accepts owner/repo and rejects urls and extra slashes', () => {
    for (const ok of ['octo/demo', 'a/b', 'my-org/repo.name_1'])
      expect(GithubRepoSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['https://github.com/o/r', 'o/r/x', 'o', '/r', '-o/r', 'o/..', 'o r/x']) {
      expect(GithubRepoSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('githubRepoFromUrl / effectiveGithubRepo derive the repo from a github.com repoUrl', () => {
    expect(githubRepoFromUrl('https://github.com/Octo/Demo')).toBe('Octo/Demo');
    expect(githubRepoFromUrl('https://github.com/octo/demo.git')).toBe('octo/demo');
    expect(githubRepoFromUrl('https://gitlab.com/octo/demo')).toBeNull();
    expect(githubRepoFromUrl('https://github.com/octo')).toBeNull();
    expect(effectiveGithubRepo({ githubRepo: null, repoUrl: 'https://github.com/a/b' })).toBe('a/b');
    expect(effectiveGithubRepo({ githubRepo: 'x/y', repoUrl: 'https://github.com/a/b' })).toBe('x/y');
    expect(effectiveGithubRepo({ githubRepo: null, repoUrl: null })).toBeNull();
  });

  it('parsePrUrl reads owner/repo and number of github.com pull URLs only', () => {
    expect(parsePrUrl('https://github.com/Octo/Demo/pull/42')).toEqual({ repo: 'Octo/Demo', number: 42 });
    for (const ok of [
      'https://github.com/octo/demo/pull/42/',
      'https://github.com/octo/demo/pull/42/files',
      'https://github.com/octo/demo/pull/42?w=1',
      'https://github.com/octo/demo/pull/42#issuecomment-1',
      '  https://www.github.com/octo/demo/pull/42  ',
    ]) {
      expect(parsePrUrl(ok)).toEqual({ repo: 'octo/demo', number: 42 });
    }
    for (const bad of [
      null,
      undefined,
      '',
      'not a url',
      'http://github.com/octo/demo/pull/42',
      'https://gitlab.com/octo/demo/pull/42',
      'https://github.example.com/octo/demo/pull/42',
      'https://github.com/octo/demo/issues/42',
      'https://github.com/octo/demo/pulls',
      'https://github.com/octo/demo/pull/0',
      'https://github.com/octo/demo/pull/4x',
      'https://github.com/octo/pull/42',
    ]) {
      expect(parsePrUrl(bad)).toBeNull();
    }
  });

  it('PR status schemas: prMergeAction defaults to none for older payloads; refresh input url is optional', () => {
    const older = {
      id: 'p',
      name: 'demo',
      rootPath: null,
      rootPaths: [],
      repoUrl: null,
      githubRepo: null,
      description: null,
      definitionOfDone: [],
      agentCleanup: { enabled: false, idleMinutes: 60, onTaskDone: true },
      wipLimit: 0,
      reviewRequired: false,
      visibility: 'open',
      gates: DEFAULT_PROJECT_GATES,
      autoResume: DEFAULT_AUTO_RESUME,
      createdAt: 'x',
      updatedAt: 'x',
    };
    expect(ProjectSchema.parse(older).prMergeAction).toBe('none');
    expect(ProjectSchema.safeParse({ ...older, prMergeAction: 'merge' }).success).toBe(false);
    expect(RefreshPrsInput.parse({})).toEqual({});
    expect(RefreshPrsInput.parse({ url: ' https://github.com/o/r/pull/1 ' })).toEqual({
      url: 'https://github.com/o/r/pull/1',
    });
    const row = {
      url: 'https://github.com/o/r/pull/1',
      repo: 'o/r',
      number: 1,
      title: null,
      state: 'draft',
      checks: 'pending',
      mergedAt: null,
      fetchedAt: 'x',
      checkedAt: null,
      error: null,
    };
    expect(PrStatusSchema.parse(row)).toEqual(row);
    expect(PrStatusSchema.safeParse({ ...row, state: 'unknown' }).success).toBe(false);
  });
});

describe('projects.githubRepo', () => {
  it('create / update set it and record changed: [githubRepo]; null clears', () => {
    const p = svc.projects.create({ name: 'gh' });
    expect(p.githubRepo).toBeNull();
    events.length = 0;
    expect(svc.projects.update(p.id, { githubRepo: 'octo/demo' }).githubRepo).toBe('octo/demo');
    expect(svc.activity.listForProject(p.id)[0]).toMatchObject({
      type: 'project.updated',
      payload: { changed: ['githubRepo'] },
    });
    expect(events.some((e) => e.type === 'project.changed')).toBe(true);
    expect(svc.projects.update(p.id, { githubRepo: null }).githubRepo).toBeNull();
  });
});

describe('github.listIssues', () => {
  it('annotates taskId of already linked issues; requires a repo (409) and a known project (404)', async () => {
    const p = project();
    gh.add(1);
    gh.add(2);
    const { created } = await svc.github.importIssues(p.id, { numbers: [1] });
    const list = await svc.github.listIssues(p.id, { state: 'open' });
    expect(list.map((i) => [i.number, i.taskId])).toEqual([
      [1, created[0]!.taskId],
      [2, null],
    ]);
    await expect(svc.github.listIssues(project(null).id)).rejects.toBeInstanceOf(ConflictError);
    await expect(svc.github.listIssues('nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('falls back to a github.com repoUrl when githubRepo is unset', async () => {
    const p = svc.projects.create({ name: 'from-url', repoUrl: 'https://github.com/octo/demo.git' });
    gh.add(1);
    await svc.github.listIssues(p.id, { labels: 'bug, p1' });
    expect(gh.client.listIssues).toHaveBeenCalledWith('octo/demo', { state: 'open', labels: ['bug', 'p1'], limit: 50 });
  });
});

describe('github.importIssues', () => {
  it('creates todo / done tasks with externalRef and the task.created payload; emits task.changed per task', async () => {
    const p = project();
    gh.add(1);
    gh.add(2, { state: 'closed', body: '   ' });
    events.length = 0;
    const res = await svc.github.importIssues(p.id, { state: 'all' });
    expect(res.skipped).toEqual([]);
    expect(res.errors).toEqual([]);
    expect(res.created.map((c) => c.number)).toEqual([1, 2]);
    const [t1, t2] = res.created.map((c) => TaskDetailSchema.parse(svc.tasks.get(c.taskId)));
    expect(t1).toMatchObject({
      title: 'Issue 1',
      description: 'Body 1',
      status: 'todo',
      externalRef: 'github:octo/demo#1',
      assignedAgentId: null,
    });
    expect(t2).toMatchObject({ status: 'done', description: null, externalRef: 'github:octo/demo#2' });
    expect(activityOf(t1!.id)).toEqual([
      {
        type: 'task.created',
        payload: {
          title: 'Issue 1',
          key: expect.any(String),
          subtaskCount: 0,
          status: 'todo',
          priority: 'p2',
          externalRef: 'github:octo/demo#1',
        },
      },
    ]);
    const changed = events.filter((e) => e.type === 'task.changed').map((e) => e.taskId);
    expect(changed).toEqual(expect.arrayContaining([t1!.id, t2!.id]));
  });

  it('imports closed issues as done on a review-gate project, also with an agent actor (reviewed upstream)', async () => {
    const p = project();
    svc.projects.update(p.id, { reviewRequired: true });
    const agent = svc.agents.register({ name: 'importer', project: 'importer-proj' });
    gh.add(1);
    gh.add(2, { state: 'closed' });
    const res = await svc.github.importIssues(p.id, { state: 'all' }, { agentId: agent.agent.id });
    expect(res.created).toHaveLength(2);
    const [t1, t2] = res.created.map((c) => svc.tasks.get(c.taskId));
    expect(t1!.status).toBe('todo');
    expect(t2!.status).toBe('done');
    // the gate still holds for a normal agent transition
    await expect(
      Promise.resolve().then(() => svc.tasks.update(t1!.id, { status: 'done' }, { agentId: agent.agent.id })),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('skips already linked issues (idempotent re-import) without refreshing them', async () => {
    const p = project();
    gh.add(1);
    const first = await svc.github.importIssues(p.id, { numbers: [1] });
    svc.tasks.update(first.created[0]!.taskId, { title: 'Renamed' });
    gh.add(1, { title: 'Changed upstream' });
    const again = await svc.github.importIssues(p.id, { numbers: [1, 1] });
    expect(again).toEqual({ created: [], skipped: [{ number: 1, taskId: first.created[0]!.taskId }], errors: [] });
    expect(svc.tasks.get(first.created[0]!.taskId)?.title).toBe('Renamed');
    expect(svc.tasks.list(p.id)).toHaveLength(1);
    // The same issue may be linked in another project.
    const other = project();
    expect((await svc.github.importIssues(other.id, { numbers: [1] })).created).toHaveLength(1);
  });

  it('truncates long titles and bodies', async () => {
    const p = project();
    gh.add(1, { title: 'T'.repeat(400), body: 'B'.repeat(GITHUB_BODY_MAX + 50) });
    gh.add(2, { title: '  ' });
    const { created } = await svc.github.importIssues(p.id, { numbers: [1, 2] });
    const t = svc.tasks.get(created[0]!.taskId)!;
    expect(t.title).toHaveLength(GITHUB_TITLE_MAX);
    expect(t.title.endsWith('…')).toBe(true);
    expect(t.description).toHaveLength(GITHUB_BODY_MAX);
    expect(t.description!.endsWith('[truncated, see https://github.com/octo/demo/issues/1]')).toBe(true);
    expect(svc.tasks.get(created[1]!.taskId)?.title).toBe('Issue #2');
  });

  it('reports PR and 404 numbers in errors and imports the rest', async () => {
    const p = project();
    gh.add(1);
    gh.add(2, { pr: true });
    const res = await svc.github.importIssues(p.id, { numbers: [1, 2, 3] });
    expect(res.created.map((c) => c.number)).toEqual([1]);
    expect(res.errors).toEqual([
      { number: 2, error: '#2 is a pull request' },
      { number: 3, error: 'Repository or issue not found (or token lacks access): octo/demo' },
    ]);
  });

  it('token / availability errors abort the import as UpstreamError and write nothing', async () => {
    const p = project();
    gh.add(1);
    gh.state.fail = new GitHubError('GitHub token rejected', 'auth');
    await expect(svc.github.importIssues(p.id, { numbers: [1] })).rejects.toMatchObject({
      status: 502,
      message: 'GitHub token rejected',
    });
    gh.state.fail = new GitHubError('not configured', 'not_configured', 503);
    const err = await svc.github.importIssues(p.id, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 503 });
    expect(svc.tasks.list(p.id)).toEqual([]);
  });

  it('requires githubRepo', async () => {
    await expect(svc.github.importIssues(project(null).id, {})).rejects.toThrow('Project has no githubRepo');
    expect(gh.client.listIssues).not.toHaveBeenCalled();
  });

  it('rolls back every row on a DB error', async () => {
    const p = project();
    gh.add(1);
    gh.add(2);
    const create = svc.tasks.create;
    let n = 0;
    vi.spyOn(svc.tasks, 'create').mockImplementation((...args) => {
      if (++n === 2) throw new Error('disk full');
      return create(...args);
    });
    await expect(svc.github.importIssues(p.id, {})).rejects.toThrow('disk full');
    expect(svc.tasks.list(p.id)).toEqual([]);
  });

  it('attributes the import to the acting agent', async () => {
    const p = project();
    const agent = svc.agents.register({ name: 'importer', project: p.name }).agent.id;
    gh.add(1);
    const { created } = await svc.github.importIssues(p.id, {}, { agentId: agent });
    expect(svc.activity.listForTask(created[0]!.taskId)[0]?.agentName).toBe('importer');
  });
});

describe('github.exportTask', () => {
  it('builds the body (description, checklist, [awm:id] marker, commits) and links the task', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'Ship it', description: 'Details', subtasks: ['a', 'b'] });
    svc.subtasks.update(t.subtasks[0]!.id, { status: 'done' });
    svc.tasks.addLinks(t.id, { commits: ['abcdef1234567'] });
    events.length = 0;
    const linked = await svc.github.exportTask(t.id);
    expect(gh.created).toEqual([
      {
        repo: 'octo/demo',
        title: 'Ship it',
        body: `Details\n\n- [x] a\n- [ ] b\n\n---\nExported from AWM [awm:${t.id}]\nCommits: abcdef1234567`,
      },
    ]);
    expect(linked.externalRef).toBe('github:octo/demo#100');
    expect(activityOf(t.id)[0]).toEqual({
      type: 'task.linked',
      payload: { externalRef: 'github:octo/demo#100', url: 'https://github.com/octo/demo/issues/100', via: 'export' },
    });
    expect(events.some((e) => e.type === 'task.changed' && e.taskId === t.id)).toBe(true);
  });

  it('exportBody without description, subtasks or commits is just the footer', () => {
    expect(exportBody({ id: 'T1', description: null, subtasks: [], commits: [] })).toBe(
      '---\nExported from AWM [awm:T1]',
    );
  });

  it('rejects a linked task without calling GitHub; 404 / 409 without repo', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'x' }, undefined, { externalRef: 'github:octo/demo#5' });
    await expect(svc.github.exportTask(t.id)).rejects.toThrow('Task is already linked to github:octo/demo#5');
    await expect(svc.github.exportTask('nope')).rejects.toBeInstanceOf(NotFoundError);
    const noRepo = svc.tasks.create({ projectId: project(null).id, title: 'y' });
    await expect(svc.github.exportTask(noRepo.id)).rejects.toBeInstanceOf(ConflictError);
    expect(gh.client.createIssue).not.toHaveBeenCalled();
  });

  it('rejects a concurrent export of the same task (409), only one issue is created', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'once' });
    let release!: () => void;
    gh.state.gate = new Promise<void>((r) => (release = r));
    const first = svc.github.exportTask(t.id);
    await expect(svc.github.exportTask(t.id)).rejects.toThrow('An export of this task is already in progress');
    release();
    expect((await first).externalRef).toBe('github:octo/demo#100');
    expect(gh.created).toHaveLength(1);
    await expect(svc.github.exportTask(t.id)).rejects.toThrow('already linked');
  });

  it('upstream failure leaves the task unchanged and records nothing; the lock is released', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'fails' });
    const before = svc.tasks.get(t.id)!;
    gh.state.fail = new GitHubError('GitHub rate limit, try again later', 'rate_limit');
    await expect(svc.github.exportTask(t.id)).rejects.toMatchObject({ status: 502 });
    expect(svc.tasks.get(t.id)).toEqual(before);
    gh.state.fail = null;
    expect((await svc.github.exportTask(t.id)).externalRef).not.toBeNull();
  });

  it('a task linked during the export keeps its ref; the error names the orphan issue', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'race' });
    let release!: () => void;
    gh.state.gate = new Promise<void>((r) => (release = r));
    const pending = svc.github.exportTask(t.id);
    sqlite.prepare('UPDATE tasks SET external_ref = ? WHERE id = ?').run('github:octo/demo#1', t.id);
    release();
    await expect(pending).rejects.toThrow('issue https://github.com/octo/demo/issues/100 is not linked');
    expect(svc.tasks.get(t.id)?.externalRef).toBe('github:octo/demo#1');
  });
});

describe('github.unlink', () => {
  it('clears the ref and records task.unlinked', async () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'x' }, undefined, { externalRef: 'github:octo/demo#5' });
    events.length = 0;
    expect(svc.github.unlink(t.id).externalRef).toBeNull();
    expect(activityOf(t.id)[0]).toEqual({
      type: 'task.unlinked',
      payload: { externalRef: 'github:octo/demo#5', url: 'https://github.com/octo/demo/issues/5' },
    });
    expect(events.some((e) => e.type === 'task.changed')).toBe(true);
    // Unlinked issues can be imported again.
    gh.add(5);
    expect((await svc.github.importIssues(p.id, { numbers: [5] })).created).toHaveLength(1);
  });

  it('is a no-op when not linked; 404 for an unknown task', () => {
    const p = project();
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    const before = svc.activity.listForTask(t.id).length;
    events.length = 0;
    svc.github.unlink(t.id);
    expect(svc.activity.listForTask(t.id)).toHaveLength(before);
    expect(events).toEqual([]);
    expect(() => svc.github.unlink('nope')).toThrow(NotFoundError);
  });
});
