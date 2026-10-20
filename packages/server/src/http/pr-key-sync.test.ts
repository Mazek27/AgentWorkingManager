import { SyncPrsResultSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createGitHubClient, type GitHubClientOptions } from '../github/client.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

let sqlite: ReturnType<typeof openDb>['sqlite'] | undefined;
afterEach(() => {
  sqlite?.close();
});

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
    env: { AWM_GITHUB_TOKEN: 'ghp_x' },
    ghToken: async () => null,
    ...opts,
  });
  const services = createServices(opened.db, bus, { github });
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
  return { request, calls };
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const pull = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  html_url: `https://github.com/octo/demo/pull/${number}`,
  head: { ref: 'main' },
  state: 'open',
  merged_at: null,
  draft: false,
  ...over,
});

async function project(
  request: ReturnType<typeof setup>['request'],
  body: Record<string, unknown> = { key: 'AWM', githubRepo: 'octo/demo' },
) {
  const res = await request('/api/projects', json('POST', { name: 'demo' }));
  const p = (await res.json()) as { id: string };
  const patched = await request(`/api/projects/${p.id}`, json('PATCH', body));
  expect(patched.status).toBe(200);
  return p;
}

describe('POST /api/projects/:id/prs/sync', () => {
  it('links PRs by key (unconditional list), returns SyncPrsResult, and a repeat links nothing new', async () => {
    const { request, calls } = setup(() =>
      jsonRes([pull(7, { head: { ref: 'feat/AWM-1-thing' } })], 200, { etag: '"e1"' }),
    );
    const p = await project(request);
    const created = await request('/api/tasks', json('POST', { projectId: p.id, title: 'Task one' }));
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string };
    const res = await request(`/api/projects/${p.id}/prs/sync`, json('POST'));
    expect(res.status).toBe(200);
    const body = SyncPrsResultSchema.parse(await res.json());
    expect(body.checked).toBe(1);
    expect(body.linked.map((l) => [l.taskId, l.url, l.matchedIn])).toEqual([
      [task.id, 'https://github.com/octo/demo/pull/7', 'branch'],
    ]);
    const detail = (await (await request(`/api/tasks/${task.id}`)).json()) as {
      prs: string[];
      prSources: { source: string }[];
    };
    expect(detail.prs).toEqual(['https://github.com/octo/demo/pull/7']);
    expect(detail.prSources[0]?.source).toBe('key-match');
    const again = SyncPrsResultSchema.parse(
      await (await request(`/api/projects/${p.id}/prs/sync`, json('POST'))).json(),
    );
    expect(again.linked).toEqual([]);
    // Manual sync never sends If-None-Match.
    expect(calls.every((c) => !new Headers(c.init.headers).has('if-none-match'))).toBe(true);
  });

  it('works with prKeyMatch off', async () => {
    const { request } = setup(() => jsonRes([]));
    const p = await project(request, { key: 'AWM', githubRepo: 'octo/demo', prKeyMatch: false });
    expect((await request(`/api/projects/${p.id}/prs/sync`, json('POST'))).status).toBe(200);
  });

  it('404 unknown project', async () => {
    const { request } = setup(() => jsonRes([]));
    expect((await request('/api/projects/nope/prs/sync', json('POST'))).status).toBe(404);
  });

  it('409 without a repository', async () => {
    const { request, calls } = setup(() => jsonRes([]));
    const res = await request('/api/projects', json('POST', { name: 'bare' }));
    const p = (await res.json()) as { id: string };
    expect((await request(`/api/projects/${p.id}/prs/sync`, json('POST'))).status).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it('503 without a token or when disabled', async () => {
    const noToken = setup(() => jsonRes([]), { env: {} });
    const p = await project(noToken.request);
    expect((await noToken.request(`/api/projects/${p.id}/prs/sync`, json('POST'))).status).toBe(503);
    const disabled = setup(() => jsonRes([]), { enabled: false });
    const q = await project(disabled.request);
    expect((await disabled.request(`/api/projects/${q.id}/prs/sync`, json('POST'))).status).toBe(503);
  });

  it('502 on a GitHub error and on the rate limit', async () => {
    const failing = setup(() => jsonRes({ message: 'boom' }, 500));
    const p = await project(failing.request);
    expect((await failing.request(`/api/projects/${p.id}/prs/sync`, json('POST'))).status).toBe(502);
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    const limited = setup(() =>
      jsonRes({ message: 'rate limited' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
    );
    const q = await project(limited.request);
    expect((await limited.request(`/api/projects/${q.id}/prs/sync`, json('POST'))).status).toBe(502);
  });
});

describe('project prKeyMatch', () => {
  it('defaults on and round-trips through PATCH and GET', async () => {
    const { request } = setup(() => jsonRes([]));
    const p = await project(request);
    const get = async () =>
      ((await (await request(`/api/projects/${p.id}`)).json()) as { prKeyMatch: boolean }).prKeyMatch;
    expect(await get()).toBe(true);
    const off = await request(`/api/projects/${p.id}`, json('PATCH', { prKeyMatch: false }));
    expect(off.status).toBe(200);
    expect(((await off.json()) as { prKeyMatch: boolean }).prKeyMatch).toBe(false);
    expect(await get()).toBe(false);
    await request(`/api/projects/${p.id}`, json('PATCH', { prKeyMatch: true }));
    expect(await get()).toBe(true);
  });
});

describe('POST /api/tasks/:id/links with prSource (plugin)', () => {
  const PR = 'https://github.com/octo/demo/pull/9';
  const src = { source: 'plugin', matchedKey: 'AWM-1', matchedIn: 'marker' };
  type Req = ReturnType<typeof setup>['request'];
  type Detail = {
    prs: string[];
    commits: string[];
    prSources: { url: string; source: string; matchedKey: string | null; matchedIn: string | null }[];
    activity: { type: string; payload: Record<string, unknown> }[];
  };

  async function newTask(request: Req) {
    const p = await project(request);
    const created = await request('/api/tasks', json('POST', { projectId: p.id, title: 'Task one' }));
    return (await created.json()) as { id: string };
  }
  const detailOf = async (request: Req, id: string) => (await (await request(`/api/tasks/${id}`)).json()) as Detail;

  it('writes a plugin source row and pr.linked (title null) next to commits', async () => {
    const { request } = setup(() => jsonRes([]));
    const task = await newTask(request);
    const res = await request(
      `/api/tasks/${task.id}/links`,
      json('POST', { prs: [PR], commits: ['abc1234'], prSource: src }),
    );
    expect(res.status).toBe(200);
    const d = await detailOf(request, task.id);
    expect(d.prs).toEqual([PR]);
    expect(d.commits).toEqual(['abc1234']);
    expect(d.prSources[0]).toMatchObject({ url: PR, source: 'plugin', matchedKey: 'AWM-1', matchedIn: 'marker' });
    const ev = d.activity.find((a) => a.type === 'pr.linked');
    expect(ev?.payload).toMatchObject({
      url: PR,
      repo: 'octo/demo',
      number: 9,
      title: null,
      source: 'plugin',
      matchedKey: 'AWM-1',
      matchedIn: 'marker',
    });
  });

  it('writes nothing when the PR is already linked', async () => {
    const { request } = setup(() => jsonRes([]));
    const task = await newTask(request);
    await request(`/api/tasks/${task.id}/links`, json('POST', { prs: [PR] }));
    await request(`/api/tasks/${task.id}/links`, json('POST', { prs: [PR], prSource: src }));
    const d = await detailOf(request, task.id);
    expect(d.prSources.find((s) => s.url === PR)?.source ?? 'manual').toBe('manual');
    expect(d.activity.filter((a) => a.type === 'pr.linked')).toHaveLength(0);
  });

  it('stays manual without prSource', async () => {
    const { request } = setup(() => jsonRes([]));
    const task = await newTask(request);
    await request(`/api/tasks/${task.id}/links`, json('POST', { prs: [PR] }));
    const d = await detailOf(request, task.id);
    expect(d.prSources.find((s) => s.url === PR)?.source ?? 'manual').toBe('manual');
    expect(d.activity.filter((a) => a.type === 'pr.linked')).toHaveLength(0);
  });

  it('links a PR that is not on github.com as manual (no source row, no pr.linked)', async () => {
    const { request } = setup(() => jsonRes([]));
    const task = await newTask(request);
    const ghe = 'https://git.example.com/octo/demo/pull/3';
    const res = await request(`/api/tasks/${task.id}/links`, json('POST', { prs: [ghe], prSource: src }));
    expect(res.status).toBe(200);
    const d = await detailOf(request, task.id);
    expect(d.prs).toEqual([ghe]);
    expect(d.prSources.find((s) => s.url === ghe)?.source ?? 'manual').toBe('manual');
    expect(d.activity.filter((a) => a.type === 'pr.linked')).toHaveLength(0);
  });

  it('400 for two PRs, no PR, or a subtaskId', async () => {
    const { request } = setup(() => jsonRes([]));
    const task = await newTask(request);
    const two = await request(
      `/api/tasks/${task.id}/links`,
      json('POST', { prs: [PR, 'https://github.com/octo/demo/pull/10'], prSource: src }),
    );
    expect(two.status).toBe(400);
    const none = await request(`/api/tasks/${task.id}/links`, json('POST', { commits: ['abc1234'], prSource: src }));
    expect(none.status).toBe(400);
    const sub = await request(
      `/api/tasks/${task.id}/links`,
      json('POST', { subtaskId: 'x', prs: [PR], prSource: src }),
    );
    expect(sub.status).toBe(400);
  });
});
