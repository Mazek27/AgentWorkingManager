import {
  GithubIssueSummarySchema,
  GithubStatusSchema,
  ImportGithubIssuesResultSchema,
  TaskDetailSchema,
} from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createGitHubClient, type GitHubClientOptions } from '../github/client.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

const TOKEN = 'ghp_secret_value_for_tests';

let sqlite: ReturnType<typeof openDb>['sqlite'] | undefined;
afterEach(() => sqlite?.close());

/** App with a GitHub client over a fake fetch (never the network). */
function setup(handler: (url: string, init: RequestInit) => Response, opts: GitHubClientOptions = {}) {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as unknown as typeof fetch;
  const github = createGitHubClient({
    fetch: fetchFn,
    env: { AWM_GITHUB_TOKEN: TOKEN },
    ghToken: async () => null,
    ...opts,
  });
  const services: Services = createServices(opened.db, bus, { github });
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
  return { request, calls, services };
}

const json = (method: string, body?: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const issue = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  body: null,
  state: 'open',
  labels: [],
  html_url: `https://github.com/octo/demo/issues/${n}`,
  updated_at: '2026-10-01T00:00:00Z',
  ...over,
});

/** A small GitHub: lists issues 1-2 (plus a PR), gets by number, creates #50. */
const github = (url: string, init: RequestInit) => {
  const path = new URL(url).pathname;
  if (init.method === 'POST' && path === '/repos/octo/demo/issues')
    return jsonRes(issue(50, { title: 'exported' }), 201);
  if (path === '/repos/octo/demo/issues')
    return jsonRes([issue(1), issue(2, { state: 'closed' }), issue(3, { pull_request: {} })]);
  const m = /^\/repos\/octo\/demo\/issues\/(\d+)$/.exec(path);
  if (m && Number(m[1]) <= 2) return jsonRes(issue(Number(m[1]), m[1] === '2' ? { state: 'closed' } : {}));
  return jsonRes({ message: 'Not Found' }, 404);
};

async function projectWithRepo(request: ReturnType<typeof setup>['request'], githubRepo: string | null = 'octo/demo') {
  const res = await request('/api/projects', json('POST', { name: 'demo' }));
  const p = (await res.json()) as { id: string };
  if (githubRepo) {
    const patched = await request(`/api/projects/${p.id}`, json('PATCH', { githubRepo }));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { githubRepo: string }).githubRepo).toBe(githubRepo);
  }
  return p;
}

describe('GitHub over REST', () => {
  it('GET /api/github/status never contains the token', async () => {
    const { request } = setup(github);
    const res = await request('/api/github/status');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(GithubStatusSchema.parse(JSON.parse(text))).toEqual({
      enabled: true,
      configured: true,
      tokenSource: 'env',
      reason: null,
    });
  });

  it('lists issues without PRs, imports them (200), re-import skips; tasks carry externalRef', async () => {
    const { request } = setup(github);
    const p = await projectWithRepo(request);
    const listed = await request(`/api/projects/${p.id}/github/issues?state=all&labels=bug&limit=20`);
    expect(listed.status).toBe(200);
    const issues = GithubIssueSummarySchema.array().parse(await listed.json());
    expect(issues.map((i) => [i.number, i.state, i.taskId])).toEqual([
      [1, 'open', null],
      [2, 'closed', null],
    ]);
    const imported = await request(`/api/projects/${p.id}/github/import`, json('POST', { numbers: [1, 2, 9] }));
    expect(imported.status).toBe(200);
    const result = ImportGithubIssuesResultSchema.parse(await imported.json());
    expect(result.created.map((c) => c.number)).toEqual([1, 2]);
    expect(result.errors).toEqual([
      { number: 9, error: 'Repository or issue not found (or token lacks access): octo/demo' },
    ]);
    const again = ImportGithubIssuesResultSchema.parse(
      await (await request(`/api/projects/${p.id}/github/import`, json('POST', { state: 'all' }))).json(),
    );
    expect(again.created).toEqual([]);
    expect(again.skipped.map((s) => s.number)).toEqual([1, 2]);
    const tasks = (await (await request(`/api/projects/${p.id}/tasks`)).json()) as {
      externalRef: string | null;
      status: string;
    }[];
    expect(tasks.map((t) => [t.externalRef, t.status])).toEqual([
      ['github:octo/demo#1', 'todo'],
      ['github:octo/demo#2', 'done'],
    ]);
  });

  it('import 409 without githubRepo, 404 for an unknown project, 400 on invalid input', async () => {
    const { request, calls } = setup(github);
    const p = await projectWithRepo(request, null);
    const res = await request(`/api/projects/${p.id}/github/import`, json('POST', {}));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('Project has no githubRepo');
    expect((await request('/api/projects/nope/github/import', json('POST', {}))).status).toBe(404);
    expect((await request(`/api/projects/${p.id}/github/import`, json('POST', { numbers: [0] }))).status).toBe(400);
    expect((await request(`/api/projects/${p.id}/github/issues?state=weird`)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('export 201 then 409; DELETE external-ref 200 then export again', async () => {
    const { request, calls } = setup(github);
    const p = await projectWithRepo(request);
    const created = await request('/api/tasks', json('POST', { projectId: p.id, title: 'Push me' }));
    const t = (await created.json()) as { id: string };
    const exported = await request(`/api/tasks/${t.id}/github/export`, { method: 'POST' });
    expect(exported.status).toBe(201);
    const detail = TaskDetailSchema.parse(await exported.json());
    expect(detail.externalRef).toBe('github:octo/demo#50');
    expect(detail.activity[0]).toMatchObject({ type: 'task.linked', payload: { via: 'export' } });
    expect(JSON.parse(String(calls.at(-1)!.init.body)).body).toContain(`[awm:${t.id}]`);
    const twice = await request(`/api/tasks/${t.id}/github/export`, { method: 'POST' });
    expect(twice.status).toBe(409);
    const unlinked = await request(`/api/tasks/${t.id}/external-ref`, { method: 'DELETE' });
    expect(unlinked.status).toBe(200);
    expect(TaskDetailSchema.parse(await unlinked.json()).externalRef).toBeNull();
    expect((await request('/api/tasks/nope/external-ref', { method: 'DELETE' })).status).toBe(404);
    expect((await request('/api/tasks/nope/github/export', { method: 'POST' })).status).toBe(404);
  });

  it('upstream errors are 502 and never contain the token', async () => {
    const { request } = setup(() => jsonRes({ message: 'Bad credentials' }, 401));
    const p = await projectWithRepo(request);
    const res = await request(`/api/projects/${p.id}/github/issues`);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'GitHub token rejected' });
    expect(text).not.toContain(TOKEN);
  });

  it('503 when disabled (non-loopback bind) or without a token; status explains', async () => {
    const disabled = setup(github, { enabled: false });
    const p = await projectWithRepo(disabled.request);
    const status = GithubStatusSchema.parse(await (await disabled.request('/api/github/status')).json());
    expect(status).toMatchObject({ enabled: false, configured: false });
    expect(status.reason).toContain('AWM_GITHUB_REMOTE=1');
    const res = await disabled.request(`/api/projects/${p.id}/github/issues`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain('AWM_GITHUB_REMOTE=1');
    expect((await disabled.request(`/api/projects/${p.id}/github/import`, json('POST', {}))).status).toBe(503);
    expect(disabled.calls).toHaveLength(0);
    sqlite?.close();

    const noToken = setup(github, { env: {} });
    const q = await projectWithRepo(noToken.request);
    expect((await noToken.request(`/api/projects/${q.id}/github/issues`)).status).toBe(503);
    expect(GithubStatusSchema.parse(await (await noToken.request('/api/github/status')).json()).configured).toBe(false);
  });

  it('PATCH project rejects an invalid githubRepo (400); POST import blocked by a foreign Origin (403)', async () => {
    const { request } = setup(github);
    const p = await projectWithRepo(request);
    const bad = await request(`/api/projects/${p.id}`, json('PATCH', { githubRepo: 'https://github.com/octo/demo' }));
    expect(bad.status).toBe(400);
    const cleared = await request(`/api/projects/${p.id}`, json('PATCH', { githubRepo: null }));
    expect(((await cleared.json()) as { githubRepo: string | null }).githubRepo).toBeNull();
    const foreign = await request(
      `/api/projects/${p.id}/github/import`,
      json('POST', {}, { origin: 'https://evil.example' }),
    );
    expect(foreign.status).toBe(403);
  });
});
