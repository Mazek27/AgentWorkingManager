import {
  type AttachDocumentResult,
  DOCUMENT_MAX_BYTES,
  type DocumentMeta,
  type DocumentVersionMeta,
  type NoteEntriesPage,
  type TaskDetail,
} from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { DEFAULT_LIMITS, type LimitsConfig } from './limits.js';
import { contentDisposition } from './routes/documents.js';

let services: Services;
let closers: Array<() => void> = [];

/** createApp with the given limits; Host defaults to localhost:4000 (Hono's app.request sets none). */
function makeApp(limits: LimitsConfig = DEFAULT_LIMITS): Hono {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  const app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    limits,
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
  vi.useRealTimers();
  for (const close of closers) close();
  closers = [];
});

const json = (method: string, body?: unknown, agentId?: string): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', ...(agentId ? { 'x-awm-agent-id': agentId } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const seed = () => {
  const { agent, project } = services.agents.register({ name: 'doc-agent', project: 'demo' });
  const task = services.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
  return { agent, project, task };
};

describe('contentDisposition', () => {
  it('sends an ASCII fallback and the RFC 5987 UTF-8 name', () => {
    expect(contentDisposition('spec.md')).toBe(`attachment; filename="spec.md"; filename*=UTF-8''spec.md`);
    expect(contentDisposition("plan ł (v2)'.md")).toBe(
      `attachment; filename="plan _ (v2)'.md"; filename*=UTF-8''plan%20%C5%82%20%28v2%29%27.md`,
    );
  });
});

describe('documents over REST', () => {
  it('POST attaches (201); the same content again is 200 unchanged; attributed to the header agent', async () => {
    const app = makeApp();
    const { agent, task } = seed();
    const post = (body: unknown, agentId?: string) =>
      app.request(`/api/tasks/${task.id}/documents`, json('POST', body, agentId));
    const res = await post({ name: 'spec.md', content: '# Spec' }, agent.id);
    expect(res.status).toBe(201);
    const meta = (await res.json()) as AttachDocumentResult;
    expect(meta).toMatchObject({ name: 'spec.md', version: 1, size: 6, agentName: 'doc-agent', unchanged: false });
    const again = await post({ name: 'spec.md', content: '# Spec' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: meta.id, version: 1, unchanged: true });
    const v2 = await post({ name: 'spec.md', content: '# Spec v2' });
    expect(v2.status).toBe(201);
    expect(await v2.json()).toMatchObject({ id: meta.id, version: 2, agentName: null });
  });

  it('400 for a bad name, empty content or content over DOCUMENT_MAX_BYTES; 404 for unknown / deleted tasks and foreign subtasks', async () => {
    const app = makeApp();
    const { project, task } = seed();
    const post = (id: string, body: unknown) => app.request(`/api/tasks/${id}/documents`, json('POST', body));
    expect((await post(task.id, { name: '../x.md', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.txt', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a\r\nb.md', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: '' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: 'x'.repeat(DOCUMENT_MAX_BYTES + 1) })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: 'x'.repeat(DOCUMENT_MAX_BYTES) })).status).toBe(201);
    expect((await post('nope', { name: 'a.md', content: 'x' })).status).toBe(404);
    const other = services.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect((await post(task.id, { name: 'b.md', content: 'x', subtaskId: other.subtasks[0]!.id })).status).toBe(404);
    services.tasks.delete(other.id);
    const gone = await post(other.id, { name: 'a.md', content: 'x' });
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { error: string }).error).toMatch(/deleted; restore_task to undo/);
  });

  it('413 when the body exceeds the configured AWM_MAX_BODY_BYTES (before validation)', async () => {
    const small = makeApp({ ...DEFAULT_LIMITS, maxBodyBytes: 1000 });
    const { task } = seed();
    const res = await small.request(
      `/api/tasks/${task.id}/documents`,
      json('POST', { name: 'a.md', content: 'x'.repeat(2000) }),
    );
    expect(res.status).toBe(413);
    expect(services.documents.list(task.id)).toEqual([]);
  });

  it('lists metas, reads versions, downloads raw Markdown with a safe header, lists versions and deletes', async () => {
    const app = makeApp();
    const { task } = seed();
    const sub = task.subtasks[0]!;
    const first = services.documents.attach(task.id, { name: 'plan ł.md', content: 'v1' });
    services.documents.attach(task.id, { name: 'plan ł.md', content: 'v2' });
    services.documents.attach(task.id, { name: 'step.md', content: 's', subtaskId: sub.id });

    const all = (await (await app.request(`/api/tasks/${task.id}/documents`)).json()) as DocumentMeta[];
    expect(all.map((d) => d.name)).toEqual(['plan ł.md', 'step.md']);
    expect(all[0]).not.toHaveProperty('content');
    const subOnly = (await (
      await app.request(`/api/tasks/${task.id}/documents?subtaskId=${sub.id}`)
    ).json()) as DocumentMeta[];
    expect(subOnly.map((d) => d.name)).toEqual(['step.md']);
    expect((await app.request('/api/tasks/nope/documents')).status).toBe(404);

    expect(await (await app.request(`/api/documents/${first.id}`)).json()).toMatchObject({ version: 2, content: 'v2' });
    expect(await (await app.request(`/api/documents/${first.id}?version=1`)).json()).toMatchObject({
      version: 1,
      content: 'v1',
    });
    expect((await app.request(`/api/documents/${first.id}?version=9`)).status).toBe(404);
    expect((await app.request(`/api/documents/${first.id}?version=0`)).status).toBe(400);

    const raw = await app.request(`/api/documents/${first.id}?raw=1`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(raw.headers.get('content-disposition')).toBe(
      `attachment; filename="plan _.md"; filename*=UTF-8''plan%20%C5%82.md`,
    );
    expect(await raw.text()).toBe('v2');

    const versions = (await (await app.request(`/api/documents/${first.id}/versions`)).json()) as DocumentVersionMeta[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);

    expect((await app.request(`/api/documents/${first.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/documents/${first.id}`)).status).toBe(404);
    expect((await app.request(`/api/documents/${first.id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('note entries over REST', () => {
  it('POST /notes adds entries; GET /note-entries pages newest first with total and the subtask filter', async () => {
    const app = makeApp();
    const { agent, task } = seed();
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(new Date(`2026-10-08T10:0${i}:00.000Z`));
      const res = await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: `n${i}` }, agent.id));
      expect(res.status).toBe(200);
    }
    vi.setSystemTime(new Date('2026-10-08T10:05:00.000Z'));
    await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: 'sub', subtaskId: task.subtasks[0]!.id }));
    vi.useRealTimers();

    const page = async (q = '') =>
      (await (await app.request(`/api/tasks/${task.id}/note-entries${q}`)).json()) as NoteEntriesPage;
    const all = await page();
    expect(all.total).toBe(4);
    expect(all.entries.map((e) => e.body)).toEqual(['sub', 'n2', 'n1', 'n0']);
    expect(all.entries[1]).toMatchObject({ agentName: 'doc-agent' });
    const older = await page('?limit=2&before=2026-10-08T10:02:00.000Z');
    expect(older.entries.map((e) => e.body)).toEqual(['n1', 'n0']);
    expect(older.total).toBe(4);
    const byId = await page(`?limit=2&beforeId=${all.entries[1]!.id}`);
    expect(byId.entries.map((e) => e.body)).toEqual(['n1', 'n0']);
    expect((await app.request(`/api/tasks/${task.id}/note-entries?beforeId=nope`)).status).toBe(404);
    expect((await page(`?subtaskId=${task.subtasks[0]!.id}`)).entries.map((e) => e.body)).toEqual(['sub']);
    expect((await app.request(`/api/tasks/${task.id}/note-entries?limit=0`)).status).toBe(400);
    expect((await app.request('/api/tasks/nope/note-entries')).status).toBe(404);

    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as TaskDetail;
    expect(detail.noteEntries.map((e) => e.body)).toEqual(['n0', 'n1', 'n2', 'sub']);
    expect(detail.noteEntriesTotal).toBe(4);
  });
});
