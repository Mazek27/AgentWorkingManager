import { ProjectSchema, TaskDetailSchema, TaskWithCountsSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createGitHubClient, type GitHubClientOptions } from '../github/client.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { PR_MERGE_IN_REVIEW_OFF_MESSAGE } from '../services/projects.js';

const TOKEN = 'ghp_secret_value_for_tests';
const PR = 'https://github.com/octo/demo/pull/7';

let sqlite: ReturnType<typeof openDb>['sqlite'] | undefined;
afterEach(() => sqlite?.close());

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A small GitHub: PR 7 open with a failing check run, anything else 404. */
const github = (url: string) => {
  const path = new URL(url).pathname;
  if (path === '/repos/octo/demo/pulls/7') {
    return jsonRes(
      {
        number: 7,
        title: 'Seven',
        state: 'open',
        draft: false,
        merged: false,
        merged_at: null,
        html_url: PR,
        head: { sha: 'abc' },
      },
      200,
      { etag: '"e7"' },
    );
  }
  if (path === '/repos/octo/demo/commits/abc/check-runs')
    return jsonRes({ check_runs: [{ status: 'completed', conclusion: 'failure' }] });
  if (path === '/repos/octo/demo/commits/abc/status') return jsonRes({ state: 'pending', statuses: [] });
  return jsonRes({ message: 'Not Found' }, 404);
};

function setup(opts: GitHubClientOptions = {}) {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  const fetchFn = vi.fn(async (input: string | URL | Request) => github(String(input))) as unknown as typeof fetch;
  const client = createGitHubClient({
    fetch: fetchFn,
    env: { AWM_GITHUB_TOKEN: TOKEN },
    ghToken: async () => null,
    ...opts,
  });
  const services: Services = createServices(opened.db, bus, { github: client });
  const app: Hono = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return app.request(path, { ...init, headers });
  };
  return { request, services, fetchFn };
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const taskWithPrs = (services: Services, prs: string[]) => {
  const p = services.projects.create({ name: `p-${Math.random()}` });
  const t = services.tasks.create({ projectId: p.id, title: 't' });
  services.tasks.update(t.id, { prs });
  return { projectId: p.id, taskId: t.id };
};

describe('POST /api/tasks/:id/prs/refresh', () => {
  it('fetches the linked PRs and returns the detail with prStatuses; list items carry the rollup', async () => {
    const { request, services } = setup();
    const { projectId, taskId } = taskWithPrs(services, [PR, 'https://gitlab.com/x/y/-/merge_requests/1']);

    const before = TaskDetailSchema.parse(await (await request(`/api/tasks/${taskId}`)).json());
    expect(before.prStatuses).toEqual([]);

    const res = await request(`/api/tasks/${taskId}/prs/refresh`, { method: 'POST' });
    expect(res.status).toBe(200);
    const detail = TaskDetailSchema.parse(await res.json());
    expect(detail.prStatuses).toEqual([
      expect.objectContaining({
        url: PR,
        repo: 'octo/demo',
        number: 7,
        title: 'Seven',
        state: 'open',
        checks: 'failure',
        error: null,
      }),
    ]);
    const list = (await (await request(`/api/projects/${projectId}/tasks`)).json()) as unknown[];
    expect(TaskWithCountsSchema.parse(list[0])).toMatchObject({ prState: 'open', prChecks: 'failure' });

    expect((await request(`/api/tasks/${taskId}/prs/refresh`, json('POST', { url: `${PR}#x` }))).status).toBe(200);
  });

  it('400 for an unlinked URL, 409 without a github.com PR, 404 for an unknown task, 503 without a token', async () => {
    const { request, services } = setup();
    const { taskId } = taskWithPrs(services, ['https://gitlab.com/x/y/-/merge_requests/1']);
    expect((await request(`/api/tasks/${taskId}/prs/refresh`, json('POST', { url: PR }))).status).toBe(400);
    expect((await request(`/api/tasks/${taskId}/prs/refresh`, json('POST', {}))).status).toBe(409);
    expect((await request('/api/tasks/nope/prs/refresh', { method: 'POST' })).status).toBe(404);

    const noToken = setup({ env: {} });
    const t2 = taskWithPrs(noToken.services, [PR]);
    expect((await noToken.request(`/api/tasks/${t2.taskId}/prs/refresh`, { method: 'POST' })).status).toBe(503);
    expect(noToken.fetchFn).not.toHaveBeenCalled();
  });

  it('502 when GitHub fails; the token never reaches the body', async () => {
    const { request, services } = setup({
      fetch: (async () => jsonRes({ message: `boom ${TOKEN}` }, 500)) as unknown as typeof fetch,
    });
    const { taskId } = taskWithPrs(services, [PR]);
    const res = await request(`/api/tasks/${taskId}/prs/refresh`, { method: 'POST' });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(TOKEN);
  });
});

describe('PATCH /api/projects/:id prMergeAction', () => {
  it('stores none / done, rejects in_review without the review gate, accepts it with the gate', async () => {
    const { request, services } = setup();
    const p = services.projects.create({ name: 'p' });
    expect(ProjectSchema.parse(await (await request(`/api/projects/${p.id}`)).json()).prMergeAction).toBe('none');

    const done = await request(`/api/projects/${p.id}`, json('PATCH', { prMergeAction: 'done' }));
    expect(done.status).toBe(200);
    expect(ProjectSchema.parse(await done.json()).prMergeAction).toBe('done');
    expect(services.activity.listForProject(p.id).find((a) => a.type === 'project.updated')?.payload).toEqual({
      changed: ['prMergeAction'],
    });

    const off = await request(`/api/projects/${p.id}`, json('PATCH', { prMergeAction: 'in_review' }));
    expect(off.status).toBe(409);
    expect(JSON.stringify(await off.json())).toContain('no review gate');

    const on = await request(
      `/api/projects/${p.id}`,
      json('PATCH', { reviewRequired: true, prMergeAction: 'in_review' }),
    );
    expect(on.status).toBe(200);
    expect(ProjectSchema.parse(await on.json())).toMatchObject({ reviewRequired: true, prMergeAction: 'in_review' });

    expect((await request(`/api/projects/${p.id}`, json('PATCH', { prMergeAction: 'later' }))).status).toBe(400);
    expect(PR_MERGE_IN_REVIEW_OFF_MESSAGE).toContain('review gate');
  });
});
