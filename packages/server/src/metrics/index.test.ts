import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { DEFAULT_LIMITS } from '../http/limits.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';
import { METRICS_CONTENT_TYPE } from './index.js';

describe('app metrics', () => {
  it('records HTTP durations by route pattern and exposes process gauges', async () => {
    const { sqlite, db } = openDb(':memory:');
    const bus = new EventBus();
    const services = createServices(db, bus);
    const app = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
    });
    const get = (p: string) => app.request(p, { headers: { host: 'localhost:4000' } });
    await get('/api/tasks/someRawId123');
    await get('/api/tasks/otherRawId456');
    await get('/api/nope');
    await get('/api/health');
    const out = app.metrics.render();
    expect(out).toContain(
      'awm_http_request_duration_seconds_count{method="GET",route="/api/tasks/:id",status="404"} 2',
    );
    expect(out).toContain('route="/api/health"');
    expect(out).toContain('route="unmatched"');
    expect(out).not.toContain('someRawId123');
    expect(out).toContain('awm_websocket_clients 0');
    expect(out).toContain('awm_sqlite_db_bytes 0');
    expect(out).toMatch(/process_resident_memory_bytes \d+/);
    expect(out).toMatch(/awm_build_info\{version="[^"]+"\} 1/);
    sqlite.close();
  });
});

describe('GET /metrics', () => {
  const NAMES = [
    'awm_http_request_duration_seconds',
    'awm_websocket_clients',
    'awm_sqlite_db_bytes',
    'awm_sqlite_wal_bytes',
    'awm_mail_outbox_pending',
    'awm_mail_outbox_failed',
    'awm_webhook_outbox_pending',
    'awm_webhook_outbox_failed',
    'awm_embeddings_enabled',
    'awm_embeddings_ready',
    'awm_embeddings_pending',
    'awm_embeddings_embedded',
    'awm_stale_sweeps_total',
    'awm_stale_sweep_errors_total',
    'awm_agents_marked_stale_total',
    'awm_tasks_orphaned_total',
    'awm_agents_removed_total',
    'awm_stale_sweep_last_run_timestamp_seconds',
    'awm_leader',
  ];
  const setup = (extra: Partial<Parameters<typeof createApp>[0]> = {}) => {
    const { sqlite, db } = openDb(':memory:');
    const bus = new EventBus();
    const services = createServices(db, bus);
    const app = createApp({
      services,
      bus,
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
      ...extra,
    });
    const get = (headers: Record<string, string> = {}) =>
      app.request('/metrics', { headers: { host: 'localhost:4000', ...headers } });
    return { app, sqlite, services, get };
  };

  it('answers 200 with the exposition content type and every metric name', async () => {
    const { get, sqlite } = setup();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(METRICS_CONTENT_TYPE);
    const body = await res.text();
    for (const n of NAMES) expect(body, n).toContain(`# TYPE ${n} `);
    expect(body).toContain('awm_leader 0');
    sqlite.close();
  });

  it('keeps the Host guard', async () => {
    const { get, sqlite } = setup();
    expect((await get({ host: 'evil.example' })).status).toBe(403);
    sqlite.close();
  });

  it('auth: server token / metrics token / loopback peer; 401 otherwise', async () => {
    const TOKEN = 'server-token-0123456789abcdef';
    const MTOKEN = 'metrics-token-0123456789abcdef';
    const auth = { token: TOKEN, source: 'flag' as const, requireLoopback: false };
    const remote = setup({ auth, metricsToken: MTOKEN, isLoopbackPeer: () => false });
    const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
    const denied = await remote.get();
    expect(denied.status).toBe(401);
    expect(denied.headers.get('www-authenticate')).toContain('Bearer');
    expect((await remote.get(bearer(TOKEN))).status).toBe(200);
    expect((await remote.get(bearer(MTOKEN))).status).toBe(200);
    expect((await remote.get(bearer('wrong-token-0123456789abcdef'))).status).toBe(401);
    // The metrics token opens /metrics only.
    expect(
      (await remote.app.request('/api/projects', { headers: { host: 'localhost:4000', ...bearer(MTOKEN) } })).status,
    ).toBe(401);
    remote.sqlite.close();
    const local = setup({ auth, isLoopbackPeer: () => true });
    expect((await local.get()).status).toBe(200);
    local.sqlite.close();
    const strict = setup({ auth: { ...auth, requireLoopback: true }, isLoopbackPeer: () => true });
    expect((await strict.get()).status).toBe(401);
    strict.sqlite.close();
  });

  it('is never rate limited', async () => {
    const { get, sqlite } = setup({ limits: { ...DEFAULT_LIMITS, rateLimit: 1, rateLimitLoopback: true } });
    for (let i = 0; i < 5; i++) expect((await get()).status).toBe(200);
    sqlite.close();
  });

  it('gauges reflect queued outbox rows, sweeps and leadership', async () => {
    const { app, get, sqlite, services } = setup();
    const { user } = services.users.create({ name: 'Ann', role: 'member' });
    sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run('ann@example.com', user.id);
    services.mail.enqueueTest(user.id);
    app.metrics.setLeader(() => true);
    app.metrics.recordSweep({
      stale: { agentIds: ['a', 'b'], taskIds: ['t'] },
      removed: { agentIds: ['c'] },
      failed: true,
    });
    const body = await (await get()).text();
    expect(body).toContain('awm_mail_outbox_pending 1');
    expect(body).toContain('awm_webhook_outbox_pending 0');
    expect(body).toContain('awm_leader 1');
    expect(body).toContain('awm_stale_sweeps_total 1');
    expect(body).toContain('awm_stale_sweep_errors_total 1');
    expect(body).toContain('awm_agents_marked_stale_total 2');
    expect(body).toContain('awm_tasks_orphaned_total 1');
    expect(body).toContain('awm_agents_removed_total 1');
    expect(body).toMatch(/awm_stale_sweep_last_run_timestamp_seconds 1\d{9}/);
    sqlite.close();
  });
});
