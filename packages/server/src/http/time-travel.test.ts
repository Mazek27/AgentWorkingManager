import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RestoreBoardResultSchema, TimeTravelBoardSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

// REST time travel (CONTRACT "Time travel"), on a temp file database (a restore backs it up first).

let dir: string;
let close: () => void;
let services: Services;
let app: Hono;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-05-01T10:00:00.000Z'));
  dir = mkdtempSync(join(tmpdir(), 'awm-tt-http-'));
  const { sqlite, db } = openDb(join(dir, 'awm.db'));
  close = () => sqlite.close();
  const bus = new EventBus();
  services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
});

afterEach(() => {
  vi.useRealTimers();
  close();
  rmSync(dir, { recursive: true, force: true });
});

const req = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('host', 'localhost:4000');
  if (init.body) headers.set('content-type', 'application/json');
  return app.request(path, { ...init, headers });
};

it('previews the board at a moment and restores it with the preview token', async () => {
  const p = services.projects.create({ name: 'demo' });
  const keep = services.tasks.create({ projectId: p.id, title: 'Keep' });
  const at = new Date().toISOString();
  vi.setSystemTime(Date.parse('2026-05-01T10:05:00.000Z'));
  services.tasks.update(keep.id, { title: 'Renamed', status: 'in_progress' });
  const added = services.tasks.create({ projectId: p.id, title: 'Added later' });

  const res = await req(`/api/projects/${p.id}/time-travel?at=${encodeURIComponent('2026-05-01T12:00:00+02:00')}`);
  expect(res.status).toBe(200);
  const board = TimeTravelBoardSchema.parse(await res.json());
  expect(board.at).toBe(at);
  expect(board.tasks).toEqual([
    expect.objectContaining({
      id: keep.id,
      title: 'Keep',
      status: 'todo',
      change: 'changed',
      changedFields: ['title', 'status'],
    }),
  ]);
  expect(board.added).toEqual([{ id: added.id, title: 'Added later', status: 'todo' }]);
  expect(board.restore).toMatchObject({ changes: 2, tasks: 2, subtasks: 0, unrecoverable: [], unrecoverableTotal: 0 });

  // Stale token: 409, nothing written.
  const stale = await req(`/api/projects/${p.id}/restore?at=${encodeURIComponent(at)}`, {
    method: 'POST',
    body: JSON.stringify({ token: 'not-the-token' }),
  });
  expect(stale.status).toBe(409);
  expect(services.tasks.get(keep.id)!.title).toBe('Renamed');

  const ok = await req(`/api/projects/${p.id}/restore?at=${encodeURIComponent(at)}`, {
    method: 'POST',
    body: JSON.stringify({ token: board.restore.token }),
  });
  expect(ok.status).toBe(200);
  const result = RestoreBoardResultSchema.parse(await ok.json());
  expect(result).toMatchObject({ projectId: p.id, at, changes: 2 });
  expect(existsSync(result.backupPath)).toBe(true);
  expect(services.tasks.get(keep.id)).toMatchObject({ title: 'Keep', status: 'todo' });
  expect(services.tasks.get(added.id)).toBeNull();
  expect(services.tasks.trash(p.id).tasks.map((t) => t.id)).toEqual([added.id]);

  // Same request again: nothing to restore -> 409.
  const again = await req(`/api/projects/${p.id}/restore?at=${encodeURIComponent(at)}`, {
    method: 'POST',
    body: JSON.stringify({ token: board.restore.token }),
  });
  expect(again.status).toBe(409);
});

it('400 for a missing / invalid `at` or token, 404 for an unknown project', async () => {
  const p = services.projects.create({ name: 'demo' });
  expect((await req(`/api/projects/${p.id}/time-travel`)).status).toBe(400);
  expect((await req(`/api/projects/${p.id}/time-travel?at=yesterday`)).status).toBe(400);
  expect((await req(`/api/projects/nope/time-travel?at=2026-05-01T10:00:00Z`)).status).toBe(404);
  const at = encodeURIComponent('2026-05-01T10:00:00Z');
  expect(
    (await req(`/api/projects/${p.id}/restore?at=${at}`, { method: 'POST', body: JSON.stringify({}) })).status,
  ).toBe(400);
  expect(
    (await req(`/api/projects/nope/restore?at=${at}`, { method: 'POST', body: JSON.stringify({ token: 'x' }) })).status,
  ).toBe(404);
});
