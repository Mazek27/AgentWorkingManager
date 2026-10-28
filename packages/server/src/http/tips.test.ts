import { BOARD_EVENT_PROJECT_ID, type ServerEvent, TipsReportListSchema } from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { AuthConfig } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';
import { passesClient } from './ws.js';

const TOKEN = 'server-token-abcdefghijklmnop';
const auth: AuthConfig = { token: TOKEN, source: 'flag', requireLoopback: false };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function makeStack() {
  const { sqlite, db } = openDb(':memory:');
  const services = createServices(db, new EventBus());
  const mcp = createMcpHandler(services);
  const app = createApp({
    services,
    bus: new EventBus(),
    mcp,
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    auth,
    isLoopbackPeer: () => false,
  });
  cleanup.push(async () => {
    app.ws.hub.dispose();
    await mcp.close();
    sqlite.close();
  });
  const get = (path: string) =>
    Promise.resolve(app.request(path, { headers: { host: 'localhost:4000', authorization: `Bearer ${TOKEN}` } }));
  return { services, get };
}

describe('GET tips', () => {
  it('lists the project and the global reports newest first; validates days; 404 unknown project', async () => {
    const { services, get } = makeStack();
    const { project } = services.agents.register({ name: 'a', project: 'demo' });
    services.tips.generate(project.id, '2026-10-01');
    services.tips.generate(project.id, '2026-10-02');
    services.tips.generate(null, '2026-10-02');

    const res = await get(`/api/projects/${project.id}/tips`);
    expect(res.status).toBe(200);
    const body = TipsReportListSchema.parse(await res.json());
    expect(body.reports.map((r) => r.day)).toEqual(['2026-10-02', '2026-10-01']);
    expect(body.reports.every((r) => r.projectId === project.id)).toBe(true);

    const limited = TipsReportListSchema.parse(await (await get(`/api/projects/${project.id}/tips?days=1`)).json());
    expect(limited.reports).toHaveLength(1);

    const global = TipsReportListSchema.parse(await (await get('/api/tips')).json());
    expect(global.reports.map((r) => [r.projectId, r.day])).toEqual([[null, '2026-10-02']]);

    for (const bad of ['0', '91', 'x', '1.5']) {
      expect((await get(`/api/projects/${project.id}/tips?days=${bad}`)).status, bad).toBe(400);
      expect((await get(`/api/tips?days=${bad}`)).status, bad).toBe(400);
    }
    expect((await get('/api/projects/nope/tips')).status).toBe(404);
  });

  it('the all-projects tips.changed event reaches only sockets that see every project', () => {
    const ev: ServerEvent = { type: 'tips.changed', projectId: BOARD_EVENT_PROJECT_ID, day: '2026-10-02' };
    const filter = { projects: new Set(['p1']), hints: false };
    expect(passesClient(null, filter, ev, '*')).toBe(true);
    expect(passesClient(null, filter, ev, new Set(['p1']))).toBe(false);
    const own: ServerEvent = { type: 'tips.changed', projectId: 'p1', day: '2026-10-02' };
    expect(passesClient(null, filter, own, new Set(['p1']))).toBe(true);
    expect(passesClient(null, filter, { ...own, projectId: 'p2' }, '*')).toBe(false);
  });
});
