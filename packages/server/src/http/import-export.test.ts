import { ExportEnvelopeSchema, ImportResultSchema, RemoteImportResultSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { parseCsv } from '../services/csv.js';
import { createServices, type Services } from '../services/index.js';
import { DEFAULT_LIMITS, type LimitsConfig } from './limits.js';

let services: Services;
let closers: Array<() => void> = [];

function makeApp(limits: Partial<LimitsConfig> = {}, remoteFetch?: typeof fetch, local = true): Hono {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus, remoteFetch ? { remoteImport: { fetch: remoteFetch, maxBytes: 4096 } } : {});
  const app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    isLoopbackPeer: () => local,
    limits: { ...DEFAULT_LIMITS, ...limits },
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  closers.push(() => sqlite.close());
  return app;
}

afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function seed() {
  const { project } = services.agents.register({ name: 'alice', project: 'My Project' });
  const a = services.tasks.create({ projectId: project.id, title: 'A' });
  services.tasks.create({ projectId: project.id, title: 'B', status: 'done', blockedBy: [a.id] });
  return { project, a };
}

describe('GET /api/projects/:id/export/tasks', () => {
  it('streams the JSON envelope with download headers', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export/tasks`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const day = new Date().toISOString().slice(0, 10);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="My-Project-all-${day}.json"; filename*=UTF-8''My-Project-all-${day}.json`,
    );
    const env = ExportEnvelopeSchema.parse(await res.json());
    expect(env.tasks.map((t) => t.title)).toEqual(['A', 'B']);
    expect(env.counts).toEqual({ tasks: 2, subtasks: 0 });
  });

  it('serves CSV with scope and flags', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(
      `/api/projects/${project.id}/export/tasks?format=csv&scope=done&includeArchived=false`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toContain(`-done-`);
    expect(res.headers.get('content-disposition')).toContain('.csv"');
    const rows = parseCsv(await res.text());
    expect(rows).toHaveLength(2);
    expect(rows[1]![1]).toBe('B');
  });

  it('treats empty parameters as absent', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export/tasks?format=&scope=&documents=`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('400 for an invalid query, 404 for an unknown project (before streaming)', async () => {
    const app = makeApp();
    const { project } = seed();
    for (const q of ['format=xml', 'scope=weird', 'includeArchived=maybe']) {
      const res = await app.request(`/api/projects/${project.id}/export/tasks?${q}`);
      expect(res.status).toBe(400);
    }
    const missing = await app.request('/api/projects/nope/export/tasks');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-disposition')).toBeNull();
    expect(await missing.json()).toHaveProperty('error');
  });

  it('leaves the changelog export untouched', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await app.request(`/api/projects/${project.id}/export?format=json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('entries');
  });
});

describe('POST /api/projects/:id/import', () => {
  const post = (
    app: Hono,
    projectId: string,
    body: unknown,
    headers: Record<string, string> = { 'content-type': 'application/json' },
  ) =>
    app.request(`/api/projects/${projectId}/import`, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const envelope = (tasks: unknown[]) => JSON.stringify({ format: 'awm-export', version: 1, tasks });

  it('previews (dry run) and imports an export of another project', async () => {
    const app = makeApp();
    const { project } = seed();
    const content = await (await app.request(`/api/projects/${project.id}/export/tasks`)).text();
    const dest = services.projects.getOrCreateByName('dest');
    const preview = await post(app, dest.id, { source: 'awm-json', content, dryRun: true });
    expect(preview.status).toBe(200);
    const p = ImportResultSchema.parse(await preview.json());
    expect(p).toMatchObject({ ok: true, dryRun: true, counts: { tasks: 2, blockedByEdges: 1 } });
    expect(services.tasks.list(dest.id)).toEqual([]);
    const real = await post(app, dest.id, {
      source: 'awm-json',
      content,
      dryRun: false,
      options: { fileName: 'x.json' },
    });
    expect(real.status).toBe(200);
    const r = ImportResultSchema.parse(await real.json());
    expect(r.created?.tasks).toBe(2);
    expect(services.tasks.list(dest.id).map((t) => t.title)).toEqual(['A', 'B']);
  });

  it('400 for a bad body, an unreadable file or row errors on a real run; 404 unknown project', async () => {
    const app = makeApp();
    const { project } = seed();
    expect((await post(app, project.id, { source: 'xml', content: '', dryRun: true })).status).toBe(400);
    expect((await post(app, project.id, { source: 'awm-json', content: 'nope', dryRun: true })).status).toBe(400);
    const bad = envelope([{ ref: 'a', title: 'A', status: 'todo', blockedBy: ['zzz'] }]);
    const preview = await post(app, project.id, { source: 'awm-json', content: bad, dryRun: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ ok: false, errorCount: 1 });
    const real = await post(app, project.id, { source: 'awm-json', content: bad, dryRun: false });
    expect(real.status).toBe(400);
    expect((await real.json()).error).toMatch(/^Import has 1 error \(first: row 1: Unknown blocked_by ref "zzz"\)/);
    expect((await post(app, 'nope', { source: 'awm-json', content: envelope([]), dryRun: true })).status).toBe(404);
  });

  it('409 when a service rule fails on a real run (dependency cycle)', async () => {
    const app = makeApp();
    const { project } = seed();
    const content = envelope([
      { ref: 'a', title: 'X', status: 'todo', blockedBy: ['b'] },
      { ref: 'b', title: 'Y', status: 'todo', blockedBy: ['a'] },
    ]);
    const res = await post(app, project.id, { source: 'awm-json', content, dryRun: false });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/cycle/i);
  });

  it('415 for a non-JSON body', async () => {
    const app = makeApp();
    const { project } = seed();
    const res = await post(app, project.id, 'source=csv', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(res.status).toBe(415);
  });

  it('has its own body cap: max(maxBodyBytes, importMaxBytes); 413 above it', async () => {
    const app = makeApp({ maxBodyBytes: 1000, importMaxBytes: 5000 });
    const { project } = seed();
    const body = (n: number) => ({
      source: 'awm-json',
      content: envelope([{ ref: 'a', title: 'A', status: 'todo', description: 'd'.repeat(n) }]),
      dryRun: true,
    });
    expect((await post(app, project.id, body(3000))).status).toBe(200);
    const big = await post(app, project.id, body(6000));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'Payload too large', details: { maxBytes: 5000 } });
    // Other paths keep the general cap.
    const other = await app.request(`/api/projects/${project.id}/tasks/bulk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [{ title: 'x', description: 'd'.repeat(3000) }] }),
    });
    expect(other.status).toBe(413);
  });
});

describe('POST /api/projects/:id/import/remote', () => {
  const post = (app: Hono, projectId: string, body: unknown) =>
    app.request(`/api/projects/${projectId}/import/remote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  /** The remote AWM is this very app (served through the injected fetch), so the pulled export is a real one. */
  function makeRemoteApp() {
    const self: { app?: Hono } = {};
    const remoteFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return self.app!.request(url.pathname + url.search, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'localhost:4000' },
      });
    };
    self.app = makeApp({}, remoteFetch);
    return self.app;
  }

  it('403 for a non-local peer on a board with auth off', async () => {
    const app = makeApp({}, undefined, false);
    const { project } = seed();
    const res = await post(app, project.id, { url: 'http://127.0.0.1:4000', dryRun: true });
    expect(res.status).toBe(403);
  });

  it('pulls a project of another AWM by name and imports it (dry run, then real)', async () => {
    const app = makeRemoteApp();
    const { project } = seed();
    const dest = services.projects.getOrCreateByName('dest');
    const preview = await post(app, dest.id, { url: 'http://10.0.0.9:4000', project: 'my project', dryRun: true });
    expect(preview.status).toBe(200);
    const p = RemoteImportResultSchema.parse(await preview.json());
    expect(p).toMatchObject({
      ok: true,
      dryRun: true,
      counts: { tasks: 2, blockedByEdges: 1 },
      remote: { url: 'http://10.0.0.9:4000', project: { id: project.id, name: 'My Project' } },
    });
    expect(services.tasks.list(dest.id)).toEqual([]);
    const real = await post(app, dest.id, {
      url: 'http://10.0.0.9:4000',
      project: project.id,
      dryRun: false,
      options: { preserveTimestamps: true, mapAssignees: true },
    });
    expect(real.status).toBe(200);
    const r = RemoteImportResultSchema.parse(await real.json());
    expect(r.created?.tasks).toBe(2);
    expect(
      services.tasks
        .list(dest.id, { includeDone: true })
        .map((t) => t.title)
        .sort(),
    ).toEqual(['A', 'B']);
  });

  it('400 bad body / blocked URL / unknown remote project / over the cap, 404 unknown project, 502 remote down or wrong token', async () => {
    const app = makeRemoteApp();
    const { project } = seed();
    const dest = services.projects.getOrCreateByName('dest');
    expect((await post(app, dest.id, { url: 'http://10.0.0.9:4000', dryRun: true })).status).toBe(400);
    expect((await post(app, dest.id, { url: 'http://169.254.169.254', project: 'x', dryRun: true })).status).toBe(400);
    const unknown = await post(app, dest.id, { url: 'http://10.0.0.9:4000', project: 'nope', dryRun: true });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toBe('Remote project not found: "nope" (available: dest, My Project)');
    expect((await post(app, 'nope', { url: 'http://10.0.0.9:4000', project: 'x', dryRun: true })).status).toBe(404);
    // Over the injected 4096-byte cap once the project has a long description.
    services.tasks.create({ projectId: project.id, title: 'big', description: 'x'.repeat(5000) });
    const big = await post(app, dest.id, { url: 'http://10.0.0.9:4000', project: project.id, dryRun: true });
    expect(big.status).toBe(400);
    expect((await big.json()).error).toMatch(/larger than the import cap \(4096 bytes/);

    const down = makeApp({}, async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    const d = services.projects.getOrCreateByName('dest');
    const res = await post(down, d.id, { url: 'http://10.0.0.9:4000', project: 'x', dryRun: true });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/Remote AWM unreachable/);
    const locked = makeApp({}, async () => new Response('{"error":"Unauthorized"}', { status: 401 }));
    const l = services.projects.getOrCreateByName('dest');
    expect(
      (await post(locked, l.id, { url: 'http://10.0.0.9:4000', token: 'bad', project: 'x', dryRun: true })).status,
    ).toBe(502);
  });
});
