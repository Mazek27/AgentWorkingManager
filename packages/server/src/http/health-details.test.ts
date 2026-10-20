import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HealthDetailsSchema } from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF, type AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { configureLogger, loggerConfigFromEnv } from '../log.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
  configureLogger(loggerConfigFromEnv());
});

function makeApp(auth: AuthConfig = AUTH_OFF) {
  const dir = mkdtempSync(path.join(tmpdir(), 'awm-health-'));
  const dbPath = path.join(dir, 'awm.db');
  const { sqlite, db } = openDb(dbPath);
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus,
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    dbPath,
    sqlite,
    isLoopbackPeer: () => auth.token === null,
  });
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = (p: string, token?: string) =>
    app.request(p, { headers: { host: 'localhost:4000', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return { app, services, get };
}

describe('GET /api/health/details', () => {
  it('admin / anonymous owner: 200, no-store, matches the schema', async () => {
    const { get } = makeApp();
    const res = await get('/api/health/details');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = HealthDetailsSchema.parse(await res.json());
    expect(body.status).toBe('ok');
    expect(body.db.sizeBytes).toBeGreaterThan(0);
    expect(body.db.migrations.applied).toBeGreaterThan(0);
    expect(body.db.migrations.latest).toBeTruthy();
    expect(body.db.migrations.unknown).toEqual([]);
    expect(body.email).toEqual({ enabled: false });
    expect(body.errors).toEqual({
      total: 0,
      bySource: { http: 0, unhandledRejection: 0, uncaughtException: 0 },
      recent: [],
    });
  });

  it('member and viewer get 403, admin 200, unauthenticated 401 with auth on', async () => {
    const auth: AuthConfig = { token: 'owner-token-abcdefghijklmnop', source: 'flag', requireLoopback: false };
    const { services, get } = makeApp(auth);
    const admin = services.users.create({ name: 'Ada', role: 'admin' });
    const member = services.users.create({ name: 'Max', role: 'member' });
    const viewer = services.users.create({ name: 'Vic', role: 'viewer' });
    expect((await get('/api/health/details')).status).toBe(401);
    expect((await get('/api/health/details', admin.token)).status).toBe(200);
    expect((await get('/api/health/details', member.token)).status).toBe(403);
    expect((await get('/api/health/details', viewer.token)).status).toBe(403);
    expect((await get('/api/health')).status).toBe(200);
  });

  it('a 500 in a route shows up in errors.recent with its requestId, and in the metrics counter', async () => {
    configureLogger({ level: 'silent', format: 'json' });
    const { app, get } = makeApp();
    app.get('/api/boom', () => {
      throw new Error('kaboom');
    });
    const boom = await get('/api/boom');
    expect(boom.status).toBe(500);
    const requestId = boom.headers.get('x-request-id');
    expect(requestId).toBeTruthy();
    const body = HealthDetailsSchema.parse(await (await get('/api/health/details')).json());
    expect(body.errors.total).toBe(1);
    expect(body.errors.bySource.http).toBe(1);
    expect(body.errors.recent[0]).toMatchObject({
      source: 'http',
      message: 'kaboom',
      requestId,
      method: 'GET',
      path: '/api/boom',
    });
    expect(app.metrics.render()).toContain('awm_unhandled_errors_total{source="http"} 1');
  });
});
